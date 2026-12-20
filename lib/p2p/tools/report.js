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
  const outcome = reportHelper.parseOutcome(args?.outcome)
  const round = Number(record.round) || 1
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
  const reportSeq = reportHelper.nextReportSeq(record)
  const declinedExtras = outcome === 'declined' ? reportHelper.declinedExtras(args) : {}
  const notes = []
  if (outcome !== 'completed' && Array.isArray(args?.artifacts) && args.artifacts.length > 0) {
    notes.push(`${outcome} 回报不记录 artifacts`)
  }
  if (outcome !== 'completed' && Array.isArray(args?.files) && args.files.length > 0) {
    notes.push(`${outcome} 回报不传输 files`)
  }
  const artifacts = outcome !== 'completed'
    ? []
    : await reportHelper.inspectArtifacts(
        protocol.normalizeArtifacts(args?.artifacts, settings.receiver?.maxArtifacts ?? 50),
        exec.agent,
        workingDirectory,
      )
  // `files` is explicit here (no auto-forward): the agent names the files
  // it produced, not the files the commission arrived with.
  const fileSources = outcome !== 'completed'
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

  if (outcome === 'ask' || outcome === 'accepted') {
    const askedAt = Date.now()
    /** @type {Record<string, unknown>} */
    const changes = {
      reportSeq,
      ...(outcome === 'accepted'
        ? { acceptance: 'accepted' }
        : {
            acceptance: record.acceptance === 'accepted' ? 'accepted' : 'pending',
            question: reportHelper.questionFor(summary, askedAt),
          }),
      ...(notes.length === 0 ? {} : { note: notes.join('；') }),
    }
    await cache.patch(record.id, changes)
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
          ? '问题已记录；等待 commissionClient 用 guild_append 回答（不新开轮次）'
          : '已接受本委托；之后可用 ask 追问或 completed 回报',
        ...notes,
      ].join('；'),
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
    reportSeq,
    summary,
    artifacts: outcome === 'completed' && artifacts.length > 0 ? artifacts : undefined,
    ...(outcome === 'completed' && fileMetadata !== undefined ? { files: fileMetadata } : {}),
    question: undefined,
    ...(outcome === 'declined'
      ? {
          ...declinedExtras,
          note: `已拒绝：${summary}`,
        }
      : {
          suggestedWorkspace: undefined,
          workspaceDescriptionUpdatedAt: undefined,
          note: notes.length === 0 ? undefined : notes.join('；'),
        }),
    reportedAt: Date.now(),
    ...(reportExtra === undefined ? {} : { extra: reportExtra }),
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
    ...(outcome === 'completed' && fileMetadata === undefined ? {} : outcome === 'completed' ? { files: fileMetadata } : {}),
    ...(outcome === 'declined' ? declinedExtras : {}),
    note: [
      outcome === 'declined'
        ? '拒绝已记录；commissionClient 会通过链路或对账读取'
        : '摘要已记录；commissionClient 会通过链路或对账读取',
      ...notes,
    ].join('；'),
  }
}

export const report = Object.freeze({ reportP2PCommission })
