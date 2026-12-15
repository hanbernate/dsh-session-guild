/**
 * Process-local contract implementation registry.
 *
 * The contracts module defines the operations an implementation may provide
 * for one delivery mechanism. The registry owns identity, registration
 * lifetime, label lookup and dispatch lookup only; it knows nothing about
 * local, remote or guild-server.
 * @module dsh-session-guild/lib/contracts/registry
 */

import { BUILTIN_IMPLEMENTATION_LABELS, BUILTIN_IMPLEMENTATION_KINDS, BUILTIN_IMPLEMENTATIONS } from './constants.js'

/** Operations a contract implementation may implement. */
export const CONTRACT_OPERATIONS = Object.freeze([
  'listWorkspaces',
  'publish',
  'observe',
  'refresh',
  'append',
  'resume',
  'report',
])

const ID_PATTERN = /^[a-z][a-z0-9._-]*$/u
const KNOWN_FIELDS = new Set(['kind', 'label', 'description', ...CONTRACT_OPERATIONS])

/** Throw a registration error with an implementation-shaped prefix. */
function invalid(message) {
  throw new Error(`session-guild implementation: ${message}`)
}

/** Validate and normalize one descriptor. */
function normalizeDescriptor(descriptor, builtin) {
  if (descriptor === null || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    invalid('an implementation descriptor must be an object')
  }
  for (const key of Object.keys(descriptor)) {
    if (!KNOWN_FIELDS.has(key)) invalid(`unknown implementation field "${key}"`)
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
    const expected = BUILTIN_IMPLEMENTATIONS[kind]
    if (expected === undefined) invalid(`"${kind}" is not a built-in implementation kind`)
    if (label !== expected.label) {
      invalid(`built-in implementation "${kind}" must use label "${expected.label}"`)
    }
  } else {
    if (BUILTIN_IMPLEMENTATION_KINDS.includes(kind)) invalid(`kind "${kind}" is reserved for a built-in implementation`)
    if (BUILTIN_IMPLEMENTATION_LABELS.includes(label)) invalid(`label "${label}" is reserved for a built-in implementation`)
  }
  const operations = {}
  for (const name of CONTRACT_OPERATIONS) {
    if (descriptor[name] === undefined) continue
    if (typeof descriptor[name] !== 'function') invalid(`${name} must be a function`)
    operations[name] = descriptor[name]
  }
  if (Object.keys(operations).length === 0) {
    invalid(`implementation "${kind}" must implement at least one operation`)
  }
  return {
    kind,
    label,
    description: descriptor.description ?? '',
    ...operations,
  }
}

/**
 * Create one implementation registry.
 * @param {{ logger?: { warn?: (message: string) => void } }} [options]
 */
export function createImplementationRegistry({ logger } = {}) {
  /** @type {Map<string, object>} */
  const entries = new Map()
  /** @type {Set<(change: object) => void>} */
  const listeners = new Set()

  function notify(change) {
    for (const listener of [...listeners]) {
      try {
        listener(change)
      } catch (error) {
        logger?.warn?.(`session-guild: implementation change listener failed: ${String(error)}`)
      }
    }
  }

  function register(descriptor, builtin) {
    const entry = normalizeDescriptor(descriptor, builtin)
    if (entries.has(entry.kind)) invalid(`kind "${entry.kind}" is already registered`)
    const labelOwner = [...entries.values()].find(item => item.label === entry.label)
    if (labelOwner !== undefined) {
      invalid(`label "${entry.label}" is already used by implementation "${labelOwner.kind}"`)
    }
    const frozen = Object.freeze(entry)
    entries.set(frozen.kind, frozen)
    notify({ type: 'implementation-added', kind: frozen.kind, label: frozen.label })
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (entries.get(frozen.kind) !== frozen) return
      entries.delete(frozen.kind)
      notify({ type: 'implementation-removed', kind: frozen.kind, label: frozen.label })
    }
  }

  /** @returns {() => void} disposer */
  function registerImplementation(descriptor) {
    return register(descriptor, false)
  }

  /** Internal registration used by the bundled implementations. */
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
      capabilities: CONTRACT_OPERATIONS.filter(name => typeof entry[name] === 'function'),
    }))
  }

  function onChange(listener) {
    if (typeof listener !== 'function') invalid('onChange expects a function')
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  return { registerImplementation, registerBuiltin, get, byLabel, entriesFor, list, onChange }
}

/**
 * Public Cordis service surface. Metadata only: third-party callers register
 * implementations and inspect labels; the internal dispatch map stays private.
 * @param {ReturnType<typeof createImplementationRegistry>} registry
 */
export function createImplementationService(registry) {
  return Object.freeze({
    apiVersion: 1,
    registerImplementation: descriptor => registry.registerImplementation(descriptor),
    listImplementations: () => registry.list(),
  })
}

/**
 * Build the model-facing `implementation` field for `guild_publish_commission`
 * from the current registry (only implementations that can publish are listed).
 * @param {ReturnType<typeof createImplementationRegistry>} registry
 */
export function publishImplementationField(registry) {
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
      'Which installed implementation should handle this request'
      + (descriptions === '' ? '' : `: ${descriptions}`)
      + '. `local` is the default and never routes off this node; any other implementation must be named explicitly.',
  }
}
