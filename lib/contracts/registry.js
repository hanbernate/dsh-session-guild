/**
 * Process-local contract implementation registry.
 *
 * The contracts module defines the operations an implementation may provide
 * for one delivery mechanism. The registry owns identity, registration
 * lifetime, label lookup and dispatch lookup only; it knows nothing about
 * local, p2p or guild-server.
 * @module dsh-session-guild/lib/contracts/registry
 */

import { constants } from './constants.js'

/** Operations a contract implementation may implement. */
const CONTRACT_OPERATIONS = Object.freeze([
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
  throw new Error(`session-guild implementation：${message}`)
}

/** Validate and normalize one descriptor. */
function normalizeDescriptor(descriptor, builtin) {
  if (descriptor === null || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    invalid('implementation 描述符必须是对象')
  }
  for (const key of Object.keys(descriptor)) {
    if (!KNOWN_FIELDS.has(key)) invalid(`未知的 implementation 字段 "${key}"`)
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
    const expected = constants.BUILTIN_IMPLEMENTATIONS[kind]
    if (expected === undefined) invalid(`"${kind}" 不是内置的 implementation kind`)
    if (label !== expected.label) {
      invalid(`内置 implementation "${kind}" 必须使用 label "${expected.label}"`)
    }
  } else {
    if (constants.BUILTIN_IMPLEMENTATION_KINDS.includes(kind)) invalid(`kind "${kind}" 预留给内置 implementation`)
    if (constants.BUILTIN_IMPLEMENTATION_LABELS.includes(label)) invalid(`label "${label}" 预留给内置 implementation`)
  }
  const operations = {}
  for (const name of CONTRACT_OPERATIONS) {
    if (descriptor[name] === undefined) continue
    if (typeof descriptor[name] !== 'function') invalid(`${name} 必须是函数`)
    operations[name] = descriptor[name]
  }
  if (Object.keys(operations).length === 0) {
    invalid(`implementation "${kind}" 必须至少实现一个操作`)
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
 * bound `createContext` factory and decides whether it needs a context.
 * Operations return their results unchanged; `publish`/`append` build their
 * own durable content block through the shared publish renderer.
 * @param {object} entry - normalized descriptor.
 * @param {((entry: object) => object) | undefined} contextFactory
 */
function bindOperations(entry, contextFactory) {
  let context
  const createContext = () => {
    if (typeof contextFactory !== 'function') {
      invalid(`implementation "${entry.kind}" 请求了上下文，但未安装上下文工厂`)
    }
    if (context === undefined) context = contextFactory(entry)
    return context
  }
  const bound = {
    kind: entry.kind,
    label: entry.label,
    description: entry.description,
  }
  for (const name of CONTRACT_OPERATIONS) {
    if (typeof entry[name] !== 'function') continue
    const operation = entry[name]
    bound[name] = request => operation(request, { createContext })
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
function createImplementationRegistry({ logger, contextFactory } = {}) {
  /** @type {Map<string, object>} */
  const entries = new Map()
  /** @type {Set<(change: object) => void>} */
  const listeners = new Set()

  function notify(change) {
    for (const listener of [...listeners]) {
      try {
        listener(change)
      } catch (error) {
        logger?.warn?.(`session-guild: implementation 变更监听器执行失败：${String(error)}`)
      }
    }
  }

  function register(descriptor, builtin, internal = {}) {
    const entry = normalizeDescriptor(descriptor, builtin)
    if (entries.has(entry.kind)) invalid(`kind "${entry.kind}" 已注册`)
    const labelOwner = [...entries.values()].find(item => item.label === entry.label)
    if (labelOwner !== undefined) {
      invalid(`label "${entry.label}" 已被 implementation "${labelOwner.kind}" 使用`)
    }
    const bound = bindOperations(entry, contextFactory)
    const attached = {}
    if (internal.peers !== undefined) attached.peers = internal.peers
    if (internal.nodes !== undefined) attached.nodes = internal.nodes
    const frozen = Object.freeze(Object.keys(attached).length === 0 ? bound : { ...bound, ...attached })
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

  /**
   * Internal registration used by the bundled implementations. `internal.peers`
   * / `internal.nodes` carry the implementation-owned registry; they are never
   * part of the public service metadata.
   */
  function registerBuiltin(descriptor, internal = {}) {
    return register(descriptor, true, internal)
  }

  /** Built-in node registries, in registration order, for the node directory. */
  function nodeSets() {
    return [...entries.values()].flatMap(entry => {
      const nodeSet = entry.nodes ?? entry.peers
      return nodeSet === undefined ? [] : [{ kind: entry.kind, nodeSet }]
    })
  }

  function get(kind) {
    return entries.get(String(kind))
  }

  /**
   * Resolve the entry that owns a kind for one operation. A missing kind and
   * an entry that does not implement the operation are both dispatch errors;
   * returning `{ error }` lets thin tools report the reason instead of
   * repeating the lookup rules.
   * @param {string} kind - recorded implementation kind.
   * @param {string} operation - operation name from CONTRACT_OPERATIONS.
   * @returns {{ entry: object, error?: undefined } | { entry?: undefined, error: string }}
   */
  function resolve(kind, operation) {
    if (typeof kind !== 'string' || kind === '') {
      return { error: '委托记录缺少 implementation 字段' }
    }
    const entry = entries.get(kind)
    if (entry === undefined) {
      return { error: `implementation "${kind}" 未安装或已卸载` }
    }
    if (typeof entry[operation] !== 'function') {
      return { error: `implementation "${entry.label}"（${kind}）不支持 ${operation}` }
    }
    return { entry }
  }

  /** Resolve one operation for dispatch, throwing when it is unavailable. */
  function require(kind, operation) {
    const resolved = resolve(kind, operation)
    if (resolved.entry === undefined) throw new Error(resolved.error)
    return resolved.entry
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

  return { registerImplementation, registerBuiltin, get, resolve, require, byLabel, entriesFor, list, onChange, nodeSets }
}

/**
 * Public Cordis service surface. Metadata only: third-party callers register
 * implementations and file protocols and inspect labels; the internal dispatch
 * maps stay private.
 * @param {ReturnType<typeof createImplementationRegistry>} registry
 * @param {ReturnType<typeof import('./file-protocols.js').fileProtocols.createFileProtocolRegistry> | undefined} [fileProtocols]
 */
function createImplementationService(registry, fileProtocols) {
  return Object.freeze({
    apiVersion: 1,
    registerImplementation: descriptor => registry.registerImplementation(descriptor),
    listImplementations: () => registry.list(),
    ...(fileProtocols === undefined
      ? {}
      : {
          registerFileProtocol: descriptor => fileProtocols.registerFileProtocol(descriptor),
          listFileProtocols: () => fileProtocols.list(),
        }),
  })
}

/**
 * Build the model-facing `implementation` field for `guild_publish_commission`
 * from the current registry (only implementations that can publish are listed).
 * @param {ReturnType<typeof createImplementationRegistry>} registry
 */
function publishImplementationField(registry) {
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
      '由哪个已安装的 implementation 处理此请求'
      + (descriptions === '' ? '' : `：${descriptions}`)
      + '。`local` 是默认值，绝不会路由到本节点之外；其他 implementation 必须显式指定。'
      + '选中的 implementation 决定 commissionSession 的起始权限以及是否接受该委托。',
  }
}

export const registry = Object.freeze({
  CONTRACT_OPERATIONS,
  createImplementationRegistry,
  createImplementationService,
  publishImplementationField,
})
