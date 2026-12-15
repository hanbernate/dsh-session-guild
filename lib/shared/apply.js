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

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeAccess, normalizeGroup } from './access.js'
import { fileLimitsOf, filesSummary, stageSources } from './files.js'
import { reportRecord, recordBlock, reportRpcId } from './records.js'
import { commitSignal } from './signals.js'
import { RemoteNodeError, normalizeArtifacts, normalizeFiles } from './protocol.js'

/** Human byte size for the artifact list. */
function formatBytes(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) return undefined
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = units[0]
  for (let index = 1; index < units.length && value >= 1024; index += 1) {
    value /= 1024
    unit = units[index]
  }
  return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${unit}`
}

/**
 * Describe one artifact for text output.
 * @param {object} artifact - normalized artifact.
 * @returns {string} one bullet line.
 */
export function artifactLine(artifact) {
  const details = []
  if (artifact.description !== undefined) details.push(artifact.description)
  if (artifact.isDirectory === true) details.push('目录')
  if (artifact.exists === false) details.push('不存在')
  else if (artifact.exists === true) details.push('存在')
  const size = formatBytes(artifact.bytes)
  if (size !== undefined) details.push(size)
  return `${artifact.path}${details.length === 0 ? '' : `（${details.join('，')}）`}`
}

/**
 * The text a peer report hands to the client model through `job_output`.
 * @param {object} peer - peer config.
 * @param {string} commissionId - commission id.
 * @param {string} summary - receiver summary.
 * @param {Array<object>} artifacts - normalized artifacts.
 * @returns {string} job result text.
 */
export function remoteReportResult(peer, commissionId, summary, artifacts, files = []) {
  const lines = [summary, '', `—— 来自远端节点「${peer.name}」的委托 ${commissionId}；以下产物路径均为该机器上的路径。`]
  if (artifacts.length > 0) {
    lines.push('交付产物：')
    for (const artifact of artifacts) lines.push(`- ${artifactLine(artifact)}`)
  }
  if (files.length > 0) {
    lines.push(`回传文件：${files.map(file => file.name).join('、')}（已作为附件投递到本会话，见该消息）。`)
  }
  return lines.join('\n')
}

/**
 * Download a remote report's files and attach them to the client session.
 *
 * The files are fetched to a temporary directory, verified by digest, staged
 * through the host's own upload path, and admitted as one message whose
 * deterministic request id makes a retry idempotent. The temporary copies are
 * removed afterwards; the durable copy is in the attachment store.
 * @param {{
 *   peer: object,
 *   record: object,
 *   files: Array<{ digest: string, name: string, bytes: number }>,
 *   host: object,
 *   peers: object,
 *   blobs?: object,
 *   round: number,
 *   summary: string,
 *   limits: { maxFileBytes: number, maxFilesPerSet: number, maxFileSetBytes: number },
 * }} deps
 * @returns {Promise<{ files: Array<{ name: string, bytes: number, sha256: string }>, note?: string }>}
 */
async function deliverRemoteFiles({ peer, record, files, host, peers, blobs, round, summary, limits }) {
  if (files.length > limits.maxFilesPerSet) {
    throw new Error(`远端报告带 ${files.length} 个文件，超过本机单次上限 ${limits.maxFilesPerSet}`)
  }
  let declared = 0
  for (const file of files) {
    if (file.bytes > limits.maxFileBytes) {
      throw new Error(`远端文件 ${file.name} 声明 ${file.bytes} B，超过本机单文件上限 ${limits.maxFileBytes} B`)
    }
    declared += file.bytes
  }
  if (declared > limits.maxFileSetBytes) {
    throw new Error(`远端文件合计 ${declared} B，超过本机单次上限 ${limits.maxFileSetBytes} B`)
  }
  const dir = await mkdtemp(join(tmpdir(), 'session-guild-files-'))
  try {
    const sources = []
    for (const [index, file] of files.entries()) {
      if (peer?.kind === 'server') {
        // A Guild Server relays bytes, never text: the initiating node pulls
        // each descriptor into its blob store before staging the file into the
        // client session. The store is a cache, so an already-present digest is
        // reused and a retry does not fetch the same bytes again.
        if (blobs === undefined) {
          throw new RemoteNodeError(
            '本机没有 blob store，无法接收 Guild Server 回传的附件',
            { code: 'not-configured', peer: peer?.id },
          )
        }
        const namespace = String(peer.id)
        let path = await blobs.getPath(namespace, file.digest)
        if (path === undefined) {
          const stored = await peers.downloadServerBlob(peer, String(record.id), file, {
            store: blobs,
            namespace,
            signal: commitSignal(),
          })
          path = stored.path
        }
        sources.push({ kind: 'path', path, name: file.name, bytes: file.bytes })
        continue
      }
      const safe = String(file.name).replace(/[^\w.-]+/gu, '_').slice(0, 120) || 'file'
      const target = join(dir, `${index}-${safe}`)
      const stored = await peers.downloadBlob(peer, file.digest, target, { maxBytes: limits.maxFileBytes })
      sources.push({ kind: 'path', path: stored.path, name: file.name, bytes: stored.bytes })
    }
    const staged = await stageSources({ host, sessionId: record.clientSessionId, sources, signal: commitSignal() })
    if (staged === undefined) {
      return { files: [], note: '宿主没有 fileUploads，文件未附加到客户端会话' }
    }
    const controller = host.controller?.()
    if (controller === undefined || typeof controller.prompt !== 'function') {
      return { files: [], note: 'sessionController 不可用，文件未附加到客户端会话' }
    }
    await controller.prompt({
      sessionId: record.clientSessionId,
      requestId: `${reportRpcId(record.id, round)}:files`,
      mode: 'queue',
      content: [
        {
          type: 'text',
          text: `[guild report #${record.id} round=${round} 回传 ${files.length} 个文件]\n来自远端节点「${peer.name}」的文件（只读副本）：${filesSummary(files)}。`,
        },
        ...staged.parts,
        recordBlock(reportRecord({
          commissionId: record.id,
          commissionSessionId: record.commissionSessionId,
          to: record.clientSessionId,
          round,
          outcome: 'completed',
          ...(summary === '' ? {} : { summary }),
          files: staged.files,
        })),
      ],
    }, commitSignal())
    return { files: staged.files }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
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
export async function applyRemoteStatus({ cache, commissionJobs, peer, record, status, host, peers, blobs, limits }) {
  if (record?.remote?.role !== 'client') return false
  const currentRound = Number(record.round) || 1
  const round = Number.isSafeInteger(status?.round) && status.round > 0 ? status.round : currentRound
  if (round < currentRound) return false

  const acl = {}
  try {
    const group = normalizeGroup(status?.group)
    if (group !== undefined) acl.group = group
  } catch {
    // A malformed status never breaks the report itself.
  }
  try {
    if (status?.access !== undefined && status.access !== null) acl.access = normalizeAccess(status.access)
  } catch {
    // Same.
  }

  const outcome = status?.status === 'declined' || status?.outcome === 'declined'
    ? 'declined'
    : status?.status === 'completed' || status?.outcome === 'completed'
      ? 'completed'
      : undefined
  if (outcome === undefined) {
    cache.patch(record.id, {
      ...acl,
      remoteRuntime: {
        running: status?.running === true,
        active: status?.active === true,
        archived: status?.archived === true,
        checkedAt: Date.now(),
      },
    })
    return false
  }

  const summary = typeof status.summary === 'string' ? status.summary : ''
  const effectiveLimits = {
    ...fileLimitsOf(limits),
    maxArtifacts: limits?.maxArtifacts ?? 50,
  }
  const artifacts = normalizeArtifacts(status.artifacts, effectiveLimits.maxArtifacts ?? 50)
  // A guild-server report carries file descriptors over the same SSE frame;
  // the bytes come from `GET /commissions/{commissionId}/blobs/{digest}`. A later
  // reconciliation of the same commission (the Commission schema has no files) must not
  // forget descriptors whose download failed, so they are kept on the record
  // until delivery succeeds.
  const reportedFiles = normalizeFiles(status.files, effectiveLimits.maxFilesPerSet + 1)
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
        const delivered = await deliverRemoteFiles({ peer, record, files, host, peers, blobs, round, summary, limits: effectiveLimits })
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
      status: 'completed',
      outcome: 'completed',
      round,
      summary,
      artifacts: artifacts.length > 0 ? artifacts : undefined,
      ...(deliveredFiles.length === 0 ? {} : { files: deliveredFiles }),
      ...(peer?.kind === 'server' ? { pendingFiles: undefined, pendingFilesRound: undefined } : {}),
      reportedAt: Date.now(),
      ...acl,
      ...(fileNotes.length === 0 ? { note: undefined } : { note: fileNotes.join('；') }),
      remoteRuntime: {
        running: status?.running === true,
        active: status?.active === true,
        archived: status?.archived === true,
        checkedAt: Date.now(),
      },
    })
    commissionJobs.deliver(record.id, {
      status: 'completed',
      result: remoteReportResult(peer, String(record.id), summary, artifacts, deliveredFiles),
      detail: `reported by peer ${peer.id}`,
    }, round)
    return true
  }

  const reason = summary.trim() === '' ? '远端没有给出拒绝原因' : summary.trim()
  cache.patch(record.id, {
    status: 'declined',
    outcome: 'declined',
    round,
    summary: reason,
    artifacts: undefined,
    ...(peer?.kind === 'server' ? { pendingFiles: undefined, pendingFilesRound: undefined } : {}),
    note: `远端节点「${peer.name}」拒绝：${reason}`,
    reportedAt: Date.now(),
    ...acl,
  })
  commissionJobs.deliver(record.id, {
    status: 'failed',
    detail: `declined by peer ${peer.id}: ${reason}`,
  }, round)
  return true
}
