/**
 * Process-local registry of file location protocols.
 *
 * A protocol is the receiver-side half of a file reference: `pull` resolves a
 * location to the local bytes a Session can stage. `export` lets a sender turn
 * a local source into a location; bundled implementations use it, and a
 * third-party protocol can expose the same operation for implementations that
 * choose it. A location has one protocol id and one `extra` value; protocol
 * specific data only lives in `extra`, and this registry never inspects it.
 * @module dsh-session-guild/lib/contracts/file-protocols
 */

import { fileRefs } from '../shared/files.js'

/** @typedef {import('../../types/domain.js').FileProtocolDescriptor} FileProtocolDescriptor */
/** @typedef {import('../../types/domain.js').FileProtocolEntry} FileProtocolEntry */
/** @typedef {import('../../types/domain.js').FileProtocolMetadata} FileProtocolMetadata */
/** @typedef {import('../../types/domain.js').FileProtocolRegistry} FileProtocolRegistry */
/** @typedef {import('./context.js').FileProtocolContext} FileProtocolContext */

/**
 * Normalized descriptor: defaults applied and only implemented operations kept.
 * @typedef {import('../../types/domain.js').FileProtocolDescriptor & {
 *   label: string
 *   description: string
 *   scope: 'local' | 'remote'
 * }} NormalizedFileProtocolDescriptor
 */

/**
 * One file protocol operation as stored by the registry.
 * @typedef {(request: never, helpers: { createContext: () => FileProtocolContext }) => unknown} AnyFileProtocolOperation
 */

/**
 * Operations a file protocol may implement.
 * @type {readonly ('export' | 'pull')[]}
 */
const FILE_PROTOCOL_OPERATIONS = Object.freeze(['export', 'pull'])

const ID_PATTERN = /^[a-z][a-z0-9._-]*$/u
const KNOWN_FIELDS = new Set(['protocol', 'label', 'description', 'scope', ...FILE_PROTOCOL_OPERATIONS])

/**
 * @param {string} message
 * @returns {never}
 */
function invalid(message) {
  throw new Error(`session-guild 文件协议：${message}`)
}

/**
 * @param {unknown} descriptor
 * @param {boolean} builtin
 * @returns {NormalizedFileProtocolDescriptor}
 */
function normalizeDescriptor(descriptor, builtin) {
  if (descriptor === null || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    invalid('描述符必须是对象')
  }
  const raw = /** @type {Record<string, unknown>} */ (descriptor)
  for (const key of Object.keys(raw)) {
    if (!KNOWN_FIELDS.has(key)) invalid(`未知字段 "${key}"`)
  }
  const protocol = raw.protocol
  if (typeof protocol !== 'string' || !ID_PATTERN.test(protocol)) {
    invalid('protocol 必须是小写 id，且匹配 [a-z][a-z0-9._-]*')
  }
  const label = raw.label === undefined ? protocol : raw.label
  if (typeof label !== 'string' || !ID_PATTERN.test(label)) {
    invalid('label 必须是小写 id，且匹配 [a-z][a-z0-9._-]*')
  }
  const description = raw.description
  if (description !== undefined && typeof description !== 'string') {
    invalid('description 必须是字符串')
  }
  const scope = raw.scope === undefined ? 'remote' : raw.scope
  if (scope !== 'local' && scope !== 'remote') {
    invalid('scope 只能是 "local" 或 "remote"')
  }
  const builtinProtocols = /** @type {readonly string[]} */ (fileRefs.BUILTIN_FILE_PROTOCOLS)
  if (builtin) {
    if (!builtinProtocols.includes(protocol)) invalid(`"${protocol}" 不是内置文件协议`)
  } else if (builtinProtocols.includes(protocol)) {
    invalid(`protocol "${protocol}" 预留给内置文件协议`)
  }
  /** @type {Record<string, unknown>} */
  const operations = {}
  for (const name of FILE_PROTOCOL_OPERATIONS) {
    const operation = raw[name]
    if (operation === undefined) continue
    if (typeof operation !== 'function') invalid(`${name} 必须是函数`)
    operations[name] = operation
  }
  if (Object.keys(operations).length === 0) {
    invalid(`文件协议 "${protocol}" 至少实现 export 或 pull`)
  }
  return /** @type {NormalizedFileProtocolDescriptor} */ ({
    protocol,
    label,
    description: /** @type {string | undefined} */ (description) ?? '',
    scope,
    ...operations,
  })
}

/**
 * @param {NormalizedFileProtocolDescriptor} entry
 * @param {((entry: FileProtocolEntry) => FileProtocolContext) | undefined} contextFactory
 * @returns {FileProtocolEntry}
 */
function bindOperations(entry, contextFactory) {
  /** @type {FileProtocolContext | undefined} */
  let context
  const createContext = () => {
    if (typeof contextFactory !== 'function') {
      invalid(`文件协议 "${entry.protocol}" 请求了上下文，但未安装上下文工厂`)
    }
    if (context === undefined) context = contextFactory(/** @type {FileProtocolEntry} */ (entry))
    return context
  }
  /**
   * @type {{
   *   protocol: string
   *   label: string
   *   description: string
   *   scope: 'local' | 'remote'
   *   [key: string]: unknown
   * }}
   */
  const bound = {
    protocol: entry.protocol,
    label: entry.label,
    description: entry.description,
    scope: entry.scope,
  }
  for (const name of FILE_PROTOCOL_OPERATIONS) {
    const operation = /** @type {AnyFileProtocolOperation | undefined} */ (/** @type {unknown} */ (entry[name]))
    if (typeof operation !== 'function') continue
    bound[name] = /** @type {(request: never) => unknown} */ (request => operation(request, { createContext }))
  }
  return /** @type {FileProtocolEntry} */ (bound)
}

/**
 * @param {{
 *   logger?: { warn?: (message: string) => void },
 *   contextFactory?: (entry: FileProtocolEntry) => FileProtocolContext,
 * }} [options]
 * @returns {FileProtocolRegistry}
 */
function createFileProtocolRegistry({ logger, contextFactory } = {}) {
  /** @type {Map<string, FileProtocolEntry>} */
  const entries = new Map()

  /**
   * @param {FileProtocolDescriptor} descriptor
   * @param {boolean} builtin
   * @returns {() => void}
   */
  function register(descriptor, builtin) {
    const entry = normalizeDescriptor(descriptor, builtin)
    if (entries.has(entry.protocol)) invalid(`protocol "${entry.protocol}" 已注册`)
    const labelOwner = [...entries.values()].find(item => item.label === entry.label)
    if (labelOwner !== undefined) {
      invalid(`label "${entry.label}" 已被文件协议 "${labelOwner.protocol}" 使用`)
    }
    const frozen = Object.freeze(bindOperations(entry, contextFactory))
    entries.set(frozen.protocol, frozen)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (entries.get(frozen.protocol) !== frozen) return
      entries.delete(frozen.protocol)
    }
  }

  /**
   * @param {FileProtocolDescriptor} descriptor
   * @returns {() => void}
   */
  function registerFileProtocol(descriptor) {
    return register(descriptor, false)
  }

  /**
   * @param {FileProtocolDescriptor} descriptor
   * @returns {() => void}
   */
  function registerBuiltin(descriptor) {
    return register(descriptor, true)
  }

  /**
   * @param {string} protocol
   * @returns {FileProtocolEntry | undefined}
   */
  function get(protocol) {
    return entries.get(String(protocol))
  }

  /**
   * @param {string} protocol
   * @param {'export' | 'pull'} operation
   * @returns {{ entry?: FileProtocolEntry, error?: string }}
   */
  function resolve(protocol, operation) {
    if (typeof protocol !== 'string' || protocol === '') {
      return { error: '文件位置缺少 protocol 字段' }
    }
    const entry = entries.get(protocol)
    if (entry === undefined) {
      return { error: `文件协议 "${protocol}" 未安装或已卸载` }
    }
    if (typeof entry[operation] !== 'function') {
      return { error: `文件协议 "${entry.label}"（${protocol}）不支持 ${operation}` }
    }
    return { entry }
  }

  /**
   * @param {string} protocol
   * @param {'export' | 'pull'} operation
   * @returns {FileProtocolEntry}
   */
  function require(protocol, operation) {
    const resolved = resolve(protocol, operation)
    if (resolved.entry === undefined) {
      throw new Error(resolved.error)
    }
    return resolved.entry
  }

  /** @returns {readonly FileProtocolMetadata[]} */
  function list() {
    return [...entries.values()].map(entry => Object.freeze({
      protocol: entry.protocol,
      label: entry.label,
      description: entry.description,
      scope: entry.scope,
      capabilities: FILE_PROTOCOL_OPERATIONS.filter(name => typeof entry[name] === 'function'),
    }))
  }

  return /** @type {FileProtocolRegistry} */ ({
    registerFileProtocol,
    registerBuiltin,
    get,
    resolve,
    require,
    list,
  })
}

export const fileProtocols = Object.freeze({
  FILE_PROTOCOL_OPERATIONS,
  createFileProtocolRegistry,
})
