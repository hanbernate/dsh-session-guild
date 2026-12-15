/**
 * The Guild tool set, registration lifecycle, and mount.
 *
 * `guild_list_workspaces` is registered separately at apply time, so this file
 * owns only the six tools that need the Session services. DSH 0.3.0 has no
 * per-step `when` gate, so all six are registered unconditionally and each
 * `execute()` enforces its own ownership checks. Registration is repeated when
 * the permission catalog changes, because `guild_publish_commission` advertises the
 * catalog values as an enum.
 * @module dsh-session-guild/lib/tools/register
 */

import { mountLocalLifecycle } from '../local/lifecycle.js'
import { createAppendTool } from './append.js'
import { createCollectTool } from './collect.js'
import { createListQuestsTool } from './list-commissions.js'
import { createPublishCommissionTool } from './publish-commission.js'
import { createReportTool } from './report.js'
import { createResumeTool } from './resume.js'

/**
 * Build fresh definitions for one registration pass.
 * @param {object} runtime - Composition root created by `index.js`.
 * @returns {object[]} The six Session-backed tool definitions.
 */
function createToolset(runtime) {
  return [
    createPublishCommissionTool(runtime),
    createListQuestsTool(runtime),
    createCollectTool(runtime),
    createAppendTool(runtime),
    createResumeTool(runtime),
    createReportTool(runtime),
  ]
}

/**
 * @param {{
 *   ctx: import('@deepseek-ai/cordis').Context,
 *   runtime: object,
 * }} deps
 */
export function createRegistration({ ctx, runtime }) {
  let disposers = []

  /** Register the six Session-backed tools (idempotent after `unregister`). */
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
 *   scope: object,
 *   runtime: object,
 *   registration: ReturnType<typeof createRegistration>,
 * }} deps
 */
export function mountQuestTools({ ctx, scope, runtime, registration }) {
  // `ctx.inject` hands back a scoped context; a plain test/mock context may
  // only have the root effect/on, so fall back to those.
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

  mountLocalLifecycle({ ctx, scope, runtime })

  runtime.host.logger?.info?.(
    `session-guild: registered guild tools (default sandboxPermission: ${runtime.settings.defaultPermissionPreset ?? 'inherit'})`,
  )
}
