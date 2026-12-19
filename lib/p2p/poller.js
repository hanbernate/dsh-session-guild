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

/**
 * @param {{
 *   peers: object,
 *   settings: object,
 *   reconcile: (peer: object) => Promise<void>,
 *   logger?: object,
 * }} deps
 */
function createPoller({ peers, settings, reconcile, logger }) {
  /** peerId -> polling timer handle */
  const pollers = new Map()
  /** peerId -> last state */
  const states = new Map()

  /** Start (or reuse) the polling timer for one direct peer. */
  function ensure(peer) {
    const existing = pollers.get(peer.id)
    if (existing !== undefined) return existing
    const interval = peer.pollIntervalMs ?? common.positiveInteger(settings.pollIntervalMs, 60 * 1000)
    let stopped = false
    let running = false
    let timer
    const since = Date.now()
    states.set(peer.id, { state: 'polling', since })
    const tick = async () => {
      if (stopped) return
      if (!running) {
        running = true
        try {
          await reconcile(peer)
        } catch (error) {
          logger?.warn?.(`session-guild: 节点 "${peer.id}" 轮询失败：${String(error)}`)
        } finally {
          running = false
        }
      }
      if (stopped) return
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

  /** Last poll state for a peer. */
  function stateOf(peerId) {
    const id = String(peerId ?? '')
    return pollers.get(id)?.state() ?? states.get(id)
  }

  return { start, close, ensure, stateOf }
}

export const poller = Object.freeze({ createPoller })
