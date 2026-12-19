/**
 * p2p implementation of the `StatusPolicy` interface for applying remote
 * commission status.
 *
 * A direct peer's status response carries the complete report on every poll, so
 * a failed attachment pull needs no remembered descriptors: a retryable
 * transport failure propagates and the next poll/reconcile repeats the report;
 * everything else is permanent and settles with a note through the shared
 * apply-status flow.
 * @module dsh-session-guild/lib/p2p/status
 */

import { retry } from '../shared/retry.js'
import { statusPolicy } from '../shared/status-policy.js'

/** @typedef {import('../shared/status-policy.js').StatusPolicy} StatusPolicy */

/**
 * Remembered attachment descriptors from an earlier failed pull.
 * @type {StatusPolicy['rememberedFiles']}
 */
function rememberedFiles() {
  return []
}

/**
 * Persist descriptors when a report arrives (p2p status always repeats them).
 * @type {StatusPolicy['rememberFiles']}
 */
function rememberFiles() {}

/**
 * Record fields cleared when a terminal state settles.
 * @type {StatusPolicy['clearedPendingFields']}
 */
function clearedPendingFields() {
  return {}
}

/**
 * Extra fields for the file pull request (p2p needs none).
 * @type {StatusPolicy['fileRequest']}
 */
function fileRequest() {
  return {}
}

/**
 * Whether a failed attachment pull may succeed on a later identical request.
 * @param {unknown} error
 * @returns {boolean}
 */
function isRetryableFileError(error) {
  return retry.isRetryableRemoteError(error)
}

/**
 * Handle one retryable attachment failure: leave the commission open and let
 * the original error propagate so the caller keeps it in_progress.
 * @type {StatusPolicy['onRetryableFileError']}
 */
function onRetryableFileError({ error }) {
  return error
}

/** @type {Readonly<StatusPolicy>} */
export const p2pStatus = statusPolicy.define({
  rememberedFiles,
  rememberFiles,
  clearedPendingFields,
  fileRequest,
  isRetryableFileError,
  onRetryableFileError,
})
