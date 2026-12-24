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
import { commissionView } from '../../shared/commission-view.js'
import { files } from '../../shared/files.js'
import { protocol } from '../../shared/protocol.js'
import { publishRender } from '../../shared/publish-render.js'
import { records, recordExtra } from '../../shared/records.js'
import { guildServerExtra } from '../extra.js'
import { remoteHelper } from '../../shared/remote-helper.js'
import { reportHelper } from '../../shared/report-helper.js'
import { signals } from '../../shared/signals.js'
import { guildServerClient } from '../client.js'
import { upload } from '../upload.js'
import { common } from '../../shared/common.js'

/**
 * @typedef {import('../../../types/domain.js').CommissionRecord} CommissionRecord
 * @typedef {import('../../../types/domain.js').CommissionStatus} CommissionStatus
 * @typedef {import('../../../types/domain.js').CommissionView} CommissionView
 * @typedef {import('../../../types/domain.js').GuildRuntime} GuildRuntime
 * @typedef {import('../../../types/domain.js').NormalizedTarget} GuildServerTarget
 * @typedef {import('../../../types/domain.js').PublishArgs} PublishArgs
 * @typedef {import('../../../types/domain.js').PublishToolResult} PublishToolResult
 * @typedef {import('../../../types/domain.js').WorkspaceDiscoveryRow} WorkspaceDiscoveryRow
 * @typedef {import('../../../types/domain.js').DeliveryMode} DeliveryMode
 * @typedef {import('../../../types/domain.js').FileRef} FileRef
 * @typedef {import('../../../types/host.js').ToolExec} ToolExec
 * @typedef {PublishArgs & { reasoning_effort?: string }} ServerPublishArgs
 * @typedef {{ peer: GuildServerTarget, workspace: WorkspaceDiscoveryRow }} ResolvedTarget
 * @typedef {{
 *   nodeId?: string,
 *   privateKey?: object,
 *   publicKeyBase64?: string,
 *   fingerprint?: string,
 * }} ServerAuth
 * @typedef {GuildRuntime & {
 *   implementation?: string,
 *   nodes: { auth(): ServerAuth },
 *   inbox: {
 *     ensure(peer: GuildServerTarget): unknown,
 *     reconcile(peer: GuildServerTarget): Promise<unknown>,
 *   },
 *   cache: import('../../runtime/cache.js').CommissionCache,
 *   sessions: {
 *     sessionTitleOf(sessionId: string): Promise<string | undefined>,
 *   },
 *   commissionJobs: {
 *     start(record: unknown, toolCall?: { callId?: string, rootCallId?: string }): { delivery: DeliveryMode, jobId?: string },
 *     deliver(commissionId: string, outcome: { status: string, result?: string, detail?: string }, round?: number): string | undefined,
 *   },
 *   attachments?: object,
 *   fs?: object,
 * }} LocalRuntime
 */

/**
 * The delivery mode actually used by the round. The guild-server has no local
 * agent session, so a missing mode degrades to a remote report; a recorded job
 * id still means the report is delivered to a local job.
 * @param {CommissionRecord} record - cached record.
 * @returns {DeliveryMode} actual delivery mode.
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
  return { commission: /** @type {CommissionView} */ (commissionView.commissionView(value)) }
}

/**
 * @param {{
 *   runtime: GuildRuntime,
 *   args: ServerPublishArgs,
 *   exec: ToolExec,
 *   target: ResolvedTarget,
 * }} deps
 * @returns {Promise<PublishToolResult>} the tool result value.
 */
async function publishServerCommission({ runtime, args, exec, target }) {
  const { settings, nodes, sessions, cache, commissionJobs, inbox, attachments, fs, implementation } = /** @type {LocalRuntime} */ (runtime)
  const agent = exec.agent
  if (agent === undefined) throw new Error('guild_publish_commission 需要由 Agent 支撑的会话')
  const peer = target?.peer
  const workspace = target?.workspace
  if (peer === undefined || workspace === undefined) {
    throw new Error('publishServerCommission 需要一个已解析的 guild-server 实现')
  }
  // Build the client cache before talking to the server: a duplicate publish
  // may refer to a commission this session already knows, and reusing that record
  // is what keeps a replay from registering a second report job.
  await cache.ensureClient(agent.session)

  const commission = String(args?.commission ?? '').trim()
  if (commission.length === 0) throw new Error('commission 不能为空')
  // Remote targets are chosen by the model/user interaction, not a plugin
  // approval card; reason and source travel with the request for audit.
  const routing = protocol.routingFromArgs(args, { required: true })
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
  // the group digit stays at its default (5 in 750) instead of being zeroed.
  const access = accessModule.normalizeAccess(args?.access)

  // Resolve before approval and before any upload: a bad path or an oversized
  // set must fail while nothing has been created on either machine.
  const { sources } = await files.resolveSources({
    attachments,
    fs,
    session: agent.session,
    files: args?.files,
    limits: files.fileLimitsOf(settings.receiver),
  })

  const identity = nodes.auth()
  if (typeof identity?.publicKeyBase64 !== 'string' || typeof identity?.fingerprint !== 'string') {
    throw new Error('本机 Ed25519 身份不可用，远端发布无法为请求签名')
  }
  // The bytes travel before the request that references them; they are uploaded
  // to the Guild Server's own cache (the receiving node later pulls to a temp file).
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
  // fills these in when it forwards the request. The wire carries the server's
  // routing key (which may name an internal node, for example `N1/main`), and the
  // public workspace row exposes the same key as `routingId` for disambiguation.
  const created = await guildServerClient.publish(peer, {
    workspace: String(workspace.routingId ?? workspace.id),
    title: label,
    commission,
    ...(explicitSandboxPermission === null ? {} : { sandboxPermission: explicitSandboxPermission }),
    client,
    ...(group === undefined ? {} : { group }),
    access,
    routing,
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
  const routingKey = typeof workspace.routingId === 'string' && workspace.routingId !== ''
    ? `（路由键 ${workspace.routingId}）`
    : ''
  notes.push(
    `commissionSession 位于远端节点「${peer.name}」的工作区「${workspace.title ?? workspace.id}」${routingKey}；`
    + '产物引用指向该机器上的文件，文件本体通过 files 传输。',
  )
  // The publish response no longer repeats the request or carries the effective
  // ACL. Read the commission back through the batch `POST /commissions` query for the effective group and
  // access mode. The actually granted permission has no wire outlet, so it is
  // kept as the requested hint and labelled as such.
  let effectiveGroup = group
  let effectiveAccess = access
  try {
    const query = await guildServerClient.reconcile(peer, [{ commissionId }], identity)
    const snapshot = Array.isArray(query?.commissions) ? query.commissions[0] : undefined
    if (snapshot?.status === 'missing') {
      throw new Error(`${String(snapshot.code ?? 'not-found')} ${String(snapshot.error ?? '')}`.trim())
    }
    const snapshotGroup = accessModule.normalizeGroup(snapshot?.group)
    if (snapshotGroup !== undefined) effectiveGroup = snapshotGroup
    if (snapshot?.access !== undefined && snapshot?.access !== null) {
      effectiveAccess = accessModule.normalizeAccess(snapshot.access)
    }
  } catch (error) {
    notes.push(`发布已成功，但读取有效 ACL 失败（${common.errorText(error)}）；本地记录里的 group/access 可能不是服务端最终值。`)
  }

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
    await cache.patch(commissionId, { extra, sandboxPermission: '' })
    // The server may report while this patch is in flight; read the settled
    // state back so the result snapshot matches the cache.
    const currentKnown = cache.get(commissionId) ?? known
    const knownStatusValue = /** @type {unknown} */ (currentKnown.status)
    /** @type {CommissionStatus} */
    const knownStatus = typeof knownStatusValue === 'string' && knownStatusValue !== ''
      ? /** @type {CommissionStatus} */ (knownStatusValue)
      : records.RECORD_STATUS.InProgress
    const knownRound = Number(currentKnown.round) || 1
    notes.push(`当前委托状态：${knownStatus}${knownRound > 1 ? `，第 ${knownRound} 轮` : ''}`)
    const blockRecord = {
      commissionId,
      clientSessionId,
      workspace: String(currentKnown.workspace ?? ''),
      path: String(currentKnown.workspacePath ?? ''),
      title: label,
      status: knownStatus,
      sandboxPermission: '',
      round: knownRound,
      acceptance: currentKnown.acceptance === 'accepted' ? 'accepted' : 'pending',
      ...(currentKnown.question === undefined ? {} : { question: currentKnown.question }),
      delivery: deliveryOf(currentKnown),
      extra: recordExtra.extraOf(currentKnown),
      ...(Array.isArray(currentKnown.files) && currentKnown.files.length > 0 ? { files: currentKnown.files } : {}),
      notes,
      ...(typeof currentKnown.jobId === 'string' && currentKnown.jobId !== '' ? { jobId: currentKnown.jobId } : {}),
      implementation: currentKnown.implementation ?? implementation ?? 'server',
    }
    return { pendingBlock: publishRender.publishCommissionBlock(blockRecord), result: clientResult(blockRecord) }
  }

  const extra = guildServerExtra.compose({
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
  })
  /** @type {CommissionRecord} */
  const record = {
    id: commissionId,
    clientSessionId,
    workspaceId: String(workspace.routingId ?? workspace.id),
    workspace: String(workspace.title ?? ''),
    workspacePath: String(workspace.path ?? ''),
    // The guild-server has no outlet for the granted preset. The request hint is
    // deliberately not stored here: commissionView treats this field as granted.
    sandboxPermission: '',
    commission,
    label,
    title: label,
    status: records.RECORD_STATUS.InProgress,
    delivery: 'remote',
    round: 1,
    acceptance: 'pending',
    implementation: implementation ?? 'server',
    extra,
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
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
      await cache.patch(record.id, { delivery: 'job', jobId })
    } else {
      notes.push('本机没有后台任务服务；远端回报会通过链路/对账写入本地记录，用 guild_collect 读取。')
    }
  } catch (error) {
    // The server already accepted the commission; failing the publish here would
    // leave an untracked remote session. Degrade to collect-only and say so.
    notes.push(`本机无法登记回报任务（${common.errorText(error)}）；远端回报会通过链路/对账写入本地记录，用 guild_collect 读取。`)
    if (settings.reportDelivery === 'job') {
      notes.push('reportDelivery: "job" 在远端委托上降级为 collect-only：节点已经接收，不能把已投递的委托回滚。')
    }
  }

  // The server may have reported before this instance registered its job: the
  // event handler patches the cache but has no receiver to settle yet. Settle
  // the freshly registered job from the cached terminal state, and run one
  // reconciliation to cover an event that raced `cache.add`.
  const current = cache.get(commissionId) ?? record
  if (current.status === records.RECORD_STATUS.Completed || current.status === records.RECORD_STATUS.Declined) {
    if (jobId !== undefined) {
      if (current.status === records.RECORD_STATUS.Completed) {
        commissionJobs.deliver(commissionId, {
          status: 'completed',
          result: reportHelper.reportResultFor(current) ?? String(current.summary ?? ''),
          detail: `已由远端节点 ${peer.id} 回报`,
        }, 1)
      } else {
        commissionJobs.deliver(commissionId, {
          status: 'failed',
          detail: `已被远端节点 ${peer.id} 拒绝：${String(current.summary ?? '')}`,
        }, 1)
      }
    }
  } else {
    void inbox.reconcile(peer)
  }

  // Delivery is the actual mode after the job registration below, not the
  // pre-registration `remote` placeholder.
  const finalJobId = typeof current.jobId === 'string' && current.jobId !== '' ? current.jobId : jobId
  const blockRecord = {
    commissionId,
    clientSessionId,
    workspace: String(current.workspace ?? record.workspace ?? ''),
    path: String(current.workspacePath ?? record.workspacePath ?? ''),
    title: label,
    status: /** @type {CommissionStatus} */ (typeof /** @type {unknown} */ (current.status) === 'string' && /** @type {string} */ (current.status) !== ''
      ? current.status
      : records.RECORD_STATUS.InProgress),
    sandboxPermission: current.sandboxPermission ?? record.sandboxPermission,
    round: Number(current.round) || 1,
    acceptance: current.acceptance === 'accepted' ? 'accepted' : 'pending',
    ...(current.question === undefined ? {} : { question: current.question }),
    delivery: deliveryOf(current),
    extra: recordExtra.extraOf(current),
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
    notes,
    ...(finalJobId === undefined ? {} : { jobId: finalJobId }),
    implementation: current.implementation ?? record.implementation ?? implementation ?? 'server',
  }
  return { pendingBlock: publishRender.publishCommissionBlock(blockRecord), result: clientResult(blockRecord) }
}

export const publish = Object.freeze({ publishServerCommission })
