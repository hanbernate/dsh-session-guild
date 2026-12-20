/**
 * One peer's server-sent event link, with reconnect and state reporting.
 *
 * The link is opened by this node to a Guild Server and stays open. It carries
 * both `commission.reported` (initiator) and `commission.assigned` /
 * `commission.appended` / `commission.resumed` (receiving node). While it is down
 * the commission stays `in_progress`; nothing is failed
 * automatically. On every reconnect the inbox runs one reconciliation pass, so
 * a report produced while the link was down is applied as soon as the server
 * is reachable again. Direct p2p peers use polling instead of this link.
 * @module dsh-session-guild/lib/guild-server/link
 */

import { guildServerClient } from './client.js'
import { protocol } from '../shared/protocol.js'
import { common } from '../shared/common.js'

/**
 * @typedef {import('../../types/domain.js').NormalizedTarget} GuildServerTarget
 * @typedef {import('../../types/host.js').Logger} Logger
 * @typedef {import('../../types/guild-server.js').GuildServerEventPayload} GuildServerEventPayload
 * @typedef {'idle' | 'connecting' | 'online' | 'offline' | 'unauthorized' | 'stopped'} LinkStateValue
 * @typedef {{ state: LinkStateValue, error?: string, since: number }} LinkState
 * @typedef {{ nodeId?: string, privateKey?: object, fingerprint?: string }} PeerAuth
 */

/** Event types this plugin handles on a guild peer link. */
const EVENT_TYPES = new Set([
  'commission.reported',
  'commission.assigned',
  'commission.appended',
  'commission.resumed',
])

/**
 * @param {{
 *   peer: GuildServerTarget,
 *   auth: PeerAuth,
 *   onEvent?: (payload: GuildServerEventPayload) => void,
 *   onReady?: () => void | Promise<void>,
 *   onState?: (state: LinkState) => void,
 *   logger?: Logger,
 * }} deps
 */
function createPeerLink({ peer, auth, onEvent, onReady, onState, logger }) {
  const controller = new AbortController()
  let started = false
  let stopped = false
  let attempt = 0
  /** @type {LinkState} */
  let state = { state: 'idle', error: undefined, since: Date.now() }

  /**
   * @param {LinkStateValue} next
   * @param {string} [error]
   */
  const setState = (next, error) => {
    state = { state: next, error, since: Date.now() }
    try {
      onState?.(state)
    } catch (failure) {
      logger?.warn?.(`session-guild: 节点链路状态监听器失败：${String(failure)}`)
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
        await common.sleep(backoff())
        if (stopped) return
      }
      setState('connecting')
      try {
        await guildServerClient.connectEvents(peer, {
          signal: controller.signal,
          auth,
          onReady: () => {
            attempt = 0
            setState('online')
            try {
              const result = onReady?.()
              if (result !== undefined) {
                const pending = /** @type {Promise<void>} */ (result)
                if (typeof pending.then === 'function') {
                  pending.catch(error => logger?.warn?.(`session-guild: 就绪后的对账失败：${String(error)}`))
                }
              }
            } catch (error) {
              logger?.warn?.(`session-guild: 就绪后的对账失败：${String(error)}`)
            }
          },
          onEvent: (name, payload) => {
            // A guild-server stream carries both sides of a commission: the
            // initiator sees `commission.reported`, the receiving node sees
            // `commission.assigned` / `commission.appended` / `commission.resumed`.
            // The payload `type` is authoritative; the SSE event name is a
            // fallback for older peers.
            const rawType = /** @type {unknown} */ (payload?.type)
            const type = typeof rawType === 'string' && rawType !== '' ? rawType : name
            if (!EVENT_TYPES.has(type)) return
            try {
              onEvent?.(/** @type {GuildServerEventPayload} */ ({ ...payload, type }))
            } catch (error) {
              logger?.warn?.(`session-guild: 节点事件处理器失败：${String(error)}`)
            }
          },
        })
        if (stopped) return
        attempt += 1
        setState('offline', '事件流已断开')
      } catch (error) {
        if (stopped || controller.signal.aborted) return
        if (protocol.isTerminalRemoteError(error)) {
          const unauthorized = error.code === 'unauthorized'
          setState(unauthorized ? 'unauthorized' : 'stopped', error.message)
          logger?.warn?.(
            `session-guild: 到节点 "${peer.id}" 的事件链路已停止（${error.code}）：${error.message}`,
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

/**
 * Manage the SSE links for all configured Guild Server nodes.
 *
 * Each link starts for peers with `autoConnect` (default) and can be ensured on
 * demand by publishing. Reconnect and ready handling (workspace re-announcement
 * plus a reconciliation pass) live here, next to the Guild Server transport.
 * @param {{
 *   nodes: {
 *     configured(): GuildServerTarget[],
 *     reportWorkspaces(node: GuildServerTarget): Promise<unknown> | undefined,
 *   },
 *   identity: PeerAuth,
 *   reconcile: (peer: object) => Promise<void>,
 *   onEvent: (peer: object, payload: GuildServerEventPayload) => void | Promise<void>,
 *   logger?: Logger,
 * }} deps
 */
function createLinkSet({ nodes, identity, reconcile, onEvent, logger }) {
  /** nodeId -> SSE link */
  /** @type {Map<string, ReturnType<typeof createPeerLink>>} */
  const links = new Map()
  /** nodeId -> last link state */
  /** @type {Map<string, LinkState>} */
  const states = new Map()

  async function afterReady(peer) {
    const reported = nodes.reportWorkspaces(peer)
    const announced = reported === undefined
      ? undefined
      : reported.catch(error => {
          logger?.warn?.(
            `session-guild: 无法向 Guild Server "${peer.id}" 上报工作区：${common.errorText(error)}`,
          )
        })
    await reconcile(peer)
    await announced
  }

  function ensure(peer) {
    const existing = links.get(peer.id)
    if (existing !== undefined) {
      existing.start()
      return existing
    }
    const link = createPeerLink({
      peer,
      auth: identity,
      logger,
      onEvent: payload => onEvent(peer, payload),
      onReady: () => afterReady(peer),
      onState: state => states.set(peer.id, state),
    })
    links.set(peer.id, link)
    link.start()
    return link
  }

  function start() {
    for (const peer of nodes.configured()) {
      if (peer.autoConnect === false) continue
      ensure(peer)
    }
  }

  function close() {
    for (const link of links.values()) link.close()
    links.clear()
  }

  function stateOf(peerId) {
    const id = String(peerId ?? '')
    return links.get(id)?.state() ?? states.get(id)
  }

  return { start, close, ensure, stateOf }
}

export const link = Object.freeze({ createPeerLink, createLinkSet })
