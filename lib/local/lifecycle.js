/**
 * Local lifecycle: the client-session archive cascade.
 *
 * Archiving a client Session on this node archives the contractors that live
 * here with it. The subscription is owned by the local implementation because
 * it is this node's registry and archive semantics: a remote or guild-server
 * contractor lives on another node and is not touched by a local archive event.
 * The tool layer only registers tools and never reads the host contract.
 * @module dsh-session-guild/lib/local/lifecycle
 */

import { ARCHIVE_EVENTS, archiveSession } from '../shared/compat.js'

/**
 * Archive every local contractor of an archived client Session. A repeated
 * event is a no-op because the contractors are already archived.
 * @param {object} runtime - Composition root created by `index.js`.
 * @param {{ sessionId?: unknown }} payload - Archive event payload.
 */
export function cascadeArchive(runtime, payload) {
  const clientId = typeof payload?.sessionId === 'string' ? payload.sessionId : undefined
  if (clientId === undefined) return
  void (async () => {
    const clientSession = await runtime.sessions.liveSession(clientId)
    if (clientSession !== undefined) await runtime.cache.ensureClient(clientSession)
    const contractors = runtime.cache.byClient(clientId)
    for (const record of contractors) {
      // A remote or guild-server contractor lives on its own node; the local
      // registry cannot archive a session id it does not own.
      if (record.remote?.role === 'client') continue
      try {
        const service = runtime.host.registry()
        if (service === undefined) return
        if (runtime.workspaces.archivedIds().includes(record.contractorSessionId)) continue
        await archiveSession(service, record.contractorSessionId)
      } catch (error) {
        runtime.ctx.logger?.warn?.(`session-guild: could not archive contractor ${String(record.contractorSessionId)} of ${clientId}: ${String(error)}`)
      }
    }
  })()
}

/**
 * Subscribe the cascade on the scoped context. Both host archive events feed
 * it; the host emits whichever one its generation uses.
 * @param {{
 *   ctx: import('@deepseek-ai/cordis').Context,
 *   scope: object,
 *   runtime: object,
 * }} deps
 */
export function mountLocalLifecycle({ ctx, scope, runtime }) {
  const effect = typeof scope.effect === 'function' ? scope.effect.bind(scope) : ctx.effect.bind(ctx)
  const on = typeof scope.on === 'function' ? scope.on.bind(scope) : ctx.on.bind(ctx)
  const offs = ARCHIVE_EVENTS.map(event => on(event, payload => cascadeArchive(runtime, payload)))
  effect(() => () => {
    for (const off of offs) off()
  })
}
