/**
 * Implementation lookup for cached records.
 *
 * Every record carries the `implementation` that owns it. There is no
 * inference from older fields: a record without `implementation` is invalid
 * for dispatch and is never silently routed to another implementation.
 * @module dsh-session-guild/lib/contracts/record
 */

/**
 * Resolve the owning implementation of one record.
 * @param {{ record: object }} deps
 * @returns {string | undefined} the recorded implementation kind.
 */
export function implementationOfRecord({ record }) {
  return typeof record?.implementation === 'string' && record.implementation !== ''
    ? record.implementation
    : undefined
}

/**
 * Look up a required operation on a registered implementation, or fail loudly.
 * @param {object} registry - implementation registry.
 * @param {string} kind - implementation kind from the record or explicit selection.
 * @param {string} operation - method name on the implementation.
 */
export function requireImplementationOperation(registry, kind, operation) {
  const entry = registry.get(kind)
  if (entry === undefined) {
    throw new Error(`implementation "${kind}" is not installed or has been unloaded`)
  }
  if (typeof entry[operation] !== 'function') {
    throw new Error(`implementation "${entry.label}" (${kind}) does not support ${operation}`)
  }
  return entry
}

/** Human label for an unknown/unregistered kind. */
export function implementationLabelOf(registry, kind) {
  return registry.get(kind)?.label ?? kind
}
