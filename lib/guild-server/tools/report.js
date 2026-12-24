/**
 * guild-server implementation of `guild_report`, from the receiving side.
 *
 * A commission pushed by the Guild Server to this node is recorded with
 * `remote.role === "agent"`. The report is the uplink half of the
 * receiver: `POST /commissions/{commissionId}/report` carries `{round, reportSeq,
 * status, summary}` plus artifact locations/file references for `completed`
 * and `suggestedWorkspace`/`workspaceDescriptionUpdatedAt` for `declined`.
 * `status` is `ask | accepted | declined | completed`; `ask`/`accepted` are
 * in-round events that must not settle the round. Bytes never ride the JSON:
 * the `guild-server` protocol uploads each file to `POST /blobs` first and the
 * report carries a single location whose extra is `{ digest }`; the initiating
 * node pulls it back with `GET /commissions/{commissionId}/blobs/{digest}`.
 * There is no session id on the wire.
 * @module dsh-session-guild/lib/guild-server/tools/report
 */

import { protocol } from '../../shared/protocol.js'
import { files } from '../../shared/files.js'
import { remoteHelper } from '../../shared/remote-helper.js'
import { reportHelper } from '../../shared/report-helper.js'
import { records } from '../../shared/records.js'
import { signals } from '../../shared/signals.js'
import { guildServerClient } from '../client.js'
import { upload } from '../upload.js'

/**
 * @typedef {import('../../../types/domain.js').CommissionRecord} CommissionRecord
 * @typedef {import('../../../types/domain.js').GuildRuntime} GuildRuntime
 * @typedef {import('../../../types/domain.js').NormalizedTarget} GuildServerTarget
 * @typedef {import('../../../types/domain.js').ReportArgs} ReportArgs
 * @typedef {import('../../../types/domain.js').ReportReceipt} ReportReceipt
 * @typedef {import('../../../types/domain.js').GuildArtifact} GuildArtifact
 * @typedef {import('../../../types/domain.js').FileRef} FileRef
 * @typedef {import('../../../types/domain.js').FileProtocolRegistry} FileProtocolRegistry
 * @typedef {import('../../../types/host.js').ToolExec} ToolExec
 * @typedef {{
 *   node?: string,
 *   nodeName?: string,
 *   server?: string,
 *   guild?: { nodeId?: string },
 *   client?: { nodeName?: string },
 * }} ReportRemoteInfo
 * @typedef {{
 *   byId(id: string): GuildServerTarget | undefined,
 *   auth(): { nodeId?: string, privateKey?: object, fingerprint?: string },
 * }} ReportNodes
 * @typedef {GuildRuntime & {
 *   cache: {
 *     patch(id: string, changes: Record<string, unknown>): unknown,
 *   },
 *   workingDirectory?: object,
 *   attachments?: object,
 *   fs?: object,
 *   fileProtocols: FileProtocolRegistry,
 *   nodes: ReportNodes,
 * }} LocalRuntime
 */

/**
 * Find the configured guild-server implementation that forwarded this commission.
 * @param {ReportNodes} nodes - implementation registry.
 * @param {CommissionRecord} record - agent commission record.
 * @returns {GuildServerTarget} the guild-server peer config.
 */
function serverNodeOf(nodes, record) {
  // `server` is the configured target id; `guild.nodeId` is the Guild Server's wire
  // identity. Prefer the configured id so ids that differ still resolve.
  const remote = /** @type {ReportRemoteInfo | undefined} */ (/** @type {unknown} */ (remoteHelper.remoteOf(record)))
  const guildId = String(remote?.guild?.nodeId ?? '')
  const configured = String(remote?.server ?? '')
  const candidates = configured === '' ? [guildId] : [configured, ...(guildId === '' ? [] : [guildId])]
  const peer = candidates.map(id => (id === '' ? undefined : nodes.byId(id))).find(Boolean)
  if (peer === undefined) {
    throw new Error(`Guild Server "${configured || guildId || '?'}" 已不在本机的 guildServer[] 配置中；请先把它加回来再回报`)
  }
  return peer
}

/**
 * @param {{
 *   runtime: GuildRuntime,
 *   record: CommissionRecord,
 *   args: ReportArgs,
 *   exec: ToolExec,
 * }} deps
 * @returns {Promise<ReportReceipt>} the tool result value.
 */
async function reportServerCommission({ runtime, record, args, exec }) {
  const { settings, cache, workingDirectory, attachments, fs, nodes } = /** @type {LocalRuntime} */ (runtime)
  const agent = exec.agent
  const sessionId = agent?.session?.id
  if (sessionId === undefined) throw new Error('guild_report 需要由 Agent 支撑的会话')
  if (!remoteHelper.isAgent(record)) {
    throw new Error('这条委托不是由 Guild Server 转发到本节点的')
  }
  const remote = /** @type {ReportRemoteInfo | undefined} */ (/** @type {unknown} */ (remoteHelper.remoteOf(record)))
  const summary = String(args?.summary ?? '').trim()
  if (summary.length === 0) throw new Error('summary 不能为空')
  const outcome = reportHelper.parseOutcome(args?.outcome)
  if (record.status === records.RECORD_STATUS.Completed || record.status === records.RECORD_STATUS.Declined) {
    throw new Error(
      '这一轮委托已经回报过；commissionClient 必须先调用 guild_append 开启下一轮，才能再次回报',
    )
  }
  const acceptance = record.acceptance === 'accepted' ? 'accepted' : 'pending'
  if (outcome === 'accepted' && record.acceptance === 'accepted') {
    throw new Error('本轮委托已经 accepted 过；accepted 每轮最多一次')
  }
  if (outcome === 'completed' && acceptance !== 'accepted') {
    throw new Error(
      '远端委托评估后必须先用 guild_report 的 accepted 确认接收（需要决定的事项先用 ask），之后才能 completed；不能直接 completed',
    )
  }
  if (outcome === 'ask' && record.question !== undefined && record.question !== null) {
    throw new Error('本轮已有一个待回答问题；请等待 commissionClient 用 guild_append 回答后再问下一个')
  }
  const round = Number(record.round) || 1
  const reportSeq = reportHelper.nextReportSeq(record)
  const declinedExtras = outcome === 'declined' ? reportHelper.declinedExtras(args) : {}
  /** @type {Array<{ path: string, description?: string }>} */
  const requestedArtifacts = outcome !== 'completed'
    ? []
    : reportHelper.resolveArtifactRequests(
        protocol.normalizeArtifactRequests(args?.artifacts, settings.receiver?.maxArtifacts ?? 50),
        agent,
        workingDirectory,
      )
  /** @type {string[]} */
  const notes = []
  if (outcome !== 'completed' && Array.isArray(args?.artifacts) && args.artifacts.length > 0) {
    notes.push(`${outcome} 回报不记录 artifacts`)
  }
  if (outcome !== 'completed' && Array.isArray(args?.files) && args.files.length > 0) {
    notes.push(`${outcome} 回报不传输 files`)
  }
  const peer = serverNodeOf(nodes, record)
  // `files` is explicit here (no auto-forward): the agent names the files
  // it produced, not the files the commission arrived with. Bytes are uploaded
  // before the report that references them; a failed upload throws, so the
  // report never claims a file the Guild Server cannot relay.
  /** @type {import('../../../types/domain.js').FileSource[]} */
  const fileSources = outcome !== 'completed'
    ? []
    : (await files.resolveSources({
        attachments,
        fs,
        session: agent.session,
        files: [
          ...(Array.isArray(args?.files) ? args.files : []),
          ...requestedArtifacts.map(artifact => artifact.path),
        ],
        limits: files.fileLimitsOf(settings.receiver),
        label: 'files',
      })).sources
  /** @type {FileRef[]} */
  const uploadedFiles = outcome !== 'completed'
    ? []
    : await upload.uploadSources({ runtime, peer, sources: fileSources, signal: signals.turnSignal(exec) })
  /** @type {GuildArtifact[]} */
  const artifacts = outcome !== 'completed'
    ? []
    : reportHelper.linkArtifacts(requestedArtifacts, fileSources)
  if (requestedArtifacts.length > 0 && artifacts.length !== requestedArtifacts.length) {
    notes.push('部分产物没有文件引用，未记录为 artifacts')
  }

  const body = {
    round,
    reportSeq,
    status: outcome,
    summary,
    ...(outcome === 'completed' && artifacts.length === 0 ? {} : outcome === 'completed' ? { artifacts } : {}),
    ...(outcome === 'completed' && uploadedFiles.length === 0 ? {} : outcome === 'completed' ? { files: uploadedFiles } : {}),
    ...(outcome === 'declined' ? declinedExtras : {}),
  }
  // The Guild Server records the round and emits `commission.reported` to the
  // initiator. `ask`/`accepted` must not settle the round; a failure must not
  // mark a terminal outcome locally, because the initiator would never learn it.
  await guildServerClient.report(peer, record.id, body, nodes.auth())

  if (outcome === 'ask' || outcome === 'accepted') {
    await cache.patch(record.id, {
      reportSeq,
      ...(outcome === 'accepted'
        ? { acceptance: 'accepted' }
        : {
            acceptance: record.acceptance === 'accepted' ? 'accepted' : 'pending',
            question: reportHelper.questionFor(summary, Date.now()),
          }),
      ...(notes.length === 0 ? {} : { note: notes.join('；') }),
    })
    return {
      delivered: true,
      delivery: 'remote',
      settled: false,
      to: remote?.client?.nodeName ?? remote?.nodeName ?? remote?.node ?? 'commissionClient',
      commissionId: String(record.id),
      round,
      reportSeq,
      outcome,
      note: [
        outcome === 'ask'
          ? '问题已上报 Guild Server；等待 commissionClient 用 guild_append 回答（不新开轮次）'
          : '已接受本委托；之后可用 ask 追问或 completed 回报',
        ...notes,
      ].join('；'),
    }
  }

  await cache.patch(record.id, {
    status: outcome,
    outcome,
    round,
    reportSeq,
    summary,
    artifacts: outcome === 'completed' && artifacts.length > 0 ? artifacts : undefined,
    ...(outcome === 'completed' && uploadedFiles.length === 0 ? {} : outcome === 'completed' ? { files: uploadedFiles } : {}),
    question: undefined,
    ...(outcome === 'declined'
      ? declinedExtras
      : {
          suggestedWorkspace: undefined,
          workspaceDescriptionUpdatedAt: undefined,
        }),
    reportedAt: Date.now(),
    ...(outcome === 'declined'
      ? { note: `已拒绝：${summary}` }
      : notes.length === 0 ? { note: undefined } : { note: notes.join('；') }),
  })
  return {
    delivered: true,
    delivery: 'remote',
    settled: false,
    to: remote?.client?.nodeName ?? remote?.nodeName ?? remote?.node ?? 'commissionClient',
    commissionId: String(record.id),
    round,
    reportSeq,
    outcome,
    ...(outcome === 'completed' && artifacts.length === 0 ? {} : outcome === 'completed' ? { artifacts } : {}),
    ...(outcome === 'completed' && uploadedFiles.length === 0 ? {} : outcome === 'completed' ? { files: uploadedFiles } : {}),
    ...(outcome === 'declined' ? declinedExtras : {}),
    note: [
      outcome === 'declined'
        ? '拒绝已上报 Guild Server；commissionClient 会收到 commission.reported'
        : '摘要、产物与文件引用已上报 Guild Server；commissionClient 会收到 commission.reported',
      ...notes,
    ].join('；'),
  }
}

export const report = Object.freeze({ reportServerCommission })
