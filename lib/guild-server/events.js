/**
 * Guild Server SSE event dispatch.
 *
 * The server link carries both directions of a commission: downlink events
 * (`commission.assigned` / `commission.appended` / `commission.resumed` /
 * `blob.uploaded`) for a receiving node, and `commission.reported` for the
 * initiating node. Events are serialized so a burst cannot interleave two
 * deliveries to the same session.
 * @module dsh-session-guild/lib/guild-server/events
 */

/**
 * @param {{
 *   control?: object,
 *   applyReported: (peer: object, payload: object) => Promise<boolean>,
 *   logger?: object,
 * }} deps
 */
function createEventSink({ control, applyReported, logger }) {
  let applyChain = Promise.resolve()

  /**
   * @param {object} peer - Guild Server node config.
   * @param {object} payload - SSE payload with its `type`.
   * @returns {Promise<boolean>} whether the event was consumed.
   */
  function applyEvent(peer, payload) {
    const run = async () => {
      if (payload === null || typeof payload !== 'object') return false
      const type = typeof payload.type === 'string' ? payload.type : ''
      if (type === 'commission.assigned' || type === 'commission.appended'
        || type === 'commission.resumed' || type === 'blob.uploaded') {
        if (control === undefined) return false
        return await control.acceptServerEvent(peer, payload)
      }
      if (type !== 'commission.reported') return false
      return await applyReported(peer, payload)
    }
    applyChain = applyChain.then(run).catch(error => {
      logger?.warn?.(`session-guild: 无法应用来自节点 "${peer.id}" 的回报：${String(error?.stack ?? error)}`)
      return false
    })
    return applyChain
  }

  return { applyEvent }
}

export const events = Object.freeze({ createEventSink })
