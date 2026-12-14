/**
 * The publisher's half of a remote quest publish.
 *
 * The remote peer creates the Session, so the publisher's job is to send a
 * self-contained request, record the quest durably in its own Session log, and
 * register the report receiver. The peer's session id is known synchronously
 * (the peer creates the session before it answers), so the tool contract is the
 * same as a local publish.
 *
 * A local background job is only the notification carrier. The peer already
 * accepted the quest, so a host without `jobs` must not fail the publish: the
 * report still arrives over the peer link (or is reconciled by `guild_collect`).
 * @module dsh-session-guild/lib/remote/publish
 */

import { randomUUID } from 'node:crypto'
import { accessWithoutGroup, normalizeAccess, normalizeGroup } from '../access.js'
import { fileLimitsOf, filesSummary, resolveSources } from '../files.js'
import { remoteReportResult } from './apply.js'
import { recordBlock, questLabel, questRecord } from '../records.js'

/**
 * @param {{
 *   runtime: object,
 *   args: object,
 *   exec: object,
 *   target: { peer: object, workspace: object },
 * }} deps
 * @returns {Promise<object>} the tool result value.
 */
export async function publishRemoteQuest({ runtime, args, exec, target }) {
  const { settings, peers, sessions, permissions, cache, questJobs, inbox, host } = runtime
  const agent = exec.agent
  if (agent === undefined) throw new Error('guild_publish_quest requires an Agent-backed session')
  const peer = target.peer
  const workspace = target.workspace
  // Build the client cache before talking to the server: a duplicate publish
  // may refer to a quest this session already knows, and reusing that record
  // is what keeps a replay from registering a second report job.
  await cache.ensureClient(agent.session)

  const quest = String(args?.quest ?? '').trim()
  if (quest.length === 0) throw new Error('quest must not be empty')
  // A remote target keeps its deployment default model; the wire carries no
  // model selection and the receiver never applies one.
  if (args?.provider !== undefined || args?.model !== undefined || args?.reasoning_effort !== undefined) {
    throw new Error(
      'remote quests always use the target deployment default model; '
      + 'provider/model/reasoning_effort are only supported for local quests',
    )
  }
  const explicitPermission = typeof args?.permission === 'string' && args.permission.trim() !== ''
    ? args.permission.trim()
    : null
  const group = normalizeGroup(args?.group)
  const requestedAccess = normalizeAccess(args?.access)
  // A guild server resolves an omitted group to the owner's primary group, so
  // keep 750 (group r-x). A direct target has no ACL group, so its group bits
  // are empty; the server still decides and reports the effective value.
  const access = group === undefined && peer.kind !== 'server'
    ? accessWithoutGroup(requestedAccess)
    : requestedAccess

  // Resolve before approval and before any upload: a bad path or an oversized
  // set must fail while nothing has been created on either machine.
  const { sources } = await resolveSources({
    host,
    session: agent.session,
    files: args?.files,
    limits: fileLimitsOf(settings.receiver),
  })

  const approval = await permissions.confirmPublishQuest(
    agent,
    exec,
    { title: `${peer.name} / ${workspace.title ?? workspace.id}`, path: workspace.path },
    { name: explicitPermission ?? '远端节点默认权限' },
    quest,
    sources,
  )
  if (!approval.ok) throw new Error(approval.message ?? 'the quest was not approved')

  // The bytes travel before the request that references them; the peer stores
  // them under this node's namespace and stages them into the new session.
  const uploadedFiles = sources.length === 0
    ? []
    : await peers.uploadFiles(peer, sources, { signal: exec.signal })

  const clientSessionId = String(agent.session.id)
  const clientTitle = await sessions.sessionTitleOf(clientSessionId)
  const label = questLabel(args)
  const node = {
    nodeId: settings.receiver.nodeId,
    nodeName: settings.receiver.nodeName,
    description: settings.receiver.description,
  }
  const identity = runtime.identity
  if (typeof identity?.publicKeyBase64 !== 'string' || typeof identity?.fingerprint !== 'string') {
    throw new Error('the local Ed25519 identity is unavailable, so a remote publish cannot sign its request')
  }
  const client = {
    ...node,
    sessionId: clientSessionId,
    title: clientTitle ?? '',
  }
  // The plugin never invents a `guild` block: a direct peer has none, and a
  // guild server fills in its own identity when it forwards the request.
  // A direct plugin-to-plugin receiver still keys its own idempotency ledger by
  // the publisher-minted id, so that dialect keeps sending one. A guild server
  // generates the id itself and accepts no client id at all.
  const direct = peer.kind !== 'server'
  const directQuestId = direct ? `q-${randomUUID().slice(0, 8)}` : undefined

  const created = await peers.publish(peer, {
    ...(directQuestId === undefined ? {} : { protocol: 1, questId: directQuestId }),
    workspace: String(workspace.id),
    title: label,
    quest,
    // Omitted means "the peer's own default". Never the publisher's preset:
    // inheriting across machines would silently widen or narrow the grant, and
    // the peer has no caller Session to read anyway.
    permission: explicitPermission,
    client,
    ...(group === undefined ? {} : { group }),
    access,
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
  })
  if (created === null || typeof created !== 'object' || Array.isArray(created)) {
    throw new Error(`远端节点「${peer.name}」的发布响应缺少业务数据对象；检查两端插件/server 版本是否一致`)
  }

  // The hub generates the quest id; the client never mints one for a guild
  // server. Direct plugin peers still return the id this side sent, so reading
  // it from the response works for both dialects.
  const questId = typeof created?.questId === 'string' && created.questId.trim() !== ''
    ? created.questId.trim()
    : (directQuestId ?? '')
  if (questId === '') {
    throw new Error(`远端节点「${peer.name}」没有返回 questId；检查两端插件/server 版本是否一致`)
  }
  const sessionId = typeof created?.sessionId === 'string' ? created.sessionId : ''
  if (sessionId === '') {
    throw new Error(`远端节点「${peer.name}」没有返回受托会话 id；检查两端插件版本是否一致`)
  }

  const notes = Array.isArray(created.notes) ? [...created.notes] : []
  if (created.duplicate === true) {
    notes.push('同一请求内容此前已被远端接收；本次是幂等重放（duplicate: true），复用原委托')
  }
  notes.push(`受托会话位于远端节点「${peer.name}」的工作区「${workspace.title ?? workspace.id}」；产物路径是该机器上的路径。`)
  const effectiveGroup = typeof created.group === 'string' && created.group !== '' ? created.group : group
  const effectiveAccess = created.access === undefined || created.access === null
    ? access
    : normalizeAccess(created.access)

  // A duplicate replays the first result. If this session already holds that
  // quest, do not add/replace it or start a second report job: the live job (or
  // the completed record) is still the one that owns the contractor session.
  const known = cache.get(questId)
  if (created.duplicate === true && known !== undefined) {
    if (known.remote?.role !== 'client' || known.remote?.peer !== peer.id || known.clientSessionId !== clientSessionId) {
      throw new Error(
        `服务端把本次发布视为 questId ${questId} 的幂等重放，但该委托属于另一个客户端会话；`
        + '请改动请求内容（quest/title/files）后重试，或在该会话里查看原委托',
      )
    }
    inbox.ensure(peer)
    return {
      questId,
      sessionId: String(known.contractorSessionId ?? sessionId),
      clientSessionId,
      workspace: String(known.workspace ?? ''),
      path: String(known.workspacePath ?? ''),
      permission: String(known.permission ?? created.permission ?? explicitPermission ?? ''),
      ...(typeof known.group === 'string' && known.group !== '' ? { group: known.group } : {}),
      ...(known.access === undefined ? {} : { access: known.access }),
      status: String(known.status ?? 'in_progress'),
      round: Number(known.round) || 1,
      peer: peer.id,
      peerName: peer.name,
      ...(Array.isArray(known.files) && known.files.length > 0
        ? { files: known.files.map(file => ({ name: String(file.name), ...(Number.isSafeInteger(file.bytes) ? { bytes: file.bytes } : {}), ...(typeof file.sha256 === 'string' ? { sha256: file.sha256 } : {}) })) }
        : {}),
      notes,
      ...(typeof known.jobId === 'string' && known.jobId !== '' ? { jobId: known.jobId } : {}),
    }
  }

  const record = {
    id: questId,
    clientSessionId,
    contractorSessionId: sessionId,
    workspaceId: String(workspace.id),
    workspace: String(workspace.title ?? ''),
    workspacePath: String(workspace.path ?? ''),
    permission: String(created.permission ?? explicitPermission ?? ''),
    ...(effectiveGroup === undefined ? {} : { group: effectiveGroup }),
    access: effectiveAccess,
    quest,
    label,
    status: 'in_progress',
    delivery: 'remote',
    round: 1,
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles.map(file => ({ name: file.name, bytes: file.bytes, sha256: file.digest })) }),
    remote: {
      role: 'client',
      peer: peer.id,
      peerName: peer.name,
      url: peer.url,
      questId,
    },
  }

  // The link is what turns the peer's report into a local notification. Start
  // it before the record is cached so a very fast report is applied to a known
  // record; a report that still races the cache is reconciled on `ready`.
  inbox.ensure(peer)
  cache.add(record)

  let jobId
  try {
    const started = questJobs.start(record, exec.callId === undefined ? undefined : {
      callId: exec.callId,
      rootCallId: exec.rootCallId ?? exec.callId,
    })
    if (started.jobId !== undefined) {
      jobId = started.jobId
      cache.patch(record.id, { delivery: 'job', jobId })
    } else {
      notes.push('本机没有后台任务服务；远端回报会通过链路/对账写入本地记录，用 guild_collect 读取。')
    }
  } catch (error) {
    // The peer already accepted the quest; failing the publish here would leave
    // an untracked remote session. Degrade to collect-only and say so.
    notes.push(`本机无法登记回报任务（${String(error?.message ?? error)}）；远端回报会通过链路/对账写入本地记录，用 guild_collect 读取。`)
    if (settings.reportDelivery === 'job') {
      notes.push('reportDelivery: "job" 在远端委托上降级为 collect-only：对端已经接收，不能把已投递的委托回滚。')
    }
  }

  // The peer may have reported before this instance registered its job: the
  // event handler patches the cache but has no receiver to settle yet. Settle
  // the freshly registered job from the cached terminal state, and run one
  // reconciliation to cover an event that raced `cache.add`.
  const raced = cache.get(questId)
  if (raced !== undefined && (raced.status === 'completed' || raced.status === 'declined')) {
    if (jobId !== undefined) {
      if (raced.status === 'completed') {
        questJobs.deliver(questId, {
          status: 'completed',
          result: remoteReportResult(peer, questId, String(raced.summary ?? ''), Array.isArray(raced.artifacts) ? raced.artifacts : [], Array.isArray(raced.files) ? raced.files : []),
          detail: `reported by peer ${peer.id}`,
        }, 1)
      } else {
        questJobs.deliver(questId, {
          status: 'failed',
          detail: `declined by peer ${peer.id}: ${String(raced.summary ?? '')}`,
        }, 1)
      }
    }
  } else {
    void inbox.reconcile(peer)
  }

  return {
    questId,
    sessionId,
    clientSessionId,
    workspace: record.workspace,
    path: record.workspacePath,
    permission: record.permission,
    ...(record.group === undefined ? {} : { group: record.group }),
    access: record.access,
    status: 'in_progress',
    round: 1,
    peer: peer.id,
    peerName: peer.name,
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles.map(file => ({ ...file, sha256: file.digest })) }),
    notes,
    ...(jobId === undefined ? {} : { jobId }),
  }
}

/**
 * Render the second, machine-readable block for a remote publish result.
 * Kept next to the publish logic so the block and the record cannot drift.
 * @param {object} value - tool result value.
 * @returns {object} text block.
 */
export function remoteQuestBlock(value) {
  return recordBlock(questRecord({
    questId: value.questId,
    clientSessionId: value.clientSessionId,
    contractorSessionId: value.sessionId,
    workspace: value.workspace,
    workspacePath: value.path,
    permission: value.permission,
    ...(value.group === undefined ? {} : { group: value.group }),
    ...(value.access === undefined ? {} : { access: value.access }),
    delivery: value.jobId === undefined ? 'remote' : 'job',
    round: value.round,
    ...(value.jobId === undefined ? {} : { jobId: value.jobId }),
    remote: {
      role: 'client',
      peer: value.peer,
      peerName: value.peerName,
      questId: value.questId,
    },
  }))
}

/** Text paragraph the remote publish result renders. */
export function remotePublishText(value) {
  return [
    `已把委托交给远端节点「${value.peerName}」（${value.peer}）的工作区「${value.workspace}」的新会话（${value.sessionId}），初始权限：${value.permission}。`,
    ...(value.group === undefined
      ? []
      : [`ACL：group ${value.group}，access ${value.access.owner}${value.access.group}${value.access.other}（与 sandbox 权限是两套概念）。`]),
    '模型：远端部署默认模型（远端委托不支持指定模型）。',
    ...(value.files === undefined
      ? []
      : [`随委托投递：${filesSummary(value.files)}（已跨机传输，只读副本）。`]),
    '该会话已在远端工作区侧栏中，你可以直接在那边打开、插话或修改权限。',
    '报告通过本机到远端的常驻事件流推回；常驻链路断开时任务保持 in_progress，远端恢复并完成后会自动对账，不会自动判失败。',
    value.jobId === undefined
      ? '本机没有后台任务承载回报；用 guild_collect 读取远端回报。'
      : `回报由后台任务 ${value.jobId} 承载：报告就绪时会通知本会话，用 job_output 读取；也可以随时用 guild_collect 主动对账。`,
    ...value.notes.map(note => `注意：${note}`),
  ].join('\n')
}
