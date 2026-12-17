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

import { fileRefs } from '../shared/file-refs.js'

/** Operations a file protocol may implement. */
const FILE_PROTOCOL_OPERATIONS = Object.freeze(['export', 'pull'])

const ID_PATTERN = /^[a-z][a-z0-9._-]*$/u
const KNOWN_FIELDS = new Set(['protocol', 'label', 'description', 'scope', ...FILE_PROTOCOL_OPERATIONS])

function invalid(message) {
  throw new Error(`session-guild 文件协议：${message}`)
}

function normalizeDescriptor(descriptor, builtin) {
  if (descriptor === null || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    invalid('描述符必须是对象')
  }
  for (const key of Object.keys(descriptor)) {
    if (!KNOWN_FIELDS.has(key)) invalid(`未知字段 "${key}"`)
  }
  const protocol = descriptor.protocol
  if (typeof protocol !== 'string' || !ID_PATTERN.test(protocol)) {
    invalid('protocol 必须是小写 id，且匹配 [a-z][a-z0-9._-]*')
  }
  const label = descriptor.label === undefined ? protocol : descriptor.label
  if (typeof label !== 'string' || !ID_PATTERN.test(label)) {
    invalid('label 必须是小写 id，且匹配 [a-z][a-z0-9._-]*')
  }
  if (descriptor.description !== undefined && typeof descriptor.description !== 'string') {
    invalid('description 必须是字符串')
  }
  const scope = descriptor.scope === undefined ? 'remote' : descriptor.scope
  if (scope !== 'local' && scope !== 'remote') {
    invalid('scope 只能是 "local" 或 "remote"')
  }
  if (builtin) {
    if (!fileRefs.BUILTIN_FILE_PROTOCOLS.includes(protocol)) invalid(`"${protocol}" 不是内置文件协议`)
  } else if (fileRefs.BUILTIN_FILE_PROTOCOLS.includes(protocol)) {
    invalid(`protocol "${protocol}" 预留给内置文件协议`)
  }
  const operations = {}
  for (const name of FILE_PROTOCOL_OPERATIONS) {
    if (descriptor[name] === undefined) continue
    if (typeof descriptor[name] !== 'function') invalid(`${name} 必须是函数`)
    operations[name] = descriptor[name]
  }
  if (Object.keys(operations).length === 0) {
    invalid(`文件协议 "${protocol}" 至少实现 export 或 pull`)
  }
  return {
    protocol,
    label,
    description: descriptor.description ?? '',
    scope,
    ...operations,
  }
}

function bindOperations(entry, contextFactory) {
  let context
  const createContext = () => {
    if (typeof contextFactory !== 'function') {
      invalid(`文件协议 "${entry.protocol}" 请求了上下文，但未安装上下文工厂`)
    }
    if (context === undefined) context = contextFactory(entry)
    return context
  }
  const bound = {
    protocol: entry.protocol,
    label: entry.label,
    description: entry.description,
    scope: entry.scope,
  }
  for (const name of FILE_PROTOCOL_OPERATIONS) {
    if (typeof entry[name] !== 'function') continue
    const operation = entry[name]
    bound[name] = request => operation(request, { createContext })
  }
  return bound
}

/**
 * @param {{
 *   logger?: { warn?: (message: string) => void },
 *   contextFactory?: (entry: object) => object,
 * }} [options]
 */
function createFileProtocolRegistry({ logger, contextFactory } = {}) {
  const entries = new Map()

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

  function registerFileProtocol(descriptor) {
    return register(descriptor, false)
  }

  function registerBuiltin(descriptor) {
    return register(descriptor, true)
  }

  function get(protocol) {
    return entries.get(String(protocol))
  }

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

  function require(protocol, operation) {
    const resolved = resolve(protocol, operation)
    if (resolved.entry === undefined) {
      throw new Error(resolved.error)
    }
    return resolved.entry
  }

  function list() {
    return [...entries.values()].map(entry => Object.freeze({
      protocol: entry.protocol,
      label: entry.label,
      description: entry.description,
      scope: entry.scope,
      capabilities: FILE_PROTOCOL_OPERATIONS.filter(name => typeof entry[name] === 'function'),
    }))
  }

  return { registerFileProtocol, registerBuiltin, get, resolve, require, list }
}

export const fileProtocols = Object.freeze({
  FILE_PROTOCOL_OPERATIONS,
  createFileProtocolRegistry,
})
