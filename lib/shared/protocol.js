/**
 * Wire vocabulary shared by the two sides of a guild peer: one DSH instance
 * (the publisher) publishes to another DSH instance (the peer), which creates
 * an ordinary Session in its own GUI and reports the summary back.
 *
 * The transport is one authenticated HTTP receiver route on the peer's existing
 * `ctx.webServer` plus a server-sent event stream the publisher opens. The peer
 * never opens a connection back to the publisher, so a one-sided peer
 * configuration (only the publisher knows the peer) is enough: the publisher
 * only needs outbound reachability, and the open event stream is the return
 * path for reports.
 *
 * This file holds only values and pure helpers: paths, the protocol version,
 * the error class, and the small normalizers both faces must agree on.
 * @module dsh-session-guild/lib/shared/protocol
 */

/** Version of the request/response contract. A mismatch fails loudly. */
export const PROTOCOL_VERSION = 1

/** Default route prefix a peer registers on its web server. */
export const DEFAULT_CONTROL_PATH = '/guild-remote/v1'

/** Error codes a caller can branch on. */
export const REMOTE_CODES = Object.freeze([
  /** No TCP/TLS connection, DNS failure, or connection reset. */
  'unreachable',
  /** The request did not finish inside the configured timeout. */
  'timeout',
  /** HTTP 401/403, or an explicitly rejected token. */
  'unauthorized',
  /** HTTP 404: the peer or the commission is not there. */
  'not-found',
  /** HTTP 409: an idempotency/ledger conflict, an archived session, or a missing blob. */
  'conflict',
  /** HTTP 4xx other than the above. */
  'request',
  /** HTTP 5xx. */
  'server',
  /** The peer answered with an incompatible protocol version or shape. */
  'protocol',
  /** A configured peer disappeared from the profile, or has no address. */
  'not-configured',
])

/**
 * One remote failure with the peer it concerns and a machine-readable code.
 * The message is written for the model: it names the peer, the URL, and what
 * to check, so a failure never surfaces as a bare `fetch failed`.
 */
export class RemoteNodeError extends Error {
  /**
   * @param {string} message - model-facing description.
   * @param {{
   *   code?: string,
   *   status?: number,
   *   peer?: string,
   *   url?: string,
   *   wireCode?: string,
   *   traceId?: string,
   *   cause?: unknown,
   * }} [details]
   */
  constructor(message, details = {}) {
    super(message)
    this.name = 'RemoteNodeError'
    this.code = details.code ?? 'request'
    this.status = details.status
    this.peer = details.peer
    this.url = details.url
    /** Stable code from the server envelope, when the response carried one. */
    this.wireCode = details.wireCode
    /** Correlation id from the server envelope, for logs and reports. */
    this.traceId = details.traceId
    if (details.cause !== undefined) this.cause = details.cause
  }
}

/** Codes that retrying cannot fix; a link stops and reports them at once. */
export const TERMINAL_CODES = Object.freeze(['unauthorized', 'not-found', 'conflict', 'protocol', 'not-configured'])

/**
 * Whether a failure ends a peer link instead of being retried.
 * @param {unknown} error - caught failure.
 * @returns {boolean} true when the caller should stop reconnecting.
 */
export function isTerminalRemoteError(error) {
  return error instanceof RemoteNodeError && TERMINAL_CODES.includes(error.code)
}

/**
 * Directory basename that understands both POSIX and Windows separators.
 * @param {unknown} path - candidate path.
 * @returns {string} last segment, or an empty string.
 */
export function basenameAny(path) {
  if (typeof path !== 'string') return ''
  const trimmed = path.replace(/[\\/]+$/u, '')
  const at = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return at < 0 ? trimmed : trimmed.slice(at + 1)
}

/**
 * Compare two paths from possibly different operating systems.
 * @param {unknown} left - first path.
 * @param {unknown} right - second path.
 * @returns {boolean} whether they name the same location.
 */
export function sameRemotePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const normalize = value => value.replace(/\\/gu, '/').replace(/\/+/gu, '/').replace(/\/$/u, '').toLowerCase()
  return normalize(left) === normalize(right) && left.length > 0
}

/**
 * Match one workspace by id, title, directory basename, or absolute path.
 * @param {ReadonlyArray<{ id?: unknown, title?: unknown, path?: unknown }>} list - candidate workspaces.
 * @param {unknown} input - raw selector.
 * @returns {object | undefined} the matching workspace.
 */
export function matchWorkspaceIn(list, input) {
  const raw = String(input ?? '').trim()
  if (raw.length === 0) return undefined
  const lower = raw.toLowerCase()
  const byId = list.find(workspace => String(workspace.id) === raw)
  if (byId !== undefined) return byId
  const byTitle = list.find(workspace => String(workspace.title ?? '').toLowerCase() === lower)
  if (byTitle !== undefined) return byTitle
  const byBase = list.find(workspace => basenameAny(workspace.path).toLowerCase() === lower)
  if (byBase !== undefined) return byBase
  return list.find(workspace => sameRemotePath(workspace.path, raw))
}

/**
 * Positive integer or a fallback, shared by config normalization.
 * @param {unknown} value - raw value.
 * @param {number} fallback - default.
 * @returns {number} a positive integer.
 */
export function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

/**
 * Normalize a route prefix: starts with `/`, no trailing `/`.
 * @param {unknown} value - raw prefix.
 * @param {string} fallback - default prefix.
 * @returns {string} normalized prefix.
 */
export function normalizeRoutePath(value, fallback) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw.length === 0) return fallback
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`
  return withSlash.replace(/\/+$/u, '') || fallback
}

/** Human byte size for an artifact line. */
function artifactBytesText(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) return undefined
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = units[0]
  for (let index = 1; index < units.length && value >= 1024; index += 1) {
    value /= 1024
    unit = units[index]
  }
  return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${unit}`
}

/** One human-readable line describing a normalized artifact. */
function artifactLine(artifact) {
  const details = []
  if (artifact.description !== undefined) details.push(artifact.description)
  if (artifact.isDirectory === true) details.push('目录')
  if (artifact.exists === false) details.push('不存在')
  else if (artifact.exists === true) details.push('存在')
  const size = artifactBytesText(artifact.bytes)
  if (size !== undefined) details.push(size)
  return `${artifact.path}${details.length === 0 ? '' : `（${details.join('，')}）`}`
}

/**
 * Normalize one artifact record coming from a peer or from `guild_report`.
 * The returned object carries its rendered `artifactLine` property.
 * @param {unknown} value - raw artifact.
 * @returns {{ path: string, description?: string, exists?: boolean, bytes?: number, isDirectory?: boolean, artifactLine: string } | undefined}
 */
export function normalizeArtifact(value) {
  if (value === null || typeof value !== 'object') return undefined
  const path = typeof value.path === 'string' ? value.path.trim() : ''
  if (path === '') return undefined
  const artifact = { path }
  if (typeof value.description === 'string' && value.description.trim() !== '') {
    artifact.description = value.description.trim()
  }
  if (typeof value.exists === 'boolean') artifact.exists = value.exists
  if (Number.isSafeInteger(value.bytes) && value.bytes >= 0) artifact.bytes = value.bytes
  if (typeof value.isDirectory === 'boolean') artifact.isDirectory = value.isDirectory
  artifact.artifactLine = artifactLine(artifact)
  return artifact
}

/** Trimmed non-empty string, or undefined. */
function textOf(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * Normalize the `client` block of a publish request: the original commissionClient,
 * used for display and receive policy on the target. It is never an
 * authentication credential; `X-Guild-Node` remains the authenticated peer.
 * @param {unknown} value - raw `client` object.
 * @returns {{ nodeId?: string, nodeName?: string, description?: string, sessionId?: string, title?: string } | undefined}
 */
export function normalizeClientInfo(value) {
  if (value === null || typeof value !== 'object') return undefined
  const client = {}
  for (const [field, key] of [
    ['nodeId', 'nodeId'],
    ['nodeName', 'nodeName'],
    ['description', 'description'],
    ['sessionId', 'sessionId'],
    ['title', 'title'],
  ]) {
    const text = textOf(value[field])
    if (text !== undefined) client[key] = text
  }
  return Object.keys(client).length === 0 ? undefined : client
}

/**
 * Normalize the `guild` block of a publish request: the Guild Server (Guild Server) that
 * forwarded it. Its `nodeId` names the peer/blob namespace that will fetch the
 * report files; authentication still comes only from `X-Guild-Node`.
 * @param {unknown} value - raw `guild` object.
 * @returns {{ nodeId?: string, nodeName?: string, description?: string, publicKey?: string, fingerprint?: string } | undefined}
 */
export function normalizeGuildInfo(value) {
  if (value === null || typeof value !== 'object') return undefined
  const guild = {}
  for (const [field, key] of [
    ['nodeId', 'nodeId'],
    ['nodeName', 'nodeName'],
    ['description', 'description'],
    ['publicKey', 'publicKey'],
    ['fingerprint', 'fingerprint'],
  ]) {
    const text = textOf(value[field])
    if (text !== undefined) guild[key] = text
  }
  return Object.keys(guild).length === 0 ? undefined : guild
}


/**
 * Normalize one file descriptor list from a peer request. Bytes are not part of
 * the descriptor; the receiver resolves them from its blob store by digest.
 * @param {unknown} values - raw `files` array.
 * @param {number} [limit] - maximum entries; callers pass the local
 *   `receiver.maxFilesPerSet` (plus one when they need to detect an oversized
 *   set). No built-in cap is applied when omitted.
 * @returns {Array<{ digest: string, name: string, bytes: number }>}
 */
export function normalizeFiles(values, limit = Number.POSITIVE_INFINITY) {
  if (!Array.isArray(values)) return []
  const result = []
  const seen = new Set()
  for (const value of values) {
    if (value === null || typeof value !== 'object') continue
    const digest = typeof value.digest === 'string' ? value.digest : ''
    const name = typeof value.name === 'string' ? value.name.trim() : ''
    const bytes = value.bytes
    if (!/^sha256:[a-f0-9]{64}$/u.test(digest) || name === '' || !Number.isSafeInteger(bytes) || bytes < 0) continue
    if (seen.has(digest)) continue
    seen.add(digest)
    result.push({ digest, name, bytes })
    if (result.length >= limit) break
  }
  return result
}

/**
 * Normalize a list of artifacts, dropping malformed entries and duplicates.
 * @param {unknown} values - raw array.
 * @param {number} [limit] - maximum entries.
 * @returns {Array<ReturnType<typeof normalizeArtifact>>} normalized artifacts.
 */
export function normalizeArtifacts(values, limit = 50) {
  if (!Array.isArray(values)) return []
  const seen = new Set()
  const result = []
  for (const value of values) {
    const artifact = normalizeArtifact(value)
    if (artifact === undefined || seen.has(artifact.path)) continue
    seen.add(artifact.path)
    result.push(artifact)
    if (result.length >= limit) break
  }
  return result
}
