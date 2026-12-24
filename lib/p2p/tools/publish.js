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
 * the guild-server dialect (server-generated id, envelope
 * response) lives in `lib/guild-server/tools/publish.js`.
 * @module dsh-session-guild/lib/p2p/tools/publish
 */

import { randomUUID } from 'node:crypto'
import { access as sharedAccess } from '../../shared/access.js'
import { commissionView } from '../../shared/commission-view.js'
import { files } from '../../shared/files.js'
import { publishRender } from '../../shared/publish-render.js'
import { protocol } from '../../shared/protocol.js'
import { records, recordExtra } from '../../shared/records.js'
import { p2pExtra } from '../extra.js'
import { remoteHelper } from '../../shared/remote-helper.js'
import { reportHelper } from '../../shared/report-helper.js'
import { signals } from '../../shared/signals.js'
import { routes } from '../routes.js'
import { transfer } from './transfer.js'
import { common } from '../../shared/common.js'

const DIRECT_COMMISSION_ID_HEX = 16

/**
 * @typedef {import('../../../types/domain.js').PublishArgs & { reasoning_effort?: string }} PublishToolArgs
 * @typedef {import('../../../types/domain.js').GuildRuntime & {
 *   implementation?: string,
 * }} P2PPublishRuntime
 */

/**
 * A publisher-minted id with 64 bits of randomness. The old 32-bit id could
 * collide and turn two different commissions into one idempotent replay.
 * @returns {string}
 */
function newDirectCommissionId() {
  return `q-${randomUUID().replace(/-/gu, '').slice(0, DIRECT_COMMISSION_ID_HEX)}`
}

/**
 * Mint an id that does not collide with a commission already known to this
 * client. After a few attempts fall back to a full UUID rather than risk
 * merging two commissions.
 * @param {object | undefined} cache - client commission cache.
 * @returns {string}
 */
function directCommissionIdFor(cache) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = newDirectCommissionId()
    if (typeof cache?.get !== 'function' || cache.get(candidate) === undefined) return candidate
  }
  return `q-${randomUUID()}`
}

/**
 * The commissionClient-facing projection owned by the direct-peer implementation.
 * @param {object} value - internal remote publish result.
 * @returns {import('../../../types/domain.js').PublishResult} commissionClient-facing publish result.
 */
function clientResult(value) {
  return {
    commission: /** @type {import('../../../types/domain.js').CommissionView} */ (commissionView.commissionView(value)),
  }
}

/**
 * @param {{
 *   runtime: P2PPublishRuntime,
 *   args: PublishToolArgs,
 *   exec: import('../../../types/host.js').ToolExec,
 *   target: { peer: import('../peers.js').PeerConfig, workspace: Record<string, unknown> },
 * }} deps
 * @returns {Promise<import('../../../types/domain.js').PublishToolResult>} the tool result value.
 */
async function publishP2PCommission({ runtime, args, exec, target }) {
  const { settings } = runtime
  const peers = /** @type {import('../peers.js').P2PPeers} */ (runtime.peers)
  const sessions = /** @type {object} */ (runtime.sessions)
  const cache = /** @type {object} */ (runtime.cache)
  const commissionJobs = /** @type {object} */ (runtime.commissionJobs)
  const inbox = /** @type {object} */ (runtime.inbox)
  const identity = /** @type {import('../../../types/domain.js').AuthIdentity} */ (runtime.identity)
  const attachments = /** @type {object | undefined} */ (runtime.attachments)
  const fs = /** @type {object | undefined} */ (runtime.fs)
  const agent = exec.agent
  if (agent === undefined) throw new Error('guild_publish_commission 需要由 Agent 承载的会话')
  const peer = target?.peer
  const workspace = target?.workspace
  if (peer === undefined || workspace === undefined) {
    throw new Error('publishP2PCommission 需要一个已解析的 p2p implementation')
  }
  // Build the client cache before talking to the server: a duplicate publish
  // may refer to a commission this session already knows, and reusing that record
  // is what keeps a replay from registering a second report job.
  await cache.ensureClient(agent.session)

  const commission = String(args?.commission ?? '').trim()
  if (commission.length === 0) throw new Error('commission 不能为空')
  // Remote targets are chosen with the model/user interaction in the caller,
  // not a plugin approval card: the reason and source travel with the request.
  const routing = protocol.routingFromArgs(args, { required: true })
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
  // A direct implementation has no ACL group, so its group digit is 0. The receiver
  // still decides and reports the effective value.
  const access = group === undefined ? sharedAccess.accessWithoutGroup(requestedAccess) : requestedAccess

  // Resolve before approval and before any upload: a bad path or an oversized
  // set must fail while nothing has been created on either machine.
  const { sources } = await files.resolveSources({
    attachments,
    fs,
    session: agent.session,
    files: args?.files,
    limits: files.fileLimitsOf(settings.receiver),
  })

  // A direct plugin-to-plugin receiver keys its own idempotency ledger by the
  // publisher-minted id, so that dialect sends one. Mint it before uploading
  // so the bytes are stored under the commission they belong to.
  const directCommissionId = directCommissionIdFor(cache)

  // The bytes travel before the request that references them; the peer stores
  // them under this commission and stages them into the new session.
  const uploadedFiles = sources.length === 0
    ? []
    : await transfer.exportP2PFiles({
        runtime,
        peer,
        commissionId: directCommissionId,
        sources,
        signal: signals.turnSignal(exec),
      })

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
  const created = await routes.publish(peer, {
    commissionId: directCommissionId,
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
    routing,
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
  }, peers.auth())
  if (created === null || typeof created !== 'object' || Array.isArray(created)) {
    throw new Error(`远端节点「${peer.name}」的发布响应缺少业务数据对象；检查两端插件/server 版本是否一致`)
  }

  // The direct peer returns the id this side sent; reading it from the response
  // still covers a peer that normalizes it.
  const commissionId = typeof created?.commissionId === 'string' && created.commissionId.trim() !== ''
    ? created.commissionId.trim()
    : directCommissionId
  const sessionId = typeof created?.commissionSessionId === 'string' ? created.commissionSessionId : ''
  if (sessionId === '') {
    throw new Error(`远端节点「${peer.name}」没有返回 commissionSession id；检查两端插件版本是否一致`)
  }

  const notes = Array.isArray(created.notes) ? [...created.notes] : []
  if (created.duplicate === true) {
    notes.push('同一请求内容此前已被远端接收；本次是幂等重放（duplicate: true），复用原委托')
  }
  notes.push(`commissionSession 位于远端节点「${peer.name}」的工作区「${workspace.title ?? workspace.id}」；产物引用指向该机器上的文件，文件本体通过 files 传输。`)
  const effectiveGroup = typeof created.group === 'string' && created.group !== '' ? created.group : group
  const effectiveAccess = created.access === undefined || created.access === null
    ? access
    : sharedAccess.normalizeAccess(created.access)

  // A duplicate replays the first result. If this session already holds that
  // commission, do not add/replace it or start a second report job: the live job (or
  // the completed record) is still the one that owns the commission session.
  const known = cache.get(commissionId)
  if (created.duplicate === true && known !== undefined) {
    if (!remoteHelper.isClient(known) || remoteHelper.nodeOf(known) !== peer.id || known.clientSessionId !== clientSessionId) {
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
    const knownExtra = recordExtra.extraOf(known)
    const extra = recordExtra.merge(known, {
      remote: remoteHelper.remoteOf(known) ?? {
        role: 'client',
        node: peer.id,
        nodeName: peer.name,
        url: peer.url,
        commissionId,
      },
      ...(knownExtra.group === undefined && effectiveGroup !== undefined ? { group: effectiveGroup } : {}),
      ...(knownExtra.access === undefined ? { access: effectiveAccess } : {}),
    })
    const blockRecord = {
      commissionId,
      title: label,
      status: String(known.status ?? records.RECORD_STATUS.InProgress),
      sessionId: String(known.commissionSessionId ?? sessionId),
      clientSessionId,
      workspace: String(known.workspace ?? ''),
      path: String(known.workspacePath ?? ''),
      sandboxPermission: String(known.sandboxPermission ?? created.sandboxPermission ?? explicitSandboxPermission ?? ''),
      round: Number(known.round) || 1,
      acceptance: known.acceptance === 'accepted' ? 'accepted' : 'pending',
      ...(known.question === undefined ? {} : { question: known.question }),
      delivery,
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
    commission,
    label,
    status: records.RECORD_STATUS.InProgress,
    delivery: 'remote',
    round: 1,
    acceptance: 'pending',
    implementation: runtime.implementation ?? 'p2p',
    extra: p2pExtra.compose({
      remote: {
        role: 'client',
        node: peer.id,
        nodeName: peer.name,
        url: peer.url,
        commissionId,
      },
      group: effectiveGroup,
      access: effectiveAccess,
      routing,
    }),
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
  }

  // p2p reports arrive through status polling. Start the poller before the
  // record is cached; publish also runs an immediate reconciliation after the
  // record and job exist, covering a report that races either step.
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
    notes.push(`本机无法登记回报任务（${common.errorText(error)}）；远端回报会通过链路/对账写入本地记录，用 guild_collect 读取。`)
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
          result: reportHelper.reportResultFor(raced) ?? String(raced.summary ?? ''),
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
    round: 1,
    acceptance: current?.acceptance === 'accepted' ? 'accepted' : 'pending',
    ...(current?.question === undefined ? {} : { question: current.question }),
    delivery,
    extra: record.extra,
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
    notes,
    ...(jobId === undefined ? {} : { jobId }),
    implementation: record.implementation ?? runtime.implementation ?? 'p2p',
  }
  return { pendingBlock: publishRender.publishCommissionBlock(blockRecord), result: clientResult(blockRecord) }
}

export const publish = Object.freeze({ publishP2PCommission, newDirectCommissionId, directCommissionIdFor })
