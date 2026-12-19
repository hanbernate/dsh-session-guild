/**
 * Runtime contract for one remote implementation's status-application policy.
 *
 * `applyRemoteStatus` is implementation-agnostic; each remote implementation
 * implements this interface to own its peer-specific state and failure policy:
 *
 * - `rememberedFiles({ record, round })`: descriptors remembered from an
 *   earlier report whose pull failed.
 * - `rememberFiles({ cache, record, files, round })`: persist those descriptors.
 * - `clearedPendingFields()`: record fields to clear when a terminal state is
 *   written.
 * - `fileRequest({ node, record, round })`: implementation-specific fields for
 *   one file pull request.
 * - `isRetryableFileError(error)`: whether a failed pull may succeed on retry.
 * - `onRetryableFileError(context)`: side effects + error to propagate for a
 *   retryable pull failure.
 *
 * Implementations must provide every method and no other fields. The matching
 * TypeScript interface lives in `status-policy.d.ts`.
 * @module dsh-session-guild/lib/shared/status-policy
 */

/** The methods every status policy implementation must provide. */
const METHODS = Object.freeze([
  'rememberedFiles',
  'rememberFiles',
  'clearedPendingFields',
  'fileRequest',
  'isRetryableFileError',
  'onRetryableFileError',
])

function invalid(message) {
  throw new Error(`session-guild status policy：${message}`)
}

/**
 * Validate one candidate policy implementation at the runtime boundary.
 * @param {unknown} value - candidate policy.
 */
function assertImplementation(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalid('接口实现必须是对象')
  }
  const implementation = /** @type {Record<string, unknown>} */ (value)
  for (const key of Object.keys(implementation)) {
    if (!METHODS.includes(key)) invalid(`未知字段 "${key}"`)
  }
  for (const name of METHODS) {
    if (typeof implementation[name] !== 'function') invalid(`缺少方法 "${name}"`)
  }
}

/**
 * Define one status policy implementation against the shared interface.
 * @param {import('./status-policy.js').StatusPolicy} implementation - object implementing all METHODS.
 * @returns {Readonly<import('./status-policy.js').StatusPolicy>} frozen policy implementation.
 */
function define(implementation) {
  assertImplementation(implementation)
  return Object.freeze({ ...implementation })
}

/**
 * Whether a value implements the complete status policy interface.
 * @param {unknown} value - candidate policy.
 * @returns {value is import('./status-policy.js').StatusPolicy}
 */
function is(value) {
  try {
    assertImplementation(value)
    return true
  } catch {
    return false
  }
}

/**
 * Require a complete status policy implementation.
 * @param {unknown} value - candidate policy.
 * @returns {import('./status-policy.js').StatusPolicy} the validated policy.
 */
function require(value) {
  assertImplementation(value)
  return /** @type {import('./status-policy.js').StatusPolicy} */ (value)
}

export const statusPolicy = Object.freeze({
  METHODS,
  define,
  is,
  require,
})
