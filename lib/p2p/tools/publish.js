/**
 * `guild_publish_commission` on a direct plugin↔plugin implementation.
 *
 * The peer creates the Session, so the publisher's job is to send a
 * self-contained request, record the commission durably in its own Session log, and
 * register the report receiver. The peer's session id is known synchronously
 * (the peer creates the session before it answers), so the tool contract is the
 * same as a local publish.
 *
 * A local background job is only the notification carrier. The peer already
 * accepted the commission, so a host without `jobs` must not fail the publish: the
 * report still arrives over the peer link (or is reconciled by `guild_collect`).
 *
 * This is the direct dialect: the client mints the `commissionId` and sends
 * `protocol: 1`; the guild-server dialect (server-generated id, envelope
 * response) lives in `lib/guild-server/tools/publish.js`.
 * @module dsh-session-guild/lib/p2p/tools/publish
 */

import { randomUUID } from 'node:crypto'
import { access as sharedAccess } from '../../shared/access.js'
import { apply } from '../../shared/apply.js'
import { commissionView } from '../../shared/commission-view.js'
import { files } from '../../shared/files.js'
import { protocol } from '../../shared/protocol.js'
import { publishRender } from '../../shared/publish-render.js'
import { records } from '../../shared/records.js'
import { signals } from '../../shared/signals.js'
import { routes } from '../routes.js'
import { transfer } from './transfer.js'

/**
 * The commissionClient-facing projection owned by the direct-peer implementation.
 * @param {object} value - internal remote publish result.
 * @returns {object} commissionClient-facing publish result.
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
async function publishP2PQuest({ runtime, args, exec, target }) {
  const { settings, peers, sessions, permissions, cache, commissionJobs, inbox, host, identity } = runtime
  const agent = exec.agent
  if (agent === undefined) throw new Error('guild_publish_commission 需要由 Agent 承载的会话')
  const peer = target?.peer
  const workspace = target?.workspace
  if (peer === undefined || workspace === undefined) {
    throw new Error('publishP2PQuest 需要一个已解析的 p2p implementation')
  }
  // This implementation owns the direct dialect only; a guild-server implementation is
  // dispatched to its own implementation. Failing loudly beats sending direct
  // routes to a Guild Server.
  if (peers.implementationOfPeer(peer) !== 'p2p') {
    throw new Error(`「${peer.id}」是 guild-server implementation，不是直连节点`)
  }

  // Build the client cache before talking to the server: a duplicate publish
  // may refer to a commission this session already knows, and reusing that record
  // is what keeps a replay from registering a second report job.
  await cache.ensureClient(agent.session)

  const commission = String(args?.commission ?? '').trim()
  if (commission.length === 0) throw new Error('commission 不能为空')
  // A direct implementation keeps its deployment default model; the wire carries no
  // model selection and the receiver never applies one.
  if (args?.provider !== undefined || args?.model !== undefined || args?.reasoningEffort !== undefined || args?.reasoning_effort !== undefined) {
    throw new Error(
      'p2p 契约委托始终使用目标节点的部署默认模型；'
      + 'provider/model/reasoningEffort 仅支持 local 契约委托',
    )
  }
  const explicitSandboxPermission = typeof args?.sandboxPermission === 'string' && args.sandboxPermission.trim() !== ''
    ? args.sandboxPermission.trim()
    : null
  const group = sharedAccess.normalizeGroup(args?.group)
  const requestedAccess = sharedAccess.normalizeAccess(args?.access)
  // A direct implementation has no ACL group, so its group bits are empty. The receiver
  // still decides and reports the effective value.
  const access = group === undefined ? sharedAccess.accessWithoutGroup(requestedAccess) : requestedAccess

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

  // The bytes travel before the request that references them; the peer stores
  // them under this node's namespace and stages them into the new session.
  const uploadedFiles = sources.length === 0
    ? []
    : await transfer.exportP2PFiles({ runtime, peer, sources, signal: signals.turnSignal(exec) })

  const clientSessionId = String(agent.session.id)
  const clientTitle = await sessions.sessionTitleOf(clientSessionId)
  const label = records.commissionLabel(args)
  const node = {
    nodeId: settings.receiver.nodeId,
    nodeName: settings.receiver.nodeName,
    description: settings.receiver.description,
  }
  if (typeof identity?.publicKeyBase64 !== 'string' || typeof identity?.fingerprint !== 'string') {
    throw new Error('本机 Ed25519 身份不可用，remote 发布无法对请求签名')
  }
  const client = {
    ...node,
    sessionId: clientSessionId,
    title: clientTitle ?? '',
  }
  // A direct plugin-to-plugin receiver keys its own idempotency ledger by the
  // publisher-minted id, so that dialect sends one.
  const directQuestId = `q-${randomUUID().slice(0, 8)}`

  const created = await routes.publish(peer, {
    protocol: protocol.PROTOCOL_VERSION,
    commissionId: directQuestId,
    workspace: String(workspace.id),
    title: label,
    commission,
    // Omitted means "the peer's own default". Never the publisher's preset:
    // inheriting across machines would silently widen or narrow the grant, and
    // the peer has no caller Session to read anyway.
    sandboxPermission: explicitSandboxPermission,
    client,
    ...(group === undefined ? {} : { group }),
    access,
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
  }, peers.auth())
  if (created === null || typeof created !== 'object' || Array.isArray(created)) {
    throw new Error(`远端节点「${peer.name}」的发布响应缺少业务数据对象；检查两端插件/server 版本是否一致`)
  }

  // The direct peer returns the id this side sent; reading it from the response
  // still covers a peer that normalizes it.
  const commissionId = typeof created?.commissionId === 'string' && created.commissionId.trim() !== ''
    ? created.commissionId.trim()
    : directQuestId
  const sessionId = typeof created?.commissionSessionId === 'string' ? created.commissionSessionId : ''
  if (sessionId === '') {
    throw new Error(`远端节点「${peer.name}」没有返回 commissionSession id；检查两端插件版本是否一致`)
  }

  const notes = Array.isArray(created.notes) ? [...created.notes] : []
  if (created.duplicate === true) {
    notes.push('同一请求内容此前已被远端接收；本次是幂等重放（duplicate: true），复用原委托')
  }
  notes.push(`commissionSession 位于远端节点「${peer.name}」的工作区「${workspace.title ?? workspace.id}」；产物路径是该机器上的路径。`)
  const effectiveGroup = typeof created.group === 'string' && created.group !== '' ? created.group : group
  const effectiveAccess = created.access === undefined || created.access === null
    ? access
    : sharedAccess.normalizeAccess(created.access)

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
    const delivery = known.delivery === 'job' || known.delivery === 'prompt' || known.delivery === 'remote'
      ? known.delivery
      : (typeof known.jobId === 'string' && known.jobId !== '' ? 'job' : 'remote')
    const extra = known.extra ?? { node: peer.id, nodeName: peer.name }
    const blockRecord = {
      commissionId,
      title: label,
      status: String(known.status ?? records.RECORD_STATUS.InProgress),
      sessionId: String(known.commissionSessionId ?? sessionId),
      clientSessionId,
      workspace: String(known.workspace ?? ''),
      path: String(known.workspacePath ?? ''),
      sandboxPermission: String(known.sandboxPermission ?? created.sandboxPermission ?? explicitSandboxPermission ?? ''),
      ...(typeof known.group === 'string' && known.group !== '' ? { group: known.group } : {}),
      ...(known.access === undefined ? {} : { access: known.access }),
      round: Number(known.round) || 1,
      delivery,
      node: peer.id,
      nodeName: peer.name,
      extra,
      ...(Array.isArray(known.files) && known.files.length > 0 ? { files: known.files } : {}),
      notes,
      ...(typeof known.jobId === 'string' && known.jobId !== '' ? { jobId: known.jobId } : {}),
      implementation: known.implementation ?? runtime.implementation ?? 'p2p',
    }
    return { pendingBlock: publishRender.publishCommissionBlock(blockRecord), result: clientResult(blockRecord) }
  }

  const record = {
    id: commissionId,
    clientSessionId,
    commissionSessionId: sessionId,
    workspaceId: String(workspace.id),
    workspace: String(workspace.title ?? ''),
    workspacePath: String(workspace.path ?? ''),
    sandboxPermission: String(created.sandboxPermission ?? explicitSandboxPermission ?? ''),
    ...(effectiveGroup === undefined ? {} : { group: effectiveGroup }),
    access: effectiveAccess,
    commission,
    label,
    status: records.RECORD_STATUS.InProgress,
    delivery: 'remote',
    round: 1,
    implementation: runtime.implementation ?? 'p2p',
    extra: { node: peer.id, nodeName: peer.name },
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
    remote: {
      role: 'client',
      node: peer.id,
      nodeName: peer.name,
      url: peer.url,
      commissionId,
    },
  }

  // The link is what turns the peer's report into a local notification. Start
  // it before the record is cached so a very fast report is applied to a known
  // record; a report that still races the cache is reconciled on `ready`.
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
    // The peer already accepted the commission; failing the publish here would leave
    // an untracked remote session. Degrade to collect-only and say so.
    notes.push(`本机无法登记回报任务（${String(error?.message ?? error)}）；远端回报会通过链路/对账写入本地记录，用 guild_collect 读取。`)
    if (settings.reportDelivery === 'job') {
      notes.push('reportDelivery: "job" 在远端委托上降级为 collect-only：节点已经接收，不能把已投递的委托回滚。')
    }
  }

  // The peer may have reported before this instance registered its job: the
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
          detail: `节点 ${peer.id} 已回报`,
        }, 1)
      } else {
        commissionJobs.deliver(commissionId, {
          status: 'failed',
          detail: `节点 ${peer.id} 已拒绝：${String(raced.summary ?? '')}`,
        }, 1)
      }
    }
  } else {
    void inbox.reconcile(peer)
  }

  const current = cache.get(commissionId)
  const delivery = current?.delivery === 'job' || current?.delivery === 'prompt' || current?.delivery === 'remote'
    ? current.delivery
    : (jobId === undefined ? 'remote' : 'job')
  const blockRecord = {
    commissionId,
    title: label,
    status: records.RECORD_STATUS.InProgress,
    sessionId,
    clientSessionId,
    workspace: record.workspace,
    path: record.workspacePath,
    sandboxPermission: record.sandboxPermission,
    ...(record.group === undefined ? {} : { group: record.group }),
    access: record.access,
    round: 1,
    delivery,
    node: peer.id,
    nodeName: peer.name,
    extra: record.extra,
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
    notes,
    ...(jobId === undefined ? {} : { jobId }),
    implementation: record.implementation ?? runtime.implementation ?? 'p2p',
  }
  return { pendingBlock: publishRender.publishCommissionBlock(blockRecord), result: clientResult(blockRecord) }
}

export const publish = Object.freeze({ publishP2PQuest })
