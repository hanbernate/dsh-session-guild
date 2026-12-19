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
 * @typedef {import('../../types/domain.js').CommissionRecord} CommissionRecord
 * @typedef {import('../../types/domain.js').GuildRuntime} GuildRuntime
 * @typedef {import('../../types/host.js').SessionLike} SessionLike
 * @typedef {GuildRuntime & {
 *   sessions: {
 *     liveSession(sessionId: string): Promise<SessionLike | undefined>,
 *   },
 *   cache: {
 *     ensureClient(session: unknown): Promise<void>,
 *     byClient(sessionId: string): CommissionRecord[],
 *   },
 *   workspaces: {
 *     archivedIds(): string[],
 *   },
 *   workspaceRegistry?: object,
 * }} LocalRuntime
 */

/**
 * Best-effort warning: logging must never turn a background failure into an
 * unhandled rejection.
 * @param {GuildRuntime} runtime - Composition root created by `index.js`.
 * @param {string} message - warning text.
 */
function warn(runtime, message) {
  try {
    runtime.logger?.warn?.(message)
  } catch {
    // The warning sink is optional and may itself fail; the cascade owns no
    // recovery path beyond reporting through it.
  }
}

/**
 * Archive every local agent of an archived client Session. A repeated
 * event is a no-op because the commissionSessions are already archived.
 * @param {GuildRuntime} runtime - Composition root created by `index.js`.
 * @param {{ sessionId?: unknown }} payload - Archive event payload.
 */
function cascadeArchive(runtime, payload) {
  const clientId = typeof payload?.sessionId === 'string' ? payload.sessionId : undefined
  if (clientId === undefined) return
  const local = /** @type {LocalRuntime} */ (runtime)
  void (async () => {
    try {
      const clientSession = await local.sessions.liveSession(clientId)
      if (clientSession !== undefined) await local.cache.ensureClient(clientSession)
      const commissionSessions = local.cache.byClient(clientId)
      for (const record of commissionSessions) {
        // Only commissions this implementation owns run on this node.
        if (record.implementation !== 'local') continue
        try {
          const service = local.workspaceRegistry
          if (service === undefined) continue
          if (local.workspaces.archivedIds().includes(record.commissionSessionId)) continue
          await compat.archiveSession(service, record.commissionSessionId)
        } catch (error) {
          warn(local, `session-guild: 无法归档委托 ${clientId} 的 commissionAgent 会话 ${String(record.commissionSessionId)}：${String(error)}`)
        }
      }
    } catch (error) {
      // The host read/rebuild failed before or during the cascade. This path
      // is triggered by host events, so an escaping rejection would be
      // unhandled; report it and keep the process healthy.
      warn(local, `session-guild: 无法读取或刷新委托会话 ${clientId} 以级联归档：${String(error)}`)
    }
  })()
}

/**
 * Subscribe the cascade on the scoped context. Both host archive events feed
 * it; the host emits whichever one its generation uses.
 * @param {{
 *   ctx: import('@deepseek-ai/cordis').Context,
 *   scope: object,
 *   runtime: GuildRuntime,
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
