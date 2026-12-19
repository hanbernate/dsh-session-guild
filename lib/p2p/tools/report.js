/**
 * `guild_report` on a direct plugin↔plugin implementation, from the agent side.
 *
 * A agent working on a remote commission (`remote.role === "agent"`)
 * records the report in its own Session; the initiating node reads it through
 * status polling or `guild_collect`. It never tries to deliver to a local
 * client session that does not exist.
 *
 * Report files are written to this node's durable blob store under the
 * commission id, so the initiating peer can fetch them by digest.
 * @module dsh-session-guild/lib/p2p/tools/report
 */

import { files, fileFlow, fileRefs } from '../../shared/files.js'
import { protocol } from '../../shared/protocol.js'
import { records } from '../../shared/records.js'
import { remoteHelper } from '../../shared/remote-helper.js'
import { reportHelper } from '../../shared/report-helper.js'
import { signals } from '../../shared/signals.js'
import { common } from '../../shared/common.js'

/**
 * @typedef {import('../../../types/domain.js').GuildRuntime} P2PReportRuntime
 */

/**
 * The report text owned by the receiving (agent) side. It carries the
 * receiver's own node name and the artifact locations; attachment-delivery
 * facts stay on the publisher and are appended there.
 * @param {{ nodeName: string, commissionId: string, summary: string, artifacts: import('../../../types/domain.js').GuildArtifact[] }} deps
 * @returns {string}
 */
function reportResultText({ nodeName, commissionId, summary, artifacts }) {
  const lines = [
    summary,
    '',
    `—— 来自远端节点「${nodeName}」的委托 ${commissionId}；以下产物路径均为该机器上的路径。`,
  ]
  if (artifacts.length > 0) {
    lines.push('交付产物：')
    for (const artifact of artifacts) lines.push(`- ${artifact.artifactLine}`)
  }
  return lines.join('\n')
}

/**
 * @param {{
 *   runtime: P2PReportRuntime,
 *   record: import('../../../types/domain.js').CommissionRecord,
 *   args: import('../../../types/domain.js').ReportArgs,
 *   exec: import('../../../types/host.js').ToolExec,
 * }} deps
 * @returns {Promise<import('../../../types/domain.js').ReportReceipt>} the tool result value.
 */
async function reportP2PCommission({ runtime, record, args, exec }) {
  const { settings, fileProtocols } = runtime
  const cache = /** @type {{
   *   patch(id: string, changes: Record<string, unknown>): Promise<unknown> | unknown,
   * }} */ (runtime.cache)
  const workingDirectory = /** @type {import('../../../types/host.js').WorkingDirectoryService | undefined} */ (
    runtime.workingDirectory
  )
  const attachments = /** @type {import('../../../types/host.js').AttachmentsService | undefined} */ (runtime.attachments)
  const fs = /** @type {import('../../../types/host.js').FsService | undefined} */ (runtime.fs)
  const blobs = /** @type {object | undefined} */ (runtime.blobs)
  if (!remoteHelper.isAgent(record)) {
    throw new Error('reportP2PCommission 需要 p2p 契约 commissionAgent 的委托记录')
  }
  const remote = /** @type {import('../../../types/domain.js').RemoteInfo | undefined} */ (
    remoteHelper.remoteOf(record)
  )
  const sessionId = String(exec.agent?.session?.id ?? '')
  if (sessionId === '') throw new Error('guild_report 需要由 Agent 承载的会话')
  const summary = String(args?.summary ?? '').trim()
  if (summary.length === 0) throw new Error('summary 不能为空')
  if (record.status === records.RECORD_STATUS.Completed || record.status === records.RECORD_STATUS.Declined) {
    throw new Error(
      '本轮委托已汇报；再次汇报前，commissionClient 必须调用 guild_append 开启下一轮',
    )
  }
  const outcome = args?.outcome === 'declined' ? 'declined' : 'completed'
  const round = Number(record.round) || 1
  const artifacts = outcome === 'declined'
    ? []
    : await reportHelper.inspectArtifacts(
        protocol.normalizeArtifacts(args?.artifacts, settings.receiver?.maxArtifacts ?? 50),
        exec.agent,
        workingDirectory,
      )
  const notes = []
  if (outcome === 'declined' && Array.isArray(args?.artifacts) && args.artifacts.length > 0) {
    notes.push('declined 回报不记录 artifacts')
  }
  if (outcome === 'declined' && Array.isArray(args?.files) && args.files.length > 0) {
    notes.push('declined 回报不传输 files')
  }
  // `files` is explicit here (no auto-forward): the agent names the files
  // it produced, not the files the commission arrived with.
  const fileSources = outcome === 'declined'
    ? []
    : (await files.resolveSources({
        attachments,
        fs,
        session: exec.agent.session,
        files: args?.files ?? [],
        limits: files.fileLimitsOf(settings.receiver),
        label: 'files',
      })).sources
  let fileMetadata
  let fileNote

  if (fileSources.length > 0 && outcome === 'completed') {
    if (blobs === undefined) {
      fileNote = '本机没有 blob 存储，文件未跨机传输'
      notes.push(fileNote)
    } else {
      try {
        const commissionId = String(record.id ?? '')
        if (commissionId === '') throw new Error('该委托记录缺少 commissionId')
        const written = []
        for (const source of fileSources) {
          written.push(await fileFlow.exportFileWithProtocol({
            protocols: fileProtocols,
            protocol: fileRefs.FILE_PROTOCOL.peerBlob,
            source,
            signal: signals.commitSignal(),
            target: { commissionId },
          }))
        }
        fileMetadata = written
      } catch (error) {
        fileNote = `文件回传失败：${common.errorText(error)}`
        notes.push(fileNote)
      }
    }
  }

  const reportResult = outcome === 'completed'
    ? reportResultText({
        nodeName: String(settings.receiver?.nodeName ?? settings.receiver?.nodeId ?? '远端节点'),
        commissionId: String(record.id),
        summary,
        artifacts,
      })
    : undefined
  const reportExtra = reportResult === undefined
    ? undefined
    : reportHelper.withReport(record, { round, result: reportResult })

  await cache.patch(record.id, {
    status: outcome,
    outcome,
    round,
    summary,
    artifacts: artifacts.length === 0 ? undefined : artifacts,
    ...(fileMetadata === undefined ? {} : { files: fileMetadata }),
    reportedAt: Date.now(),
    ...(reportExtra === undefined ? {} : { extra: reportExtra }),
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
    ...(fileMetadata === undefined ? {} : { files: fileMetadata }),
    note: [
      outcome === 'declined'
        ? '拒绝已记录；commissionClient 会通过链路或对账读取'
        : '摘要已记录；commissionClient 会通过链路或对账读取',
      ...notes,
    ].join('；'),
  }
}

export const report = Object.freeze({ reportP2PCommission })
