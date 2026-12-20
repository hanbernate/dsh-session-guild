/**
 * Guild Server SSE event dispatch.
 *
 * The server link carries both directions of a commission: downlink events
 * (`commission.assigned` / `commission.appended` / `commission.resumed`) for a
 * receiving node, and `commission.reported` for the initiating node. Events are
 * serialized so a burst cannot interleave two
 * deliveries to the same session.
 * @module dsh-session-guild/lib/guild-server/events
 */

/**
 * @typedef {import('../../types/guild-server.js').GuildServerEventPayload} GuildServerEventPayload
 * @typedef {import('../../types/guild-server.js').GuildServerDownlinkPayload} GuildServerDownlinkPayload
 * @typedef {import('../../types/guild-server.js').GuildServerReportedPayload} GuildServerReportedPayload
 */

/**
 * @param {{
 *   control?: {
 *     acceptServerEvent(peer: object, payload: GuildServerDownlinkPayload): Promise<boolean>,
 *   },
 *   applyReported: (peer: object, payload: GuildServerReportedPayload) => Promise<boolean>,
 *   logger?: import('../../types/host.js').Logger,
 * }} deps
 */
function createEventSink({ control, applyReported, logger }) {
  /** @type {Promise<unknown>} */
  let applyChain = Promise.resolve()

  /**
   * @param {object} peer - Guild Server node config.
   * @param {GuildServerEventPayload} payload - SSE payload with its `type`.
   * @returns {Promise<boolean>} whether the event was consumed.
   */
  function applyEvent(peer, payload) {
    const run = async () => {
      if (payload === null || typeof payload !== 'object') return false
      const type = typeof payload.type === 'string' ? payload.type : ''
      if (type === 'commission.assigned' || type === 'commission.appended'
        || type === 'commission.resumed') {
        if (control === undefined) return false
        return await control.acceptServerEvent(peer, /** @type {GuildServerDownlinkPayload} */ (payload))
      }
      if (type !== 'commission.reported') return false
      return await applyReported(peer, /** @type {GuildServerReportedPayload} */ (payload))
    }
    applyChain = applyChain.then(run).catch(error => {
      logger?.warn?.(`session-guild: 无法应用来自节点 "${peer.id}" 的回报：${String(error?.stack ?? error)}`)
      return false
    })
    return /** @type {Promise<boolean>} */ (applyChain)
  }

  return { applyEvent }
}

export const events = Object.freeze({ createEventSink })
