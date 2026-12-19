/**
 * Small dependency-free helpers shared by feature modules.
 *
 * Nothing here knows about commissions, peers, files or tool results; the
 * module only centralizes generic value, text, JSON, number, byte, digest,
 * sleep and Harness-home helpers that otherwise get copied into each feature.
 * @module dsh-session-guild/lib/shared/common
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

/** `sha256:<64 lowercase hex>`. */
const SHA256_DIGEST = /^sha256:[a-f0-9]{64}$/u

/** Identifier shape shared by node/peer/group ids. */
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u

/**
 * String value with optional trimming and fallback.
 * By default the value is not trimmed; empty strings (or blank strings when
 * `trim` is true) fall back to `defaultValue`.
 * @template [T=undefined]
 * @param {unknown} value - raw value.
 * @param {boolean} [trim] - trim before the empty check.
 * @param {T} [defaultValue] - value returned for non-strings/empty text.
 * @returns {string | T}
 */
function textOf(value, trim = false, defaultValue = undefined) {
  if (typeof value !== 'string') return defaultValue
  const text = trim ? value.trim() : value
  return text === '' ? defaultValue : text
}

/**
 * Parse one JSON text, returning `undefined` when it is not JSON.
 * @param {string} text - JSON text.
 * @returns {unknown} parsed JSON value, or undefined.
 */
function parseJsonText(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * Whether one value is a plain (non-array) object.
 * @param {unknown} value - candidate value.
 * @returns {value is Record<string, unknown>} true for a non-null, non-array object.
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Message text for an unknown thrown value.
 * @param {unknown} error - caught failure.
 * @returns {string} message text.
 */
function errorText(error) {
  const value = /** @type {{ message?: unknown } | undefined} */ (error)
  return String(value?.message ?? error)
}

/**
 * Positive safe integer or a fallback.
 * @template [T=undefined]
 * @param {unknown} value - candidate number.
 * @param {T} fallback - value used when the candidate is not a positive integer.
 * @returns {number | T}
 */
function positiveInteger(value, fallback) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

/**
 * Non-negative safe integer for an optional byte count, or undefined.
 * @param {unknown} value - candidate byte count.
 * @returns {number | undefined}
 */
function byteCountOf(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/**
 * Human byte size for notes and fallback text.
 * @param {unknown} bytes - candidate byte count.
 * @returns {string | undefined}
 */
function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) return undefined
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
 * Whether one value is a well-formed sha256 content digest.
 * @param {unknown} value - candidate value.
 * @returns {value is string} true for `sha256:<64 lowercase hex>`.
 */
function isDigest(value) {
  return typeof value === 'string' && SHA256_DIGEST.test(value)
}

/**
 * Whether one value has the shared identifier shape.
 * @param {unknown} value - candidate value.
 * @returns {value is string} true for a shared node/peer/group identifier.
 */
function isIdentifier(value) {
  return typeof value === 'string' && IDENTIFIER.test(value)
}

/**
 * Abortable delay; resolves early only by rejecting with the abort reason.
 * @param {number} ms - delay in milliseconds.
 * @param {AbortSignal} [signal] - abort signal.
 * @returns {Promise<void>}
 */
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
 * Harness home: `$DSH_HOME` when set, otherwise `~/.dsh`.
 * @returns {string} absolute harness home directory.
 */
function harnessHome() {
  return typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
}

/** Public helpers and constants for this module. */
export const common = Object.freeze({
  SHA256_DIGEST,
  IDENTIFIER,
  textOf,
  parseJsonText,
  isObject,
  errorText,
  positiveInteger,
  byteCountOf,
  formatBytes,
  isDigest,
  isIdentifier,
  sleep,
  harnessHome,
})
