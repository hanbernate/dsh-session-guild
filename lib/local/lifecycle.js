/**
 * Local lifecycle: the client-session archive cascade.
 *
 * Archiving a client Session on this node archives the commissionSessions that live
 * here with it. The subscription is owned by the local implementation because
 * it is this node's registry and archive semantics: a remote or guild-server
 * agent lives on another node and is not touched by a local archive event.
 * The tool layer only registers tools and never reads the host contract.
 * @module dsh-session-guild/lib/local/lifecycle
 */

import { compat } from '../shared/compat.js'

/**
 * Archive every local agent of an archived client Session. A repeated
 * event is a no-op because the commissionSessions are already archived.
 * @param {object} runtime - Composition root created by `index.js`.
 * @param {{ sessionId?: unknown }} payload - Archive event payload.
 */
function cascadeArchive(runtime, payload) {
  const clientId = typeof payload?.sessionId === 'string' ? payload.sessionId : undefined
  if (clientId === undefined) return
  void (async () => {
    const clientSession = await runtime.sessions.liveSession(clientId)
    if (clientSession !== undefined) await runtime.cache.ensureClient(clientSession)
    const commissionSessions = runtime.cache.byClient(clientId)
    for (const record of commissionSessions) {
      // A remote or guild-server agent lives on its own node; the local
      // registry cannot archive a session id it does not own.
      if (record.remote?.role === 'client') continue
      try {
        const service = runtime.host.registry()
        if (service === undefined) return
        if (runtime.workspaces.archivedIds().includes(record.commissionSessionId)) continue
        await compat.archiveSession(service, record.commissionSessionId)
      } catch (error) {
        runtime.host.logger?.warn?.(`session-guild: 无法归档委托 ${clientId} 的 commissionAgent 会话 ${String(record.commissionSessionId)}：${String(error)}`)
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
function mountLocalLifecycle({ ctx, scope, runtime }) {
  const effect = typeof scope.effect === 'function' ? scope.effect.bind(scope) : ctx.effect.bind(ctx)
  const on = typeof scope.on === 'function' ? scope.on.bind(scope) : ctx.on.bind(ctx)
  const offs = compat.ARCHIVE_EVENTS.map(event => on(event, payload => cascadeArchive(runtime, payload)))
  effect(() => () => {
    for (const off of offs) off()
  })
}

export const lifecycle = Object.freeze({ cascadeArchive, mountLocalLifecycle })
