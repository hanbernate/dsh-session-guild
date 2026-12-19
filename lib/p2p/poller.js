/**
 * Direct-p2p status polling.
 *
 * p2p has no SSE stream. Each direct peer gets a timer that reconciles open
 * commissions through the batch status route at `pollIntervalMs` (top-level
 * default 60000ms, optionally overridden per `remote[]` entry). Guild Server
 * links are managed by the guild-server implementation instead.
 * @module dsh-session-guild/lib/p2p/poller
 */

import { common } from '../shared/common.js'
import { protocol } from '../shared/protocol.js'

/**
 * @typedef {'polling' | 'offline' | 'unauthorized' | 'stopped'} PollState
 * @typedef {{ state: PollState, error?: string, since: number }} PollerState
 * @typedef {import('../../types/domain.js').RemoteNode & { id: string, pollIntervalMs?: number, autoConnect?: boolean }} PollerPeer
 * @typedef {{ ok: true } | { ok: false, error: unknown }} ReconcileResult
 * @typedef {{ peer: PollerPeer, start(): void, close(): void, state(): PollerState }} PollerHandle
 */

/**
 * @param {{
 *   peers: { configured(): PollerPeer[] },
 *   settings: { pollIntervalMs?: number },
 *   reconcile: (peer: PollerPeer) => Promise<ReconcileResult>,
 *   logger?: import('../../types/host.js').Logger,
 * }} deps
 */
function createPoller({ peers, settings, reconcile, logger }) {
  /**
   * peerId -> polling timer handle
   * @type {Map<string, PollerHandle>}
   */
  const pollers = new Map()
  /**
   * peerId -> last state
   * @type {Map<string, PollerState>}
   */
  const states = new Map()

  /**
   * @param {string} peerId
   * @param {PollState} state
   * @param {string} [error]
   */
  function setState(peerId, state, error) {
    states.set(peerId, {
      state,
      ...(error === undefined ? {} : { error }),
      since: Date.now(),
    })
  }

  /**
   * Start (or reuse) the polling timer for one direct peer.
   * @param {PollerPeer} peer
   * @returns {PollerHandle}
   */
  function ensure(peer) {
    const existing = pollers.get(peer.id)
    if (existing !== undefined) return existing
    const interval = peer.pollIntervalMs ?? common.positiveInteger(settings.pollIntervalMs, 60 * 1000)
    let stopped = false
    let halted = false
    let running = false
    let timer
    const since = Date.now()
    states.set(peer.id, { state: 'polling', since })
    const tick = async () => {
      if (stopped) return
      if (!running) {
        running = true
        try {
          const result = await reconcile(peer)
          if (result !== undefined && result !== null && result.ok === false) {
            throw result.error instanceof Error ? result.error : new Error(String(result.error ?? '对账失败'))
          }
          if (!stopped) {
            const previous = states.get(peer.id)?.state
            setState(peer.id, 'polling')
            if (previous !== undefined && previous !== 'polling') {
              logger?.info?.(`session-guild: 节点 "${peer.id}" 轮询已恢复`)
            }
          }
        } catch (error) {
          if (!stopped) {
            if (protocol.isTerminalRemoteError(error)) {
              const unauthorized = error.code === 'unauthorized'
              setState(peer.id, unauthorized ? 'unauthorized' : 'stopped', common.errorText(error))
              halted = true
              logger?.warn?.(
                `session-guild: 节点 "${peer.id}" 的轮询已停止（${error.code}）：${common.errorText(error)}`,
              )
            } else {
              setState(peer.id, 'offline', common.errorText(error))
              logger?.warn?.(`session-guild: 节点 "${peer.id}" 轮询失败：${String(error)}`)
            }
          }
        } finally {
          running = false
        }
      }
      if (stopped) return
      if (halted) return
      timer = setTimeout(() => { void tick() }, interval)
      timer.unref?.()
    }
    timer = setTimeout(() => { void tick() }, interval)
    timer.unref?.()
    const handle = {
      peer,
      start() {},
      close() {
        if (stopped) return
        stopped = true
        clearTimeout(timer)
        setState(peer.id, 'stopped')
      },
      state() {
        return states.get(peer.id) ?? { state: 'polling', since }
      },
    }
    pollers.set(peer.id, handle)
    return handle
  }

  /** Start polling for every auto-connect direct peer. */
  function start() {
    for (const peer of peers.configured()) {
      if (peer.autoConnect === false) continue
      ensure(peer)
    }
  }

  /** Stop every polling timer (plugin disposal / config reload). */
  function close() {
    for (const poller of pollers.values()) poller.close()
    pollers.clear()
  }

  /**
   * Last poll state for a peer.
   * @param {string} peerId
   * @returns {PollerState | undefined}
   */
  function stateOf(peerId) {
    const id = String(peerId ?? '')
    return pollers.get(id)?.state() ?? states.get(id)
  }

  return { start, close, ensure, stateOf }
}

export const poller = Object.freeze({ createPoller })
