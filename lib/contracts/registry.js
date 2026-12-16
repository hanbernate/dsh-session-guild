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
  throw new Error(`session-guild 契约实现：${message}`)
}

/** Validate and normalize one descriptor. */
function normalizeDescriptor(descriptor, builtin) {
  if (descriptor === null || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    invalid('契约实现描述符必须是对象')
  }
  for (const key of Object.keys(descriptor)) {
    if (!KNOWN_FIELDS.has(key)) invalid(`未知的契约实现字段 "${key}"`)
  }
  const kind = descriptor.kind
  if (typeof kind !== 'string' || !ID_PATTERN.test(kind)) {
    invalid('kind 必须是小写 id，且匹配 [a-z][a-z0-9._-]*')
  }
  const label = descriptor.label === undefined ? kind : descriptor.label
  if (typeof label !== 'string' || !ID_PATTERN.test(label)) {
    invalid('label 必须是小写 id，且匹配 [a-z][a-z0-9._-]*')
  }
  if (descriptor.description !== undefined && typeof descriptor.description !== 'string') {
    invalid('description 必须是字符串')
  }
  if (builtin) {
    const expected = BUILTIN_IMPLEMENTATIONS[kind]
    if (expected === undefined) invalid(`"${kind}" 不是内置的契约实现 kind`)
    if (label !== expected.label) {
      invalid(`内置契约实现 "${kind}" 必须使用 label "${expected.label}"`)
    }
  } else {
    if (BUILTIN_IMPLEMENTATION_KINDS.includes(kind)) invalid(`kind "${kind}" 预留给内置契约实现`)
    if (BUILTIN_IMPLEMENTATION_LABELS.includes(label)) invalid(`label "${label}" 预留给内置契约实现`)
  }
  const operations = {}
  for (const name of CONTRACT_OPERATIONS) {
    if (descriptor[name] === undefined) continue
    if (typeof descriptor[name] !== 'function') invalid(`${name} 必须是函数`)
    operations[name] = descriptor[name]
  }
  if (Object.keys(operations).length === 0) {
    invalid(`契约实现 "${kind}" 必须至少实现一个操作`)
  }
  return {
    kind,
    label,
    description: descriptor.description ?? '',
    ...operations,
  }
}

/**
 * Bind one implementation's operations to its lookup path. The tool layer
 * invokes an operation with only the request; the implementation receives a
 * bound `createContext` factory and decides whether it needs a context. An
 * operation that returns `{ pendingRecord, result }` gets its entry's `kind`
 * stamped onto the pending record here, so the tool only consumes the record.
 * @param {object} entry - normalized descriptor.
 * @param {((entry: object) => object) | undefined} contextFactory
 */
function bindOperations(entry, contextFactory) {
  let context
  const createContext = () => {
    if (typeof contextFactory !== 'function') {
      invalid(`契约实现 "${entry.kind}" 请求了上下文，但未安装上下文工厂`)
    }
    if (context === undefined) context = contextFactory(entry)
    return context
  }
  const bound = {
    kind: entry.kind,
    label: entry.label,
    description: entry.description,
  }
  const stamp = value => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
    const record = value.pendingRecord
    if (record === null || typeof record !== 'object' || Array.isArray(record)) return value
    return { ...value, pendingRecord: { ...record, implementation: entry.kind } }
  }
  for (const name of CONTRACT_OPERATIONS) {
    if (typeof entry[name] !== 'function') continue
    const operation = entry[name]
    bound[name] = request => {
      const value = operation(request, { createContext })
      return value !== null && typeof value === 'object' && typeof value.then === 'function'
        ? value.then(stamp)
        : stamp(value)
    }
  }
  return bound
}

/**
 * Create one implementation registry.
 * @param {{
 *   logger?: { warn?: (message: string) => void },
 *   contextFactory?: (entry: object) => object,
 * }} [options]
 */
export function createImplementationRegistry({ logger, contextFactory } = {}) {
  /** @type {Map<string, object>} */
  const entries = new Map()
  /** @type {Set<(change: object) => void>} */
  const listeners = new Set()

  function notify(change) {
    for (const listener of [...listeners]) {
      try {
        listener(change)
      } catch (error) {
        logger?.warn?.(`session-guild: 契约实现变更监听器执行失败：${String(error)}`)
      }
    }
  }

  function register(descriptor, builtin) {
    const entry = normalizeDescriptor(descriptor, builtin)
    if (entries.has(entry.kind)) invalid(`kind "${entry.kind}" 已注册`)
    const labelOwner = [...entries.values()].find(item => item.label === entry.label)
    if (labelOwner !== undefined) {
      invalid(`label "${entry.label}" 已被契约实现 "${labelOwner.kind}" 使用`)
    }
    const frozen = Object.freeze(bindOperations(entry, contextFactory))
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
    if (typeof listener !== 'function') invalid('onChange 需要传入函数')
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
    .map(entry => `${entry.label}${entry.description === '' ? '' : `（${entry.description}）`}`)
    .join('、')
  return {
    type: 'string',
    enum: labels,
    default: 'local',
    description:
      '由哪个已安装的契约实现处理此请求'
      + (descriptions === '' ? '' : `：${descriptions}`)
      + '。`local` 是默认值，绝不会路由到本节点之外；其他契约实现必须显式指定。',
  }
}
