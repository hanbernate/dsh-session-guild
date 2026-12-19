/**
 * Built-in remote implementations' own record conventions inside `record.extra`.
 *
 * Generic `extra` access lives in `records.js` (`recordExtra`); this module
 * interprets only the built-in remote shape: `extra.remote` (role, node and
 * topology) and `extra.runtime` (last observed state). It does not build extra
 * objects — each implementation owns its own composition.
 *
 * Core modules (`commissionView`, `records`, `cache` and the Guild tools) do
 * not import this module: they pass `extra` through verbatim. Only the
 * built-in remote implementations and the runtime helpers that serve their
 * links know this shape.
 * @module dsh-session-guild/lib/shared/remote-helper
 */

import { recordExtra } from './records.js'
import { common } from './common.js'

/** @typedef {import('../../types/domain.js').RemoteInfo} RemoteInfo */
/** @typedef {import('../../types/domain.js').RemoteRuntime} RemoteRuntime */

/**
 * The remote transport marker inside `extra`, when present.
 * @param {{ extra?: unknown } | undefined} record - commission record.
 * @returns {RemoteInfo | undefined}
 */
function remoteOf(record) {
  const remote = recordExtra.extraOf(record).remote
  return common.isObject(remote) ? /** @type {RemoteInfo} */ (remote) : undefined
}

/**
 * The last observed remote runtime state inside `extra`, when present.
 * @param {{ extra?: unknown } | undefined} record - commission record.
 * @returns {RemoteRuntime}
 */
function runtimeOf(record) {
  const runtime = recordExtra.extraOf(record).runtime
  return common.isObject(runtime) ? /** @type {RemoteRuntime} */ (runtime) : {}
}

/**
 * Whether the record is a client's view of a remote commission.
 * @param {{ extra?: unknown } | undefined} record - commission record.
 * @returns {boolean}
 */
function isClient(record) {
  return remoteOf(record)?.role === 'client'
}

/**
 * Whether the record is an agent's view of a remote commission.
 * @param {{ extra?: unknown } | undefined} record - commission record.
 * @returns {boolean}
 */
function isAgent(record) {
  return remoteOf(record)?.role === 'agent'
}

/**
 * The configured node id that owns a remote commission.
 * @param {{ extra?: unknown } | undefined} record - commission record.
 * @returns {string | undefined}
 */
function nodeOf(record) {
  return remoteOf(record)?.node
}

export const remoteHelper = Object.freeze({
  remoteOf,
  runtimeOf,
  isClient,
  isAgent,
  nodeOf,
})
