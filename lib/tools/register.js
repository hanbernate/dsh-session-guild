/**
 * The Guild tool set, registration lifecycle, and mount.
 *
 * All seven Guild tools, including `guild_list_workspaces`, are registered
 * together by `mountCommissionTools` during `apply`. DSH 0.3.0 has no per-step
 * `when` gate, so all seven are registered unconditionally; each `execute()`
 * probes the Session services it needs and enforces its own ownership checks.
 * Registration is repeated when the permission catalog or the implementation
 * registry changes, because `guild_publish_commission` advertises the catalog
 * values as an enum and `guild_list_workspaces` discovers over the
 * implementation registry.
 * @module dsh-session-guild/lib/tools/register
 */

import { append } from './append.js'
import { collect } from './collect.js'
import { listCommissions } from './list-commissions.js'
import { listWorkspaces } from './list-workspaces.js'
import { publishCommission } from './publish-commission.js'
import { report } from './report.js'
import { resume } from './resume.js'

/** @typedef {import('../../types/domain.js').GuildRuntime} GuildRuntime */
/** @typedef {import('../../types/domain.js').GuildToolDefinition} GuildToolDefinition */

/**
 * Lifecycle handle for one mounted tool set.
 * @typedef {{
 *   register: () => void
 *   unregister: () => void
 * }} Registration
 */

/**
 * The lifetime hooks a context or injected scope may expose.
 * @typedef {Partial<Pick<import('@deepseek-ai/cordis').Context, 'effect' | 'on'>>} ScopeLike
 */

/**
 * Build fresh definitions for one registration pass.
 * @param {GuildRuntime} runtime - Composition root created by `index.js`.
 * @returns {GuildToolDefinition[]} The seven Guild tool definitions.
 */
function createToolset(runtime) {
  return [
    listWorkspaces.createListWorkspacesTool(runtime),
    publishCommission.createPublishCommissionTool(runtime),
    listCommissions.createListCommissionsTool(runtime),
    collect.createCollectTool(runtime),
    append.createAppendTool(runtime),
    resume.createResumeTool(runtime),
    report.createReportTool(runtime),
  ]
}

/**
 * @param {{
 *   ctx: import('@deepseek-ai/cordis').Context,
 *   runtime: GuildRuntime,
 * }} deps
 * @returns {Registration}
 */
function createRegistration({ ctx, runtime }) {
  /** @type {Array<() => void>} */
  let disposers = []

  /** Register the seven Guild tools (idempotent after `unregister`). */
  function register() {
    disposers = createToolset(runtime).map(definition => ctx.tools.register(definition))
  }

  /** Dispose the current definitions; the next registration replaces them. */
  function unregister() {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // Disposal is best effort; the next registration replaces the definition.
      }
    }
    disposers = []
  }

  return { register, unregister }
}

/**
 * Register the tools and subscribe to catalog/archive events in the injected
 * scope. This is the registration side of the plugin: the tool implementations
 * stay in `lib/tools/`.
 * @param {{
 *   ctx: import('@deepseek-ai/cordis').Context,
 *   scope: ScopeLike,
 *   runtime: GuildRuntime,
 *   registration: Registration,
 * }} deps
 */
function mountCommissionTools({ ctx, scope, runtime, registration }) {
  // Use the passed scope when it provides effect/on; a plain test/mock context
  // may only have the root ones, so fall back to those.
  const effect = typeof scope.effect === 'function' ? scope.effect.bind(scope) : ctx.effect.bind(ctx)
  const on = typeof scope.on === 'function' ? scope.on.bind(scope) : ctx.on.bind(ctx)

  effect(() => {
    registration.register()
    return () => registration.unregister()
  })

  const offCatalog = on('permission-presets/catalog-changed', () => {
    registration.unregister()
    registration.register()
  })
  effect(() => () => offCatalog())

  // The publish implementation enum is built from the registry, so
  // adding/removing an implementation replaces the tool definitions with the
  // new enum.
  const offImplementations = runtime.implementations?.onChange?.(() => {
    registration.unregister()
    registration.register()
  })
  effect(() => () => offImplementations?.())

  runtime.logger?.info?.(
    `session-guild: 已注册 Guild 工具（默认 sandboxPermission：${runtime.settings.defaultPermissionPreset ?? 'inherit'}）`,
  )
}

export const register = Object.freeze({
  createRegistration,
  mountCommissionTools,
})
