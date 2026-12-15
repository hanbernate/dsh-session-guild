/**
 * One peer's server-sent event link, with reconnect and state reporting.
 *
 * The link is opened by this node and stays open. For a direct peer it carries
 * the publisher's reports; for a Guild Server it carries both `commission.reported`
 * (initiator) and `commission.assigned` / `commission.appended` / `commission.resumed` /
 * `blob.uploaded` (receiving node). While it is down the commission stays
 * `in_progress`; nothing is failed automatically. On every reconnect the inbox
 * runs one reconciliation pass, so a report produced while the link was down is
 * applied as soon as the peer is reachable again.
 * @module dsh-session-guild/lib/shared/link
 */

import { connectEvents } from './client.js'
import { isTerminalRemoteError } from './protocol.js'

/** Event types this plugin handles on a guild peer link. */
const EVENT_TYPES = new Set([
  'commission.reported',
  'commission.assigned',
  'commission.appended',
  'commission.resumed',
  'blob.uploaded',
])

/** Sleep helper; the caller checks `stopped` after it resolves. */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * @param {{
 *   peer: object,
 *   auth: { nodeId?: string, privateKey?: object, fingerprint?: string },
 *   onEvent?: (payload: object) => void,
 *   onReady?: () => void | Promise<void>,
 *   onState?: (state: object) => void,
 *   ctx?: object,
 * }} deps
 */
export function createPeerLink({ peer, auth, onEvent, onReady, onState, ctx }) {
  const controller = new AbortController()
  let started = false
  let stopped = false
  let attempt = 0
  let state = { state: 'idle', error: undefined, since: Date.now() }

  const setState = (next, error) => {
    state = { state: next, error, since: Date.now() }
    try {
      onState?.(state)
    } catch (failure) {
      ctx?.logger?.warn?.(`session-guild: peer link state listener failed: ${String(failure)}`)
    }
  }

  const backoff = () => {
    const base = Math.min(
      peer.reconnectMaxMs ?? 30000,
      (peer.reconnectMinMs ?? 1000) * 2 ** Math.min(attempt, 8),
    )
    const jitter = 0.8 + Math.random() * 0.4
    return Math.max(100, Math.round(base * jitter))
  }

  async function run() {
    while (!stopped) {
      if (attempt > 0) {
        await sleep(backoff())
        if (stopped) return
      }
      setState('connecting')
      try {
        await connectEvents(peer, {
          signal: controller.signal,
          auth,
          onReady: () => {
            attempt = 0
            setState('online')
            try {
              const result = onReady?.()
              if (result !== undefined && typeof result.then === 'function') {
                result.catch(error => ctx?.logger?.warn?.(`session-guild: reconcile after ready failed: ${String(error)}`))
              }
            } catch (error) {
              ctx?.logger?.warn?.(`session-guild: reconcile after ready failed: ${String(error)}`)
            }
          },
          onEvent: (name, payload) => {
            // A guild-server stream carries both sides of a commission: the
            // initiator sees `commission.reported`, the receiving node sees
            // `commission.assigned` / `commission.appended` / `commission.resumed` and
            // `blob.uploaded`. The payload `type` is authoritative; the SSE
            // event name is a fallback for older peers.
            const type = typeof payload?.type === 'string' && payload.type !== '' ? payload.type : name
            if (!EVENT_TYPES.has(type)) return
            try {
              onEvent?.({ ...payload, type })
            } catch (error) {
              ctx?.logger?.warn?.(`session-guild: peer event handler failed: ${String(error)}`)
            }
          },
        })
        if (stopped) return
        attempt += 1
        setState('offline', '事件流已断开')
      } catch (error) {
        if (stopped || controller.signal.aborted) return
        if (isTerminalRemoteError(error)) {
          const unauthorized = error.code === 'unauthorized'
          setState(unauthorized ? 'unauthorized' : 'stopped', error.message)
          ctx?.logger?.warn?.(
            `session-guild: event link to peer "${peer.id}" stopped (${error.code}): ${error.message}`,
          )
          return
        }
        attempt += 1
        setState('offline', error instanceof Error ? error.message : String(error))
      }
    }
  }

  return {
    peer,
    start() {
      if (started) return
      started = true
      void run()
    },
    close() {
      if (stopped) return
      stopped = true
      controller.abort()
      setState('stopped')
    },
    state() {
      return state
    },
  }
}
