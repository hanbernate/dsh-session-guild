/**
 * Direct p2p endpoint paths.
 *
 * Each direct endpoint has its own configurable absolute path template. The
 * default prefix is `/guild/v1`; a deployment may set `path` for a different
 * base or override any endpoint under `paths` on the receiver or on each
 * `remote[]` entry. Client and receiver are configured independently; the
 * client must use the paths the receiver registered.
 * @module dsh-session-guild/lib/p2p/endpoints
 */

/**
 * @typedef {'identity'|'health'|'workspaces'|'commissions'|'commissionStatus'|'append'|'resume'|'blobUpload'|'blobDownload'} EndpointName
 * @typedef {Record<string, string>} EndpointParams
 * @typedef {{ kind: 'exact' | 'prefix', path: string }} RouteRegistration
 * @typedef {{ endpoint: EndpointName, params: EndpointParams }} EndpointMatch
 */

/** Default prefix for direct p2p endpoints. */
const DEFAULT_PREFIX = '/guild/v1'

/**
 * Endpoint ids and the placeholders their templates must contain.
 * @type {Readonly<Record<EndpointName, readonly string[]>>}
 */
const ENDPOINTS = Object.freeze({
  identity: Object.freeze([]),
  health: Object.freeze([]),
  workspaces: Object.freeze([]),
  commissions: Object.freeze([]),
  commissionStatus: Object.freeze([]),
  append: Object.freeze(['commissionId']),
  resume: Object.freeze(['commissionId']),
  blobUpload: Object.freeze(['commissionId']),
  blobDownload: Object.freeze(['commissionId', 'digest']),
})

/**
 * Relative suffix of every endpoint when the base prefix is used.
 * @type {Readonly<Record<EndpointName, string>>}
 */
const SUFFIXES = Object.freeze({
  identity: '/identity',
  health: '/health',
  workspaces: '/workspaces',
  commissions: '/commissions',
  commissionStatus: '/commissions/status',
  append: '/commissions/{commissionId}/append',
  resume: '/commissions/{commissionId}/resume',
  blobUpload: '/commissions/{commissionId}/blobs',
  blobDownload: '/commissions/{commissionId}/blobs/{digest}',
})

const TOKEN = /\{[a-zA-Z0-9_]+\}/gu
const HAS_TOKEN = /\{[a-zA-Z0-9_]+\}/u
const TOKEN_PARTS = /(\{[a-zA-Z0-9_]+\})/gu

/**
 * Normalize a base prefix: absolute, no trailing slash.
 * @param {unknown} value
 * @param {string} [fallback]
 * @returns {string}
 */
function normalizePrefix(value, fallback = DEFAULT_PREFIX) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') return fallback
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`
  return withSlash.replace(/\/+$/u, '') || fallback
}

/**
 * Normalize one configured endpoint path.
 * @param {unknown} value
 * @returns {string | undefined}
 */
function normalizePath(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') return undefined
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`
  const path = withSlash.replace(/\/+$/u, '')
  if (path === '' || path === '/' || /[?#\s]/u.test(path) || path.includes('//')) return undefined
  return path
}

/**
 * @param {string} value
 * @returns {string}
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/**
 * @param {EndpointName} endpoint
 * @param {string} template
 * @returns {boolean}
 */
function validateTemplate(endpoint, template) {
  const allowed = ENDPOINTS[endpoint]
  const tokens = [...template.matchAll(TOKEN)].map(match => match[0].slice(1, -1))
  const expected = new Set(allowed)
  if (tokens.some(token => !expected.has(token))) return false
  for (const name of allowed) {
    if (!tokens.includes(name)) return false
  }
  if (new Set(tokens).size !== tokens.length) return false
  if (tokens.length > 0) {
    const firstToken = template.search(HAS_TOKEN)
    const prefix = template.slice(0, firstToken).replace(/\/+$/u, '')
    if (prefix === '' || prefix === '/') return false
  }
  return true
}

/**
 * @param {string} prefix
 * @param {EndpointName} endpoint
 * @returns {string}
 */
function templateFor(prefix, endpoint) {
  return `${normalizePrefix(prefix, DEFAULT_PREFIX)}${SUFFIXES[endpoint]}`
}

/**
 * The default full path table derived from one base prefix.
 * @param {string} [prefix]
 * @returns {Readonly<Record<EndpointName, string>>}
 */
function defaults(prefix = DEFAULT_PREFIX) {
  const base = normalizePrefix(prefix, DEFAULT_PREFIX)
  const paths = /** @type {Record<EndpointName, string>} */ ({})
  for (const endpoint of /** @type {EndpointName[]} */ (Object.keys(ENDPOINTS))) {
    paths[endpoint] = templateFor(base, endpoint)
  }
  return Object.freeze(paths)
}

/**
 * Merge optional per-endpoint overrides over the defaults.
 * @param {unknown} raw
 * @param {string} [prefix]
 * @param {string[]} [errors]
 * @param {string} [label]
 * @returns {Readonly<Record<EndpointName, string>>}
 */
function normalizePaths(raw, prefix = DEFAULT_PREFIX, errors, label = 'paths') {
  const paths = { ...defaults(prefix) }
  if (raw === undefined || raw === null) return Object.freeze(paths)
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    errors?.push(`${label} 必须是对象（键为端点名，值为路径模板）`)
    return Object.freeze(paths)
  }
  for (const [endpoint, value] of Object.entries(raw)) {
    if (!Object.hasOwn(ENDPOINTS, endpoint)) {
      errors?.push(`${label} 包含未知端点 "${endpoint}"`)
      continue
    }
    const name = /** @type {EndpointName} */ (endpoint)
    const path = normalizePath(value)
    if (path === undefined || !validateTemplate(name, path)) {
      errors?.push(
        `${label}.${endpoint} 路径无效：需要以 / 开头且包含占位符 `
        + `${ENDPOINTS[name].length === 0 ? '（无）' : ENDPOINTS[name].map(parameter => `{${parameter}}`).join('、')}`,
      )
      continue
    }
    paths[name] = path
  }
  return Object.freeze(paths)
}

/**
 * Fill an endpoint template for one call.
 * @param {string} template
 * @param {EndpointParams} [params]
 * @returns {string}
 */
function fill(template, params = {}) {
  return template.replace(TOKEN, token => {
    const name = token.slice(1, -1)
    if (!Object.hasOwn(params, name)) throw new Error(`端点路径缺少参数 ${name}`)
    // Keep `:` readable for digests and commission ids while escaping separators.
    return encodeURIComponent(String(params[name])).replace(/%3A/giu, ':')
  })
}

/**
 * Full endpoint path for a client node, falling back to its base prefix.
 * @param {unknown} node
 * @param {EndpointName} endpoint
 * @param {EndpointParams} [params]
 * @returns {string}
 */
function clientRoute(node, endpoint, params = {}) {
  const target = /** @type {{ path?: string, paths?: Record<string, string> } | undefined} */ (node)
  const template = target?.paths?.[endpoint]
    ?? defaults(target?.path ?? DEFAULT_PREFIX)[endpoint]
  return fill(template, params)
}

/**
 * Build one literal template matcher.
 * @param {string} template
 * @returns {{ regex: RegExp, names: string[] }}
 */
function compile(template) {
  const parts = template.split(TOKEN_PARTS)
  let pattern = ''
  const names = []
  for (const part of parts) {
    if (part.startsWith('{') && part.endsWith('}')) {
      pattern += '([^/]+)'
      names.push(part.slice(1, -1))
    } else {
      pattern += escapeRegExp(part)
    }
  }
  return { regex: new RegExp(`^${pattern}$`, 'u'), names }
}

/**
 * Find the endpoint whose template matches one request pathname. Static paths
 * are tried before templates with placeholders.
 * @param {Record<string, string> | undefined} paths
 * @param {string} pathname
 * @returns {EndpointMatch | undefined}
 */
function match(paths, pathname) {
  /** @type {Array<{ endpoint: EndpointName, template: string }>} */
  const entries = /** @type {EndpointName[]} */ (Object.keys(ENDPOINTS))
    .map(endpoint => ({ endpoint, template: paths?.[endpoint] ?? defaults()[endpoint] }))
  entries.sort((left, right) => Number(HAS_TOKEN.test(left.template)) - Number(HAS_TOKEN.test(right.template)))
  for (const { endpoint, template } of entries) {
    if (HAS_TOKEN.test(template)) continue
    if (template !== pathname) continue
    return { endpoint, params: {} }
  }
  for (const { endpoint, template } of entries) {
    if (!HAS_TOKEN.test(template)) continue
    const { regex, names } = compile(template)
    const hit = regex.exec(pathname)
    if (hit === null) continue
    /** @type {EndpointParams} */
    const params = {}
    let valid = true
    for (let index = 0; index < names.length; index += 1) {
      try {
        params[names[index]] = decodeURIComponent(hit[index + 1])
      } catch {
        valid = false
        break
      }
    }
    if (valid) return { endpoint, params }
  }
  return undefined
}

/**
 * Host web-server route registrations needed for one path table.
 * @param {Record<string, string> | undefined} paths
 * @returns {RouteRegistration[]}
 */
function routeRegistrations(paths) {
  /** @type {Map<string, RouteRegistration>} */
  const registrations = new Map()
  for (const endpoint of /** @type {EndpointName[]} */ (Object.keys(ENDPOINTS))) {
    const template = paths?.[endpoint] ?? defaults()[endpoint]
    const firstToken = template.search(HAS_TOKEN)
    if (firstToken === -1) {
      registrations.set(`exact\u0000${template}`, { kind: 'exact', path: template })
      continue
    }
    const prefix = template.slice(0, firstToken).replace(/\/+$/u, '')
    if (prefix === '' || prefix === '/') continue
    registrations.set(`prefix\u0000${prefix}`, { kind: 'prefix', path: prefix })
  }
  return [...registrations.values()]
}

export const endpoints = Object.freeze({
  DEFAULT_PREFIX,
  ENDPOINTS,
  normalizePrefix,
  defaults,
  normalizePaths,
  fill,
  clientRoute,
  match,
  routeRegistrations,
})
