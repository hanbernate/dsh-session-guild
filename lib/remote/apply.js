/**
 * Apply one peer status/event to the initiator's cache and report job.
 *
 * Both the event stream and the on-demand `guild_collect` reconciliation use
 * this function, so a report that arrived while the link was down behaves
 * exactly like one that arrived on the stream. A completed report settles the
 * client's `guild-quest` job; a declined quest settles it as failed with the
 * receiver's reason. A transient in-progress observation never changes the
 * quest state — offline is not failure.
 * @module dsh-session-guild/lib/remote/apply
 */

import { normalizeArtifacts } from './protocol.js'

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
 * @param {string} questId - quest id.
 * @param {string} summary - receiver summary.
 * @param {Array<object>} artifacts - normalized artifacts.
 * @returns {string} job result text.
 */
export function remoteReportResult(peer, questId, summary, artifacts) {
  const lines = [summary, '', `—— 来自远端节点「${peer.name}」的委托 ${questId}；以下产物路径均为该机器上的路径，文件没有跨机传输。`]
  if (artifacts.length > 0) {
    lines.push('交付产物：')
    for (const artifact of artifacts) lines.push(`- ${artifactLine(artifact)}`)
  }
  return lines.join('\n')
}

/**
 * Apply one status/event payload.
 * @param {{
 *   cache: object,
 *   questJobs: object,
 *   peer: object,
 *   record: object,
 *   status: object,
 * }} deps
 * @returns {boolean} whether a terminal state was applied.
 */
export function applyRemoteStatus({ cache, questJobs, peer, record, status }) {
  if (record?.remote?.role !== 'client') return false
  const currentRound = Number(record.round) || 1
  const round = Number.isSafeInteger(status?.round) && status.round > 0 ? status.round : currentRound
  if (round < currentRound) return false

  const outcome = status?.status === 'declined' || status?.outcome === 'declined'
    ? 'declined'
    : status?.status === 'completed' || status?.outcome === 'completed'
      ? 'completed'
      : undefined
  if (outcome === undefined) {
    cache.patch(record.id, {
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
  const artifacts = normalizeArtifacts(status.artifacts, 50)
  if (outcome === 'completed') {
    cache.patch(record.id, {
      status: 'completed',
      outcome: 'completed',
      round,
      summary,
      artifacts: artifacts.length > 0 ? artifacts : undefined,
      reportedAt: Date.now(),
      note: undefined,
      remoteRuntime: {
        running: status?.running === true,
        active: status?.active === true,
        archived: status?.archived === true,
        checkedAt: Date.now(),
      },
    })
    questJobs.deliver(record.id, {
      status: 'completed',
      result: remoteReportResult(peer, String(record.id), summary, artifacts),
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
    note: `远端节点「${peer.name}」拒绝：${reason}`,
    reportedAt: Date.now(),
  })
  questJobs.deliver(record.id, {
    status: 'failed',
    detail: `declined by peer ${peer.id}: ${reason}`,
  }, round)
  return true
}
