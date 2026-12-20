/**
 * guild-server implementation-owned `record.extra` composition.
 *
 * The built-in remote record convention reads `extra.remote` and
 * `extra.runtime`; this implementation decides what else it stores there
 * (`group` / `access` here). Undefined fields are dropped so records do not
 * carry keys with no value.
 * @module dsh-session-guild/lib/guild-server/extra
 */

/**
 * Implementation-owned extra fields this module composes. `remote`/`runtime`
 * come from the shared built-in remote convention; `group`/`access` are the
 * effective ACL facts recorded by the guild-server implementation.
 * @typedef {{
 *   remote?: import('../../types/domain.js').RemoteInfo,
 *   group?: string,
 *   access?: string,
 *   routing?: { reason: string, source: 'user_selected' | 'model_inferred' },
 *   runtime?: import('../../types/domain.js').RemoteRuntime,
 * }} GuildServerExtra
 */

/**
 * Build one guild-server record `extra` object.
 * @param {Partial<GuildServerExtra>} [fields]
 * @returns {GuildServerExtra}
 */
function compose(fields = {}) {
  /** @type {GuildServerExtra} */
  const extra = {}
  if (fields.remote !== undefined) extra.remote = fields.remote
  if (fields.group !== undefined) extra.group = fields.group
  if (fields.access !== undefined) extra.access = fields.access
  if (fields.routing !== undefined) extra.routing = fields.routing
  if (fields.runtime !== undefined) extra.runtime = fields.runtime
  return extra
}

export const guildServerExtra = Object.freeze({
  compose,
})
