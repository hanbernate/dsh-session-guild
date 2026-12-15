/**
 * Target lookup for cached records.
 *
 * New records carry `targetKind`; older records keep their historical
 * inference rules. A record never silently falls back to another installed
 * target.
 * @module dsh-session-guild/lib/targets/record
 */

/**
 * Resolve the owning target kind of one record.
 * @param {{
 *   record: object,
 *   role?: 'client' | 'contractor',
 *   peers?: object,
 * }} deps
 * @returns {string}
 */
export function targetKindOfRecord({ record, role = 'client', peers }) {
  if (typeof record?.targetKind === 'string' && record.targetKind !== '') {
    return record.targetKind
  }
  if (role === 'contractor') {
    if (record?.remote?.role !== 'contractor') return 'local'
    return record.remote.guild?.nodeId !== undefined || record.remote.guildId !== undefined
      ? 'server'
      : 'remote'
  }
  if (record?.remote?.role !== 'client') return 'local'
  if (typeof peers?.targetKindOfRecord === 'function') return peers.targetKindOfRecord(record)
  return 'remote'
}

/**
 * Look up a required operation on a registered target, or fail loudly.
 * @param {object} registry - target registry.
 * @param {string} kind - target kind from the record or explicit selection.
 * @param {string} operation - method name on the target.
 */
export function requireTargetOperation(registry, kind, operation) {
  const entry = registry.get(kind)
  if (entry === undefined) {
    throw new Error(`target "${kind}" is not installed or has been unloaded`)
  }
  if (typeof entry[operation] !== 'function') {
    throw new Error(`target "${entry.label}" (${kind}) does not support ${operation}`)
  }
  return entry
}

/** Human label for an unknown/unregistered kind. */
export function targetLabelOf(registry, kind) {
  return registry.get(kind)?.label ?? kind
}

