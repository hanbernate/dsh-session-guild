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
 * Build one guild-server record `extra` object.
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

export const guildServerExtra = Object.freeze({
  compose,
})
