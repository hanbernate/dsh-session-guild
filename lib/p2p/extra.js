/**
 * p2p implementation-owned `record.extra` composition.
 *
 * The built-in remote record convention reads `extra.remote` and
 * `extra.runtime`; each implementation decides what else it stores there
 * (`group` / `access` here). Undefined fields are dropped so records do not
 * carry keys with no value.
 * @module dsh-session-guild/lib/p2p/extra
 */

/**
 * @typedef {{
 *   remote?: import('../../types/domain.js').RemoteInfo,
 *   group?: string,
 *   access?: string,
 *   routing?: { reason: string, source: 'user_selected' | 'model_inferred' },
 *   runtime?: import('../../types/domain.js').RemoteRuntime,
 * }} P2PExtraFields
 * @typedef {P2PExtraFields & { [key: string]: unknown }} P2PExtra
 */

/**
 * Build one p2p record `extra` object.
 * @param {P2PExtraFields} [fields]
 * @returns {P2PExtra}
 */
function compose(fields = {}) {
  /** @type {P2PExtra} */
  const extra = {}
  if (fields.remote !== undefined) extra.remote = fields.remote
  if (fields.group !== undefined) extra.group = fields.group
  if (fields.access !== undefined) extra.access = fields.access
  if (fields.routing !== undefined) extra.routing = fields.routing
  if (fields.runtime !== undefined) extra.runtime = fields.runtime
  return extra
}

export const p2pExtra = Object.freeze({
  compose,
})
