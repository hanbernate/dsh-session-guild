/**
 * Process-local target extension registry.
 *
 * A target is a set of tool-side operations for one delivery mechanism. The
 * registry owns identity, registration lifetime, label lookup and dispatch
 * lookup only; it knows nothing about local, remote or guild-server.
 * @module dsh-session-guild/lib/targets/registry
 */

import { BUILTIN_TARGET_LABELS, BUILTIN_TARGET_KINDS, BUILTIN_TARGETS } from './constants.js'

/** Operations a target may implement. */
export const TARGET_OPERATIONS = Object.freeze([
  'listWorkspaces',
  'publish',
  'observe',
  'refresh',
  'append',
  'resume',
  'report',
])

const ID_PATTERN = /^[a-z][a-z0-9._-]*$/u
const KNOWN_FIELDS = new Set(['kind', 'label', 'description', ...TARGET_OPERATIONS])

/** Throw a registration error with a target-shaped prefix. */
function invalid(message) {
  throw new Error(`session-guild target: ${message}`)
}

/** Validate and normalize one descriptor. */
function normalizeDescriptor(descriptor, builtin) {
  if (descriptor === null || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    invalid('a target descriptor must be an object')
  }
  for (const key of Object.keys(descriptor)) {
    if (!KNOWN_FIELDS.has(key)) invalid(`unknown target field "${key}"`)
  }
  const kind = descriptor.kind
  if (typeof kind !== 'string' || !ID_PATTERN.test(kind)) {
    invalid('kind must be a lowercase id matching [a-z][a-z0-9._-]*')
  }
  const label = descriptor.label === undefined ? kind : descriptor.label
  if (typeof label !== 'string' || !ID_PATTERN.test(label)) {
    invalid('label must be a lowercase id matching [a-z][a-z0-9._-]*')
  }
  if (descriptor.description !== undefined && typeof descriptor.description !== 'string') {
    invalid('description must be a string')
  }
  if (builtin) {
    const expected = BUILTIN_TARGETS[kind]
    if (expected === undefined) invalid(`"${kind}" is not a built-in target kind`)
    if (label !== expected.label) {
      invalid(`built-in target "${kind}" must use label "${expected.label}"`)
    }
  } else {
    if (BUILTIN_TARGET_KINDS.includes(kind)) invalid(`kind "${kind}" is reserved for a built-in target`)
    if (BUILTIN_TARGET_LABELS.includes(label)) invalid(`label "${label}" is reserved for a built-in target`)
  }
  const operations = {}
  for (const name of TARGET_OPERATIONS) {
    if (descriptor[name] === undefined) continue
    if (typeof descriptor[name] !== 'function') invalid(`${name} must be a function`)
    operations[name] = descriptor[name]
  }
  if (Object.keys(operations).length === 0) {
    invalid(`target "${kind}" must implement at least one operation`)
  }
  return {
    kind,
    label,
    description: descriptor.description ?? '',
    ...operations,
  }
}

/**
 * Create one target registry.
 * @param {{ logger?: { warn?: (message: string) => void } }} [options]
 */
export function createTargetRegistry({ logger } = {}) {
  /** @type {Map<string, object>} */
  const entries = new Map()
  /** @type {Set<(change: object) => void>} */
  const listeners = new Set()

  function notify(change) {
    for (const listener of [...listeners]) {
      try {
        listener(change)
      } catch (error) {
        logger?.warn?.(`session-guild: target change listener failed: ${String(error)}`)
      }
    }
  }

  function register(descriptor, builtin) {
    const entry = normalizeDescriptor(descriptor, builtin)
    if (entries.has(entry.kind)) invalid(`kind "${entry.kind}" is already registered`)
    const labelOwner = [...entries.values()].find(item => item.label === entry.label)
    if (labelOwner !== undefined) {
      invalid(`label "${entry.label}" is already used by target "${labelOwner.kind}"`)
    }
    const frozen = Object.freeze(entry)
    entries.set(frozen.kind, frozen)
    notify({ type: 'target-added', kind: frozen.kind, label: frozen.label })
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (entries.get(frozen.kind) !== frozen) return
      entries.delete(frozen.kind)
      notify({ type: 'target-removed', kind: frozen.kind, label: frozen.label })
    }
  }

  /** @returns {() => void} disposer */
  function registerTarget(descriptor) {
    return register(descriptor, false)
  }

  /** Internal registration used by the bundled extensions. */
  function registerBuiltin(descriptor) {
    return register(descriptor, true)
  }

  function get(kind) {
    return entries.get(String(kind))
  }

  function byLabel(label) {
    const wanted = String(label)
    for (const entry of entries.values()) {
      if (entry.label === wanted) return entry
    }
    return undefined
  }

  function entriesFor(operation) {
    return [...entries.values()].filter(entry => typeof entry[operation] === 'function')
  }

  function list() {
    return [...entries.values()].map(entry => Object.freeze({
      kind: entry.kind,
      label: entry.label,
      description: entry.description,
      capabilities: TARGET_OPERATIONS.filter(name => typeof entry[name] === 'function'),
    }))
  }

  function onChange(listener) {
    if (typeof listener !== 'function') invalid('onChange expects a function')
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  return { registerTarget, registerBuiltin, get, byLabel, entriesFor, list, onChange }
}

/**
 * Public Cordis service surface. Metadata only: third-party callers register
 * targets and inspect labels; the internal dispatch map stays private.
 * @param {ReturnType<typeof createTargetRegistry>} registry
 */
export function createTargetService(registry) {
  return Object.freeze({
    apiVersion: 1,
    registerTarget: descriptor => registry.registerTarget(descriptor),
    listTargets: () => registry.list(),
  })
}

/**
 * Build the model-facing `target` field for `guild_publish_quest` from the
 * current registry (only targets that can publish are listed).
 * @param {ReturnType<typeof createTargetRegistry>} registry
 */
export function publishTargetField(registry) {
  const publishable = registry.entriesFor('publish')
  const labels = publishable.map(entry => entry.label)
  const descriptions = publishable
    .map(entry => `${entry.label}${entry.description === '' ? '' : ` (${entry.description})`}`)
    .join(', ')
  return {
    type: 'string',
    enum: labels,
    default: 'local',
    description:
      'Which installed target extension should handle this request'
      + (descriptions === '' ? '' : `: ${descriptions}`)
      + '. `local` is the default and never routes off this node; any other target must be named explicitly.',
  }
}

