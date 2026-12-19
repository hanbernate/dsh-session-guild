/**
 * guild-server implementation of `guild_report`, from the receiving side.
 *
 * A commission pushed by the Guild Server to this node is recorded with
 * `remote.role === "agent"`. The report is the uplink half of the
 * receiver: `POST /commissions/{commissionId}/report` carries the round, status, summary,
 * artifact locations and optional file references. Bytes never ride the JSON:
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
  if (args?.outcome !== undefined && args.outcome !== 'completed' && args.outcome !== 'declined') {
    throw new Error('guild_report 的 outcome 只能是 "completed" 或 "declined"')
  }
  if (record.status === records.RECORD_STATUS.Completed || record.status === records.RECORD_STATUS.Declined) {
    throw new Error(
      '这一轮委托已经回报过；commissionClient 必须先调用 guild_append 开启下一轮，才能再次回报',
    )
  }
  const outcome = args?.outcome === 'declined' ? 'declined' : 'completed'
  const round = Number(record.round) || 1
  /** @type {GuildArtifact[]} */
  const artifacts = outcome === 'declined'
    ? []
    : /** @type {GuildArtifact[]} */ (await reportHelper.inspectArtifacts(
        protocol.normalizeArtifacts(args?.artifacts, settings.receiver?.maxArtifacts ?? 50),
        agent,
        workingDirectory,
      ))
  /** @type {string[]} */
  const notes = []
  if (outcome === 'declined' && Array.isArray(args?.artifacts) && args.artifacts.length > 0) {
    notes.push('declined 回报不记录 artifacts')
  }
  const peer = serverNodeOf(nodes, record)
  // `files` is explicit here (no auto-forward): the agent names the files
  // it produced, not the files the commission arrived with. Bytes are uploaded
  // before the report that references them; a failed upload throws, so the
  // report never claims a file the Guild Server cannot relay.
  /** @type {import('../../../types/domain.js').FileSource[]} */
  const fileSources = outcome === 'declined'
    ? []
    : (await files.resolveSources({
        attachments,
        fs,
        session: agent.session,
        files: args?.files ?? [],
        limits: files.fileLimitsOf(settings.receiver),
        label: 'files',
      })).sources
  if (outcome === 'declined' && Array.isArray(args?.files) && args.files.length > 0) {
    notes.push('declined 回报不传输 files')
  }
  /** @type {FileRef[]} */
  const uploadedFiles = outcome === 'declined'
    ? []
    : await upload.uploadSources({ runtime, peer, sources: fileSources, signal: signals.turnSignal(exec) })

  const body = {
    round,
    status: outcome,
    summary,
    ...(artifacts.length === 0 ? {} : { artifacts }),
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
  }
  // The Guild Server records the round and emits `commission.reported` to the initiator.
  // A failure must not mark the commission completed locally: the initiator would
  // never learn the result.
  await guildServerClient.report(peer, record.id, body, nodes.auth())

  await cache.patch(record.id, {
    status: outcome,
    outcome,
    round,
    summary,
    artifacts: artifacts.length === 0 ? undefined : artifacts,
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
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
    outcome,
    ...(artifacts.length === 0 ? {} : { artifacts }),
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
    note: [
      outcome === 'declined'
        ? '拒绝已上报 Guild Server；commissionClient 会收到 commission.reported'
        : '摘要与产物位置已上报 Guild Server；commissionClient 会收到 commission.reported',
      ...notes,
    ].join('；'),
  }
}

export const report = Object.freeze({ reportServerCommission })
