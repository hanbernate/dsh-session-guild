/**
 * Small retry policy shared by the guild-server file routes.
 *
 * Only transport-level failures are retried: a 5xx envelope, a timeout or an
 * unreachable peer. A 4xx is a decision (no read permission, the blob is gone,
 * the attachment expired) and retrying it cannot change the answer. The policy
 * is deliberately local to this plugin: it is not a general-purpose HTTP
 * retry layer, and it never hides the final error from the caller.
 * @module dsh-session-guild/lib/shared/retry
 */

import { RemoteNodeError } from './protocol.js'

/** Failure classes that a later identical request may fix. */
const RETRYABLE_REMOTE_CODES = Object.freeze(['timeout', 'unreachable', 'server'])

/**
 * Whether one failure is worth retrying.
 * @param {unknown} error - caught failure.
 * @returns {boolean} true for a timeout, unreachable peer or 5xx.
 */
function isRetryableRemoteError(error) {
  return error instanceof RemoteNodeError && RETRYABLE_REMOTE_CODES.includes(error.code)
}

/** Abortable delay; resolves early only by rejecting with the abort reason. */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason)
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Run one operation with bounded exponential backoff.
 *
 * A non-retryable failure (anything but timeout/unreachable/server) is thrown
 * immediately. The last failure is thrown unchanged once attempts are spent, so
 * the caller can still classify it and choose a permanent path.
 * @template T
 * @param {(attempt: number) => Promise<T>} operation - one attempt.
 * @param {{
 *   attempts?: number,
 *   baseDelayMs?: number,
 *   maxDelayMs?: number,
 *   signal?: AbortSignal,
 *   onRetry?: (error: unknown, attempt: number) => void,
 * }} [options]
 * @returns {Promise<T>} the first successful result.
 */
async function withRetry(operation, {
  attempts = 3,
  baseDelayMs = 200,
  maxDelayMs = 2000,
  signal,
  onRetry,
} = {}) {
  let last
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    signal?.throwIfAborted()
    try {
      return await operation(attempt)
    } catch (error) {
      last = error
      if (attempt >= attempts || !isRetryableRemoteError(error)) throw error
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1))
      try {
        onRetry?.(error, attempt)
      } catch {
        // A logging callback must never change the retry decision.
      }
      await sleep(delay, signal)
    }
  }
  throw last
}

/** Public helpers and constants for this module. */
export const retry = Object.freeze({
  RETRYABLE_REMOTE_CODES,
  isRetryableRemoteError,
  withRetry,
})
