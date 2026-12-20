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
 * Minimal Guild Server SSE payload; `type` selects the event kind and the
 * remaining fields are the common report/commission fields carried by it.
 * @typedef {{
 *   type?: string,
 *   commissionId?: string,
 *   status?: string,
 *   outcome?: string,
 *   summary?: unknown,
 *   artifacts?: unknown,
 *   files?: unknown,
 *   round?: unknown,
 *   reportSeq?: unknown,
 *   acceptance?: unknown,
 *   question?: unknown,
 *   suggestedWorkspace?: unknown,
 *   workspaceDescriptionUpdatedAt?: unknown,
 *   [key: string]: unknown,
 * }} ServerEventPayload
 */

/**
 * @param {{
 *   control?: {
 *     acceptServerEvent(peer: object, payload: ServerEventPayload): Promise<boolean>,
 *   },
 *   applyReported: (peer: object, payload: ServerEventPayload) => Promise<boolean>,
 *   logger?: import('../../types/host.js').Logger,
 * }} deps
 */
function createEventSink({ control, applyReported, logger }) {
  /** @type {Promise<unknown>} */
  let applyChain = Promise.resolve()

  /**
   * @param {object} peer - Guild Server node config.
   * @param {ServerEventPayload} payload - SSE payload with its `type`.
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
    return /** @type {Promise<boolean>} */ (applyChain)
  }

  return { applyEvent }
}

export const events = Object.freeze({ createEventSink })
