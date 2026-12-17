/**
 * guild-server implementation of `guild_publish_commission`.
 *
 * A Guild Server resolves the effective group, the commission session and the
 * commission id itself, then forwards the commission to the target node. This side
 * therefore sends no protocol field, no client-minted commission id and no `guild`
 * block: the server owns those facts and reports them back in `data`.
 * @module dsh-session-guild/lib/guild-server/tools/publish
 */

import { access as accessModule } from '../../shared/access.js'
import { apply } from '../../shared/apply.js'
import { commissionView } from '../../shared/commission-view.js'
import { files } from '../../shared/files.js'
import { publishRender } from '../../shared/publish-render.js'
import { records } from '../../shared/records.js'
import { signals } from '../../shared/signals.js'
import { guildServerClient } from '../client.js'
import { upload } from '../upload.js'

/**
 * The delivery mode actually used by the round. The guild-server has no local
 * agent session, so a missing mode degrades to a remote report; a recorded job
 * id still means the report is delivered to a local job.
 * @param {object} record - cached record.
 * @returns {'job' | 'prompt' | 'remote'} actual delivery mode.
 */
function deliveryOf(record) {
  if (record?.delivery === 'job' || record?.delivery === 'prompt' || record?.delivery === 'remote') {
    return record.delivery
  }
  return typeof record?.jobId === 'string' && record.jobId !== '' ? 'job' : 'remote'
}

/**
 * The commissionClient-facing publish result: one public Commission snapshot.
 * `sandboxPermission` is never reported: the guild-server has no outlet for the
 * granted preset, and the request hint is not stored as the granted value.
 * @param {object} value - internal guild-server publish result.
 * @returns {{ commission: object }} commissionClient-facing publish result.
 */
function clientResult(value) {
  return { commission: commissionView.commissionView(value) }
}

/**
 * @param {{
 *   runtime: object,
 *   args: object,
 *   exec: object,
 *   target: { peer: object, workspace: object },
 * }} deps
 * @returns {Promise<object>} the tool result value.
 */
async function publishServerQuest({ runtime, args, exec, target }) {
  const { settings, peers, sessions, permissions, cache, commissionJobs, inbox, host } = runtime
  const agent = exec.agent
  if (agent === undefined) throw new Error('guild_publish_commission 需要由 Agent 支撑的会话')
  const peer = target?.peer
  const workspace = target?.workspace
  if (peer === undefined || workspace === undefined) {
    throw new Error('publishServerQuest 需要一个已解析的 guild-server 实现')
  }
  // This implementation owns the guild-server dialect only; a direct peer is
  // dispatched to its own implementation. Failing loudly beats sending
  // guild-server routes to a direct plugin.
  if (peers.implementationOfPeer(peer) !== 'server') {
    throw new Error(`"${peer.id}" 是直连节点，不是 guild-server 实现`)
  }
  // Build the client cache before talking to the server: a duplicate publish
  // may refer to a commission this session already knows, and reusing that record
  // is what keeps a replay from registering a second report job.
  await cache.ensureClient(agent.session)

  const commission = String(args?.commission ?? '').trim()
  if (commission.length === 0) throw new Error('commission 不能为空')
  // A guild-server implementation keeps its deployment default model; the wire carries
  // no model selection and the server never applies one.
  if (args?.provider !== undefined || args?.model !== undefined || args?.reasoningEffort !== undefined || args?.reasoning_effort !== undefined) {
    throw new Error(
      '远端委托始终使用目标部署的默认模型；'
      + 'provider/model/reasoningEffort 仅支持本地委托',
    )
  }
  const explicitSandboxPermission = typeof args?.sandboxPermission === 'string' && args.sandboxPermission.trim() !== ''
    ? args.sandboxPermission.trim()
    : null
  const group = accessModule.normalizeGroup(args?.group)
  // A Guild Server resolves an omitted group to the owner's primary group, so
  // the group bits stay at their default (750) instead of being emptied.
  const access = accessModule.normalizeAccess(args?.access)

  // Resolve before approval and before any upload: a bad path or an oversized
  // set must fail while nothing has been created on either machine.
  const { sources } = await files.resolveSources({
    host,
    session: agent.session,
    files: args?.files,
    limits: files.fileLimitsOf(settings.receiver),
  })

  const approval = await permissions.confirmPublishQuest(
    agent,
    exec,
    { title: `${peer.name} / ${workspace.title ?? workspace.id}`, path: workspace.path },
    { name: explicitSandboxPermission ?? '远端节点默认权限' },
    commission,
    sources,
  )
  if (!approval.ok) throw new Error(approval.message ?? '委托未获批准')

  const identity = peers.auth()
  if (typeof identity?.publicKeyBase64 !== 'string' || typeof identity?.fingerprint !== 'string') {
    throw new Error('本机 Ed25519 身份不可用，远端发布无法为请求签名')
  }
  // The bytes travel before the request that references them; the target node
  // stages them under the Guild Server's namespace.
  const uploadedFiles = await upload.uploadSources({ runtime, peer, sources, signal: signals.turnSignal(exec) })

  const clientSessionId = String(agent.session.id)
  const clientTitle = await sessions.sessionTitleOf(clientSessionId)
  const label = records.commissionLabel(args)
  const client = {
    nodeId: settings.receiver.nodeId,
    nodeName: settings.receiver.nodeName,
    description: settings.receiver.description,
    sessionId: clientSessionId,
    title: clientTitle ?? '',
  }
  // No protocol, no client commissionId, no `guild`: the Guild Server generates and
  // fills these in when it forwards the request.
  const created = await guildServerClient.publish(peer, {
    workspace: String(workspace.id),
    title: label,
    commission,
    ...(explicitSandboxPermission === null ? {} : { sandboxPermission: explicitSandboxPermission }),
    client,
    ...(group === undefined ? {} : { group }),
    access,
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
  }, identity)
  if (created === null || typeof created !== 'object' || Array.isArray(created)) {
    throw new Error(`远端节点「${peer.name}」的发布响应缺少业务数据对象；检查 Guild Server 版本是否与插件一致`)
  }

  const commissionId = typeof created?.commissionId === 'string' && created.commissionId.trim() !== ''
    ? created.commissionId.trim()
    : ''
  if (commissionId === '') {
    throw new Error(`远端节点「${peer.name}」没有返回 commissionId；检查 Guild Server 版本是否与插件一致`)
  }

  const notes = Array.isArray(created.notes) ? [...created.notes] : []
  if (created.duplicate === true) {
    notes.push('同一请求内容此前已被远端接收；本次是幂等重放（duplicate: true），复用原委托')
  }
  notes.push(`commissionSession 位于远端节点「${peer.name}」的工作区「${workspace.title ?? workspace.id}」；产物路径是该机器上的路径。`)
  // The publish response no longer repeats the request or carries the effective
  // ACL. Read the commission back through `POST /commissions` for the effective group and
  // access bits. The actually granted permission has no wire outlet, so it is
  // kept as the requested hint and labelled as such.
  let effectiveGroup = group
  let effectiveAccess = access
  try {
    const snapshot = await guildServerClient.status(peer, { id: commissionId }, {}, identity)
    if (snapshot?.status === 'missing') {
      throw new Error(`${String(snapshot.code ?? 'not-found')} ${String(snapshot.error ?? '')}`.trim())
    }
    const snapshotGroup = accessModule.normalizeGroup(snapshot?.group)
    if (snapshotGroup !== undefined) effectiveGroup = snapshotGroup
    if (snapshot?.access !== undefined && snapshot?.access !== null) {
      effectiveAccess = accessModule.normalizeAccess(snapshot.access)
    }
  } catch (error) {
    notes.push(`发布已成功，但读取有效 ACL 失败（${String(error?.message ?? error)}）；本地记录里的 group/access 可能不是服务端最终值。`)
  }

  // A duplicate replays the first result. If this session already holds that
  // commission, do not add/replace it or start a second report job: the live job (or
  // the completed record) is still the one that owns the commission session.
  const known = cache.get(commissionId)
  if (created.duplicate === true && known !== undefined) {
    if (known.remote?.role !== 'client' || known.remote?.node !== peer.id || known.clientSessionId !== clientSessionId) {
      throw new Error(
        `服务端把本次发布视为 commissionId ${commissionId} 的幂等重放，但该委托属于另一个客户端会话；`
        + '请改动请求内容（commission/title/files）后重试，或在该会话里查看原委托',
      )
    }
    inbox.ensure(peer)
    notes.push(`当前委托状态：${String(known.status ?? records.RECORD_STATUS.InProgress)}${Number(known.round) > 1 ? `，第 ${Number(known.round)} 轮` : ''}`)
    const extra = known.extra ?? { node: peer.id, nodeName: peer.name }
    // A cached record from an older release may still carry the request hint in
    // the field commissionView treats as the granted preset. Clear it, and keep
    // the target identity available to later list/collect projections.
    await cache.patch(commissionId, { extra, sandboxPermission: '' })
    const knownStatus = typeof known.status === 'string' && known.status !== ''
      ? known.status
      : records.RECORD_STATUS.InProgress
    const blockRecord = {
      commissionId,
      clientSessionId,
      workspace: String(known.workspace ?? ''),
      path: String(known.workspacePath ?? ''),
      title: label,
      status: knownStatus,
      sandboxPermission: '',
      ...(typeof known.group === 'string' && known.group !== '' ? { group: known.group } : {}),
      ...(known.access === undefined ? {} : { access: known.access }),
      round: Number(known.round) || 1,
      delivery: deliveryOf(known),
      node: peer.id,
      nodeName: peer.name,
      extra,
      ...(Array.isArray(known.files) && known.files.length > 0 ? { files: known.files } : {}),
      notes,
      ...(typeof known.jobId === 'string' && known.jobId !== '' ? { jobId: known.jobId } : {}),
      implementation: known.implementation ?? runtime.implementation ?? 'server',
    }
    return { pendingBlock: publishRender.publishCommissionBlock(blockRecord), result: clientResult(blockRecord) }
  }

  const extra = { node: peer.id, nodeName: peer.name }
  const record = {
    id: commissionId,
    clientSessionId,
    workspaceId: String(workspace.id),
    workspace: String(workspace.title ?? ''),
    workspacePath: String(workspace.path ?? ''),
    // The guild-server has no outlet for the granted preset. The request hint is
    // deliberately not stored here: commissionView treats this field as granted.
    sandboxPermission: '',
    ...(effectiveGroup === undefined ? {} : { group: effectiveGroup }),
    access: effectiveAccess,
    commission,
    label,
    title: label,
    status: records.RECORD_STATUS.InProgress,
    delivery: 'remote',
    round: 1,
    implementation: runtime.implementation ?? 'server',
    extra,
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
    remote: {
      role: 'client',
      node: peer.id,
      nodeName: peer.name,
      url: peer.url,
      commissionId,
    },
  }

  // The link is what turns the server's report into a local notification.
  // Start it before the record is cached so a very fast report is applied to a
  // known record; a report that still races the cache is reconciled on `ready`.
  inbox.ensure(peer)
  cache.add(record)

  let jobId
  try {
    const started = commissionJobs.start(record, exec.callId === undefined ? undefined : {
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
    // The server already accepted the commission; failing the publish here would
    // leave an untracked remote session. Degrade to collect-only and say so.
    notes.push(`本机无法登记回报任务（${String(error?.message ?? error)}）；远端回报会通过链路/对账写入本地记录，用 guild_collect 读取。`)
    if (settings.reportDelivery === 'job') {
      notes.push('reportDelivery: "job" 在远端委托上降级为 collect-only：节点已经接收，不能把已投递的委托回滚。')
    }
  }

  // The server may have reported before this instance registered its job: the
  // event handler patches the cache but has no receiver to settle yet. Settle
  // the freshly registered job from the cached terminal state, and run one
  // reconciliation to cover an event that raced `cache.add`.
  const raced = cache.get(commissionId)
  if (raced !== undefined && (raced.status === records.RECORD_STATUS.Completed || raced.status === records.RECORD_STATUS.Declined)) {
    if (jobId !== undefined) {
      if (raced.status === records.RECORD_STATUS.Completed) {
        commissionJobs.deliver(commissionId, {
          status: 'completed',
          result: apply.remoteReportResult(peer, commissionId, String(raced.summary ?? ''), Array.isArray(raced.artifacts) ? raced.artifacts : [], Array.isArray(raced.files) ? raced.files : []),
          detail: `已由远端节点 ${peer.id} 回报`,
        }, 1)
      } else {
        commissionJobs.deliver(commissionId, {
          status: 'failed',
          detail: `已被远端节点 ${peer.id} 拒绝：${String(raced.summary ?? '')}`,
        }, 1)
      }
    }
  } else {
    void inbox.reconcile(peer)
  }

  // Delivery is the actual mode after the job registration below, not the
  // pre-registration `remote` placeholder.
  const current = cache.get(commissionId) ?? record
  const blockRecord = {
    commissionId,
    clientSessionId,
    workspace: record.workspace,
    path: record.workspacePath,
    title: label,
    status: records.RECORD_STATUS.InProgress,
    sandboxPermission: record.sandboxPermission,
    ...(record.group === undefined ? {} : { group: record.group }),
    access: record.access,
    round: 1,
    delivery: deliveryOf(current),
    node: peer.id,
    nodeName: peer.name,
    extra: record.extra,
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
    notes,
    ...(jobId === undefined ? {} : { jobId }),
    implementation: record.implementation ?? runtime.implementation ?? 'server',
  }
  return { pendingBlock: publishRender.publishCommissionBlock(blockRecord), result: clientResult(blockRecord) }
}

export const publish = Object.freeze({ publishServerQuest })
