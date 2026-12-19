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

import { fileRefs } from './files.js'
import { common } from './common.js'

/** @typedef {import('../../types/domain.js').RemoteErrorCode} RemoteErrorCode */
/** @typedef {import('../../types/domain.js').GuildArtifact} GuildArtifact */
/** @typedef {import('../../types/domain.js').FileRef} FileRef */
/** @typedef {import('../../types/domain.js').WorkspaceDiscoveryRow} WorkspaceDiscoveryRow */
/** @typedef {import('../../types/domain.js').RemoteInfo} RemoteInfo */
/** @typedef {'unauthorized' | 'not-found' | 'conflict' | 'protocol' | 'not-configured'} TerminalRemoteCode */

/** Version of the request/response contract. A mismatch fails loudly. */
const PROTOCOL_VERSION = 1

/** Default route prefix a direct p2p peer registers on its web server. */
const DEFAULT_CONTROL_PATH = '/guild/v1'

/** Default route prefix configured for a Guild Server implementation. */
const DEFAULT_GUILD_SERVER_PATH = '/guild-remote/v1'

/**
 * Error codes a caller can branch on.
 * @type {readonly RemoteErrorCode[]}
 */
const REMOTE_CODES = Object.freeze([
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
   *   code?: RemoteErrorCode,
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
    /** @type {RemoteErrorCode} */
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

/**
 * Codes that retrying cannot fix; a link stops and reports them at once.
 * @type {readonly TerminalRemoteCode[]}
 */
const TERMINAL_CODES = Object.freeze(['unauthorized', 'not-found', 'conflict', 'protocol', 'not-configured'])

/**
 * Whether a failure ends a peer link instead of being retried.
 * @param {unknown} error - caught failure.
 * @returns {error is RemoteNodeError & { code: TerminalRemoteCode }} true when the caller should stop reconnecting.
 */
function isTerminalRemoteError(error) {
  return error instanceof RemoteNodeError && TERMINAL_CODES.includes(/** @type {TerminalRemoteCode} */ (error.code))
}

/**
 * Directory basename that understands both POSIX and Windows separators.
 * @param {unknown} path - candidate path.
 * @returns {string} last segment, or an empty string.
 */
function basenameAny(path) {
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
function sameRemotePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const normalize = value => value.replace(/\\/gu, '/').replace(/\/+/gu, '/').replace(/\/$/u, '').toLowerCase()
  return normalize(left) === normalize(right) && left.length > 0
}

/**
 * Every workspace matching one selector at the first non-empty precedence tier.
 * The tiers are routing id (when the transport carries one), id, title, directory
 * basename, then absolute path. Returning all matches at the winning tier lets a
 * caller fail closed instead of silently taking the first duplicate.
 * @param {ReadonlyArray<WorkspaceDiscoveryRow>} list - candidate workspaces.
 * @param {unknown} input - raw selector.
 * @returns {WorkspaceDiscoveryRow[]} matching workspaces, empty when nothing matches.
 */
function matchWorkspaceCandidates(list, input) {
  const raw = String(input ?? '').trim()
  if (raw.length === 0) return []
  const lower = raw.toLowerCase()
  const byRoutingId = list.filter(workspace =>
    typeof workspace.routingId === 'string' && workspace.routingId === raw)
  if (byRoutingId.length > 0) return byRoutingId
  const byId = list.filter(workspace => String(workspace.id) === raw)
  if (byId.length > 0) return byId
  const byTitle = list.filter(workspace => String(workspace.title ?? '').toLowerCase() === lower)
  if (byTitle.length > 0) return byTitle
  const byBase = list.filter(workspace => basenameAny(workspace.path).toLowerCase() === lower)
  if (byBase.length > 0) return byBase
  return list.filter(workspace => sameRemotePath(workspace.path, raw))
}

/**
 * Match one workspace by id, title, directory basename, or absolute path.
 * @param {ReadonlyArray<WorkspaceDiscoveryRow>} list - candidate workspaces.
 * @param {unknown} input - raw selector.
 * @returns {WorkspaceDiscoveryRow | undefined} the first matching workspace.
 */
function matchWorkspaceIn(list, input) {
  return matchWorkspaceCandidates(list, input)[0]
}

/**
 * Normalize a route prefix: starts with `/`, no trailing `/`.
 * @param {unknown} value - raw prefix.
 * @param {string} fallback - default prefix.
 * @returns {string} normalized prefix.
 */
function normalizeRoutePath(value, fallback) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw.length === 0) return fallback
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`
  return withSlash.replace(/\/+$/u, '') || fallback
}

/**
 * One human-readable line describing a normalized artifact.
 * @param {GuildArtifact} artifact - normalized artifact.
 * @returns {string}
 */
function artifactLine(artifact) {
  const details = []
  if (artifact.description !== undefined) details.push(artifact.description)
  if (artifact.isDirectory === true) details.push('目录')
  if (artifact.exists === false) details.push('不存在')
  else if (artifact.exists === true) details.push('存在')
  const size = common.formatBytes(artifact.bytes)
  if (size !== undefined) details.push(size)
  return `${artifact.path}${details.length === 0 ? '' : `（${details.join('，')}）`}`
}

/**
 * Normalize one artifact record coming from a peer or from `guild_report`.
 * The returned object carries its rendered `artifactLine` property.
 * @param {unknown} value - raw artifact.
 * @returns {GuildArtifact | undefined}
 */
function normalizeArtifact(value) {
  if (value === null || typeof value !== 'object') return undefined
  const raw = /** @type {Record<string, unknown>} */ (value)
  const path = typeof raw.path === 'string' ? raw.path.trim() : ''
  if (path === '') return undefined
  /** @type {GuildArtifact} */
  const artifact = { path }
  if (typeof raw.description === 'string' && raw.description.trim() !== '') {
    artifact.description = raw.description.trim()
  }
  if (typeof raw.exists === 'boolean') artifact.exists = raw.exists
  if (typeof raw.bytes === 'number' && Number.isSafeInteger(raw.bytes) && raw.bytes >= 0) artifact.bytes = raw.bytes
  if (typeof raw.isDirectory === 'boolean') artifact.isDirectory = raw.isDirectory
  artifact.artifactLine = artifactLine(artifact)
  return artifact
}

/**
 * Normalize the `client` block of a publish request: the original commissionClient,
 * used for display and receive policy on the target. It is never an
 * authentication credential; `X-Guild-Node` remains the authenticated peer.
 * @param {unknown} value - raw `client` object.
 * @returns {NonNullable<RemoteInfo['client']> | undefined}
 */
function normalizeClientInfo(value) {
  if (value === null || typeof value !== 'object') return undefined
  const raw = /** @type {Record<string, unknown>} */ (value)
  /** @type {NonNullable<RemoteInfo['client']>} */
  const client = {}
  for (const [field, key] of [
    ['nodeId', 'nodeId'],
    ['nodeName', 'nodeName'],
    ['description', 'description'],
    ['sessionId', 'sessionId'],
    ['title', 'title'],
  ]) {
    const text = common.textOf(raw[field], true)
    if (text !== undefined) client[key] = text
  }
  return Object.keys(client).length === 0 ? undefined : client
}

/**
 * Normalize the `guild` block of a publish request: the Guild Server (Guild Server) that
 * forwarded it. Its `nodeId` is report attribution metadata; authentication still
 * comes only from `X-Guild-Node`.
 * @param {unknown} value - raw `guild` object.
 * @returns {NonNullable<RemoteInfo['guild']> | undefined}
 */
function normalizeGuildInfo(value) {
  if (value === null || typeof value !== 'object') return undefined
  const raw = /** @type {Record<string, unknown>} */ (value)
  /** @type {NonNullable<RemoteInfo['guild']>} */
  const guild = {}
  for (const [field, key] of [
    ['nodeId', 'nodeId'],
    ['nodeName', 'nodeName'],
    ['description', 'description'],
    ['publicKey', 'publicKey'],
    ['fingerprint', 'fingerprint'],
  ]) {
    const text = common.textOf(raw[field], true)
    if (text !== undefined) guild[key] = text
  }
  return Object.keys(guild).length === 0 ? undefined : guild
}


/**
 * Normalize one file reference list from a peer request. The receiver resolves
 * bytes from `location` through the registered protocol; `extra` is never
 * interpreted here.
 * @param {unknown} values - raw `files` array.
 * @param {number} [limit] - maximum entries; callers pass the local
 *   `receiver.maxFilesPerSet` (plus one when they need to detect an oversized
 *   set). No built-in cap is applied when omitted.
 * @returns {FileRef[]}
 */
function normalizeFiles(values, limit = Number.POSITIVE_INFINITY) {
  return fileRefs.normalizeFileRefs(values, limit)
}

/**
 * Normalize a list of artifacts, dropping malformed entries and duplicates.
 * @param {unknown} values - raw array.
 * @param {number} [limit] - maximum entries.
 * @returns {GuildArtifact[]} normalized artifacts.
 */
function normalizeArtifacts(values, limit = 50) {
  if (!Array.isArray(values)) return []
  const seen = new Set()
  /** @type {GuildArtifact[]} */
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

/** Public helpers and constants for this module. */
export const protocol = Object.freeze({
  PROTOCOL_VERSION,
  DEFAULT_CONTROL_PATH,
  DEFAULT_GUILD_SERVER_PATH,
  REMOTE_CODES,
  TERMINAL_CODES,
  isTerminalRemoteError,
  basenameAny,
  sameRemotePath,
  matchWorkspaceCandidates,
  matchWorkspaceIn,
  normalizeRoutePath,
  normalizeArtifact,
  normalizeClientInfo,
  normalizeGuildInfo,
  normalizeFiles,
  normalizeArtifacts,
})
