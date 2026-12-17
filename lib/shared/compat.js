/**
 * The DSH host contract dsh-session-guild is written against.
 *
 * The plugin targets DSH 0.3.0-rc.1 and later only. Every contract used here is
 * part of that line: `sessionController.create/prompt/state` (plus the optional
 * `modelCatalog` / `selectModel`), `permissionPresets.catalog`,
 * `workingDirectory.get`, `workspaceRegistry.archiveSession` /
 * `unarchiveSession`, and both archive events.
 *
 * The helpers still probe rather than assume: a partially composed profile may
 * mount only some services, so each one returns a degraded value (`undefined`,
 * `false`, the durable Session header) instead of throwing. Public helpers are
 * exported as one frozen `compat` namespace object.
 * @module dsh-session-guild/lib/shared/compat
 */

/** Event emitted after a Session was archived. */
const ARCHIVED_EVENT = 'workspace/session-archived'
/** Event emitted before a Session is stopped/archived. */
const STOP_EVENT = 'workspace/session-stop'
/** Both archive signals the plugin cascades on; the host emits either one. */
const ARCHIVE_EVENTS = Object.freeze([ARCHIVED_EVENT, STOP_EVENT])

/**
 * Look up a Cordis service without throwing when the profile composes none.
 * @param {object} ctx - Host plugin context.
 * @param {string} name - Service name.
 * @returns {object | undefined} The service, or undefined.
 */
function serviceOf(ctx, name) {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

/** Normalize `{ value, name, sandbox, approval }` from host catalog options. */
function normalizeOptions(presets, options) {
  const result = []
  for (const option of Array.isArray(options) ? options : []) {
    const value = option?.value
    if (typeof value !== 'string' || value.length === 0) continue
    try {
      const spec = presets.resolve(value)
      if (spec === undefined) continue
      result.push({
        value,
        name: typeof option.name === 'string' && option.name.length > 0 ? option.name : value,
        sandbox: spec.sandbox,
        approval: spec.approval,
      })
    } catch {
      // Advertised but not switchable (auto/custom) entries are skipped.
    }
  }
  return result
}

/**
 * Read the permission catalog (`permissionPresets.catalog()`).
 * @param presets - the permissionPresets service, or undefined.
 * @returns normalized preset options; `[]` when the service is absent.
 */
function catalogPresetOptions(presets) {
  if (presets === undefined) return []
  let catalog
  try {
    catalog = presets.catalog?.()
  } catch {
    return []
  }
  const options = Array.isArray(catalog?.defaultOptions) && catalog.defaultOptions.length > 0
    ? catalog.defaultOptions
    : catalog?.options ?? []
  return normalizeOptions(presets, options)
}

/**
 * Read the session directory through `workingDirectory.get`, falling back to
 * the durable Session header for profiles that compose no workingDirectory.
 * @param directory - the workingDirectory service, or undefined.
 * @param agent - the tool execution agent, or undefined.
 * @returns the directory string, or undefined when neither source has one.
 */
function directoryOf(directory, agent) {
  if (directory !== undefined && agent !== undefined) {
    try {
      const resolved = directory.get(agent.session)
      if (typeof resolved === 'string' && resolved.length > 0) return resolved
    } catch {
      // Fall through to the durable header.
    }
  }
  return agent?.session?.header?.cwd
}

/**
 * Read live execution state (`sessionController.state`).
 * @param controller - the sessionController service, or undefined.
 * @param sessionId - the observed commission session.
 * @param signal - abort signal for the read.
 * @returns `{ running, active }`, or undefined when unsupported/unavailable.
 */
async function sessionState(controller, sessionId, signal) {
  if (typeof controller?.state !== 'function') return undefined
  try {
    const state = await controller.state({ sessionId }, signal)
    return { running: state?.running === true, active: state?.active === true }
  } catch {
    return undefined
  }
}

/**
 * Restore an archived agent through `workspaceRegistry.unarchiveSession`.
 * @param registry - the workspaceRegistry service.
 * @param sessionId - the archived agent.
 * @returns true after the session is visible again.
 */
async function unarchiveSession(registry, sessionId) {
  await registry.unarchiveSession(sessionId)
  return true
}

/**
 * Archive a agent, asking the host to stop its activity as well.
 * @param registry - the workspaceRegistry service.
 * @param sessionId - the agent to archive.
 */
function archiveSession(registry, sessionId) {
  return registry.archiveSession(sessionId, { stopActivity: true })
}

/** Host compatibility helpers and archive event constants. */
export const compat = Object.freeze({
  ARCHIVED_EVENT,
  STOP_EVENT,
  ARCHIVE_EVENTS,
  serviceOf,
  catalogPresetOptions,
  directoryOf,
  sessionState,
  unarchiveSession,
  archiveSession,
})
