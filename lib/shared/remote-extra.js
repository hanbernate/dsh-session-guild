/**
 * Built-in remote implementations' own data inside `record.extra`.
 *
 * Core modules (`commissionView`, `records`, `cache` and the Guild tools) do
 * not import this module: they pass `extra` through verbatim. Only the
 * built-in remote implementations and the runtime helpers that serve their
 * links know this shape.
 * @module dsh-session-guild/lib/shared/remote-extra
 */

/** Plain object check. */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The record's implementation-owned data, or an empty object. */
function extraOf(record) {
  return isObject(record?.extra) ? record.extra : {}
}

/** The remote transport marker inside `extra`, when present. */
function remoteOf(record) {
  return isObject(record?.extra?.remote) ? record.extra.remote : undefined
}

/** The last observed remote runtime state inside `extra`, when present. */
function runtimeOf(record) {
  return isObject(record?.extra?.runtime) ? record.extra.runtime : {}
}

/** Whether the record is a client's view of a remote commission. */
function isClient(record) {
  return remoteOf(record)?.role === 'client'
}

/** Whether the record is an agent's view of a remote commission. */
function isAgent(record) {
  return remoteOf(record)?.role === 'agent'
}

/** The configured node id that owns a remote commission. */
function nodeOf(record) {
  return remoteOf(record)?.node
}

/**
 * Build one remote implementation's `extra` object.
 * @param {{ remote?: object, group?: string, access?: string, runtime?: object }} [fields]
 * @returns {object}
 */
function compose(fields = {}) {
  const extra = {}
  if (fields.remote !== undefined) extra.remote = fields.remote
  if (fields.group !== undefined) extra.group = fields.group
  if (fields.access !== undefined) extra.access = fields.access
  if (fields.runtime !== undefined) extra.runtime = fields.runtime
  return extra
}

/**
 * Merge changes into one record's `extra` without dropping other implementation
 * data.
 * @param {object} record - record carrying the current `extra`.
 * @param {object} changes - top-level fields to replace.
 * @returns {object}
 */
function merge(record, changes) {
  return { ...extraOf(record), ...changes }
}

export const remoteExtra = Object.freeze({
  extraOf,
  remoteOf,
  runtimeOf,
  isClient,
  isAgent,
  nodeOf,
  compose,
  merge,
})
