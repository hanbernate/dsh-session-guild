/**
 * Guild Server implementation of the `StatusPolicy` interface for applying
 * remote commission status.
 *
 * The server's reconciliation shape has no `files` field, so file locations
 * from a `commission.reported` frame are remembered until delivery settles.
 * A retryable transport failure keeps the commission in_progress and leaves
 * those descriptors in place for the next reconcile/collect pass; a permanent
 * failure settles the commission with a note through the shared flow and the
 * terminal patch clears the remembered descriptors.
 * @module dsh-session-guild/lib/guild-server/status
 */

import { common } from '../shared/common.js'
import { RemoteNodeError } from '../shared/protocol.js'
import { reportHelper } from '../shared/report-helper.js'
import { retry } from '../shared/retry.js'
import { statusPolicy } from '../shared/status-policy.js'

/** Remembered attachment descriptors from an earlier failed pull. */
function rememberedFiles({ record, round }) {
  return Array.isArray(record.pendingFiles)
    && (record.pendingFilesRound === undefined || record.pendingFilesRound === round)
    ? record.pendingFiles
    : []
}

/** Persist descriptors so a later reconciliation can retry the pull without files. */
function rememberFiles({ cache, record, files, round }) {
  cache.patch(record.id, { pendingFiles: files, pendingFilesRound: round })
}

/** Record fields cleared when a terminal state settles. */
function clearedPendingFields() {
  return { pendingFiles: undefined, pendingFilesRound: undefined }
}

/** The server's blob endpoint is namespaced by the configured node id. */
function fileRequest({ node }) {
  return { namespace: String(node.id) }
}

/** Whether a failed attachment pull may succeed on a later identical request. */
function isRetryableFileError(error) {
  return retry.isRetryableRemoteError(error)
}

/**
 * Handle one retryable attachment failure: surface the reason as a note while
 * keeping the commission in_progress (and its remembered descriptors) so the
 * next link/reconcile pass retries the pull.
 */
function onRetryableFileError({
  error,
  cache,
  record,
  node,
  round,
  baseResult,
  baseExtra,
}) {
  const message = common.errorText(error)
  cache.patch(record.id, {
    note: `远端报告已完成，但附件拉取失败：${message}。委托保持 in_progress；链路恢复或再次 guild_collect 时会重试。`,
    extra: reportHelper.withReport({ extra: baseExtra }, { round, result: baseResult }),
  })
  return error instanceof RemoteNodeError
    ? error
    : new RemoteNodeError(message, { code: 'request', peer: node?.id })
}

export const guildServerStatus = statusPolicy.define({
  rememberedFiles,
  rememberFiles,
  clearedPendingFields,
  fileRequest,
  isRetryableFileError,
  onRetryableFileError,
})
