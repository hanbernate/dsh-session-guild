/**
 * Apply one peer status/event to the publisher's cache and report job.
 *
 * Both the event stream and the on-demand `guild_collect` reconciliation use
 * this function, so a report that arrived while the link was down behaves
 * exactly like one that arrived on the stream. A completed report settles the
 * client's `guild-commission` job; a declined commission settles it as failed with the
 * receiver's reason. A transient in-progress observation never changes the
 * commission state — offline is not failure.
 * @module dsh-session-guild/lib/shared/apply
 */

import { access } from './access.js'
import { files as sharedFiles, fileFlow } from './files.js'
import { records } from './records.js'
import { remoteExtra } from './remote-extra.js'
import { signals } from './signals.js'
import { protocol, RemoteNodeError } from './protocol.js'

/**
 * The text a peer report hands to the client model through `job_output`.
 * @param {object} peer - peer config.
 * @param {string} commissionId - commission id.
 * @param {string} summary - receiver summary.
 * @param {Array<object>} artifacts - normalized artifacts.
 * @returns {string} job result text.
 */
function remoteReportResult(peer, commissionId, summary, artifacts, files = []) {
  const lines = [summary, '', `—— 来自远端节点「${peer.name}」的委托 ${commissionId}；以下产物路径均为该机器上的路径。`]
  if (artifacts.length > 0) {
    lines.push('交付产物：')
    for (const artifact of artifacts) lines.push(`- ${artifact.artifactLine}`)
  }
  if (files.length > 0) {
    lines.push(`回传文件：${files.map(file => file.name).join('、')}（已作为附件投递到本会话，见该消息）。`)
  }
  return lines.join('\n')
}

/**
 * Pull a remote report's files through their protocol locations and attach
 * them to the client session.
 *
 * Each file reference carries one location; the protocol registry resolves it
 * (direct peer blob, Guild Server blob, or a registered custom protocol) and
 * the staging helper verifies the receiver's limits. The message uses a
 * deterministic request id so a retry is idempotent.
 * @param {{
 *   peer: object,
 *   record: object,
 *   files: Array<object>,
 *   controller?: object,
 *   fileUploads?: object,
 *   attachments?: object,
 *   fs?: object,
 *   protocols: object,
 *   round: number,
 *   summary: string,
 *   limits: { maxFileBytes: number, maxFilesPerSet: number, maxFileSetBytes: number },
 * }} deps
 * @returns {Promise<{ files: Array<object>, note?: string }>}
 */
async function deliverRemoteFiles({
  peer,
  record,
  files,
  controller,
  fileUploads,
  attachments,
  fs,
  protocols,
  round,
  summary,
  limits,
}) {
  const staged = await fileFlow.stageFileRefs({
    protocols,
    fileUploads,
    attachments,
    fs,
    sessionId: record.clientSessionId,
    files,
    request: {
      peerId: peer.id,
      commissionId: String(record.id),
      ...(peer?.kind === 'server' ? { namespace: String(peer.id) } : {}),
      sameNode: false,
      limits,
    },
    signal: signals.commitSignal(),
    limits,
  })
  if (staged === undefined) {
    return { files: [], note: '宿主没有 fileUploads，文件未附加到客户端会话' }
  }
  if (controller === undefined || typeof controller.prompt !== 'function') {
    return { files: [], note: 'sessionController 不可用，文件未附加到客户端会话' }
  }
  await controller.prompt({
    sessionId: record.clientSessionId,
    requestId: `${records.reportRpcId(record.id, round)}:files`,
    mode: 'queue',
    content: [
      {
        type: 'text',
        text: `[guild report #${record.id} round=${round} 回传 ${files.length} 个文件]\n来自远端节点「${peer.name}」的文件（只读副本）：${sharedFiles.filesSummary(staged.files)}。`,
      },
      ...staged.parts,
      records.recordBlock(records.recordOf({
        kind: records.RECORD_KIND.Report,
        commissionId: record.id,
        commissionSessionId: record.commissionSessionId,
        to: record.clientSessionId,
        round,
        outcome: 'completed',
        ...(summary === '' ? {} : { summary }),
        files: staged.files,
        ...(record.implementation === undefined ? {} : { implementation: record.implementation }),
        ...(record.extra === undefined ? {} : { extra: record.extra }),
      })),
    ],
  }, signals.commitSignal())
  return { files: staged.files }
}

/**
 * Apply one status/event payload.
 * @param {{
 *   cache: object,
 *   commissionJobs: object,
 *   peer: object,
 *   record: object,
 *   status: object,
 * }} deps
 * @returns {boolean} whether a terminal state was applied.
 */
async function applyRemoteStatus({
  cache,
  commissionJobs,
  peer,
  record,
  status,
  controller,
  fileUploads,
  attachments,
  fs,
  protocols,
  limits,
}) {
  if (!remoteExtra.isClient(record)) return false
  const currentRound = Number(record.round) || 1
  const round = Number.isSafeInteger(status?.round) && status.round > 0 ? status.round : currentRound
  if (round < currentRound) return false

  const acl = {}
  try {
    const group = access.normalizeGroup(status?.group)
    if (group !== undefined) acl.group = group
  } catch {
    // A malformed status never breaks the report itself.
  }
  try {
    if (status?.access !== undefined && status.access !== null) acl.access = access.normalizeAccess(status.access)
  } catch {
    // Same.
  }

  const outcome = status?.status === records.RECORD_STATUS.Declined || status?.outcome === 'declined'
    ? 'declined'
    : status?.status === records.RECORD_STATUS.Completed || status?.outcome === 'completed'
      ? 'completed'
      : undefined
  if (outcome === undefined) {
    cache.patch(record.id, {
      extra: remoteExtra.merge(cache.get(record.id) ?? record, {
        ...acl,
        runtime: {
          running: status?.running === true,
          active: status?.active === true,
          archived: status?.archived === true,
          checkedAt: Date.now(),
        },
      }),
    })
    return false
  }

  const summary = typeof status.summary === 'string' ? status.summary : ''
  const effectiveLimits = {
    ...sharedFiles.fileLimitsOf(limits),
    maxArtifacts: limits?.maxArtifacts ?? 50,
  }
  const artifacts = protocol.normalizeArtifacts(status.artifacts, effectiveLimits.maxArtifacts ?? 50)
  // A guild-server report carries file locations over the same SSE frame; a
  // later reconciliation of the same commission (the Commission schema has no
  // files) must not forget locations whose pull failed, so they are kept on the
  // record until delivery succeeds.
  const reportedFiles = protocol.normalizeFiles(status.files, effectiveLimits.maxFilesPerSet + 1)
  const rememberedFiles = peer?.kind === 'server'
    && Array.isArray(record.pendingFiles)
    && (record.pendingFilesRound === undefined || record.pendingFilesRound === round)
    ? record.pendingFiles
    : []
  const files = reportedFiles.length === 0 && rememberedFiles.length > 0
    ? rememberedFiles
    : reportedFiles
  if (peer?.kind === 'server' && reportedFiles.length > 0) {
    cache.patch(record.id, { pendingFiles: reportedFiles, pendingFilesRound: round })
  }
  if (outcome === 'completed') {
    let deliveredFiles = []
    const fileNotes = []
    if (files.length > 0) {
      try {
        const delivered = await deliverRemoteFiles({
          peer,
          record,
          files,
          controller,
          fileUploads,
          attachments,
          fs,
          protocols,
          round,
          summary,
          limits: effectiveLimits,
        })
        deliveredFiles = delivered.files
        if (delivered.note !== undefined) fileNotes.push(delivered.note)
        if (peer?.kind === 'server') {
          cache.patch(record.id, { pendingFiles: undefined, pendingFilesRound: undefined })
        }
      } catch (error) {
        if (peer?.kind === 'server') {
          // Never settle a guild-server commission whose attachments did not land:
          // the summary alone would claim a delivery the client cannot use.
          // The note makes the reason visible and the next link/reconcile pass
          // retries the pull.
          const message = String(error?.message ?? error)
          cache.patch(record.id, {
            note: `远端报告已完成，但附件拉取失败：${message}。委托保持 in_progress；链路恢复或再次 guild_collect 时会重试。`,
          })
          throw error instanceof RemoteNodeError
            ? error
            : new RemoteNodeError(message, { code: 'request', peer: peer?.id })
        }
        // A network failure can be fixed by retrying, so it propagates and the
        // commission stays in_progress until the next link/reconcile pass. Everything
        // else (blob expired, digest mismatch, a subagent client that cannot
        // accept attachments) is permanent; the report settles with a note
        // instead of leaving the commission open forever.
        if (error instanceof RemoteNodeError
          && (error.code === 'timeout' || error.code === 'unreachable' || error.code === 'server')) {
          throw error
        }
        fileNotes.push(`文件未取回：${String(error?.message ?? error)}`)
      }
    }
    cache.patch(record.id, {
      status: records.RECORD_STATUS.Completed,
      outcome: 'completed',
      round,
      summary,
      artifacts: artifacts.length > 0 ? artifacts : undefined,
      ...(deliveredFiles.length === 0 ? {} : { files: deliveredFiles }),
      ...(peer?.kind === 'server' ? { pendingFiles: undefined, pendingFilesRound: undefined } : {}),
      reportedAt: Date.now(),
      ...(fileNotes.length === 0 ? { note: undefined } : { note: fileNotes.join('；') }),
      extra: remoteExtra.merge(cache.get(record.id) ?? record, {
        ...acl,
        runtime: {
          running: status?.running === true,
          active: status?.active === true,
          archived: status?.archived === true,
          checkedAt: Date.now(),
        },
      }),
    })
    commissionJobs.deliver(record.id, {
      status: 'completed',
      result: remoteReportResult(peer, String(record.id), summary, artifacts, deliveredFiles),
      detail: `由节点 ${peer.id} 回报`,
    }, round)
    return true
  }

  const reason = summary.trim() === '' ? '远端没有给出拒绝原因' : summary.trim()
  cache.patch(record.id, {
    status: records.RECORD_STATUS.Declined,
    outcome: 'declined',
    round,
    summary: reason,
    artifacts: undefined,
    ...(peer?.kind === 'server' ? { pendingFiles: undefined, pendingFilesRound: undefined } : {}),
    note: `远端节点「${peer.name}」拒绝：${reason}`,
    reportedAt: Date.now(),
    extra: remoteExtra.merge(cache.get(record.id) ?? record, acl),
  })
  commissionJobs.deliver(record.id, {
    status: 'failed',
    detail: `由节点 ${peer.id} 拒绝：${reason}`,
  }, round)
  return true
}

/** Public helpers and constants for this module. */
export const apply = Object.freeze({
  remoteReportResult,
  applyRemoteStatus,
})
