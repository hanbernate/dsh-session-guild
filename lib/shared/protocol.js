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
 * Outcomes one `guild_report` / report event may carry. `ask` and `accepted`
 * are in-round events; `declined` and `completed` are terminal for the round.
 * @type {readonly string[]}
 */
const REPORT_OUTCOMES = Object.freeze(['ask', 'accepted', 'declined', 'completed'])

/**
 * How the model chose a remote target. The plugin cannot verify this; the
 * `guild-workflow` skill constrains when each value is written.
 * @type {readonly string[]}
 */
const ROUTING_SOURCES = Object.freeze(['user_selected', 'model_inferred'])

const ISO_UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u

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
 * One human-readable line for an artifact pointer. The name and size come
 * from the referenced file; the artifact itself only adds its label.
 * @param {GuildArtifact} artifact - normalized artifact pointer.
 * @param {import('../../types/domain.js').FileRef | { name?: string, bytes?: number } | undefined} file - referenced file.
 * @returns {string}
 */
function artifactLine(artifact, file) {
  const name = typeof file?.name === 'string' && file.name !== '' ? file.name : `文件 #${String(artifact.file)}`
  const details = []
  if (artifact.description !== undefined) details.push(artifact.description)
  const size = common.formatBytes(file?.bytes)
  if (size !== undefined) details.push(size)
  return `${name}${details.length === 0 ? '' : `（${details.join('，')}）`}`
}

/**
 * Normalize one artifact record coming from a peer or from `guild_report`.
 * An artifact points at one entry of the same report's `files` array.
 * @param {unknown} value - raw artifact.
 * @returns {GuildArtifact | undefined}
 */
function normalizeArtifact(value) {
  if (value === null || typeof value !== 'object') return undefined
  const raw = /** @type {Record<string, unknown>} */ (value)
  const file = raw.file
  if (typeof file !== 'number' || !Number.isSafeInteger(file) || file < 0) return undefined
  /** @type {GuildArtifact} */
  const artifact = { file }
  if (typeof raw.description === 'string' && raw.description.trim() !== '') {
    artifact.description = raw.description.trim()
  }
  return artifact
}

/**
 * Normalize a `guild_report` artifact request: the model names a produced
 * file by path; the report layer links it to the transport file it becomes.
 * @param {unknown} values - raw `artifacts` array.
 * @param {number} [limit] - maximum entries.
 * @returns {Array<{ path: string, description?: string }>} normalized requests.
 */
function normalizeArtifactRequests(values, limit = 50) {
  if (!Array.isArray(values)) return []
  const seen = new Set()
  /** @type {Array<{ path: string, description?: string }>} */
  const result = []
  for (const value of values) {
    if (value === null || typeof value !== 'object') continue
    const raw = /** @type {Record<string, unknown>} */ (value)
    const path = typeof raw.path === 'string' ? raw.path.trim() : ''
    if (path === '' || seen.has(path)) continue
    seen.add(path)
    /** @type {{ path: string, description?: string }} */
    const request = { path }
    if (typeof raw.description === 'string' && raw.description.trim() !== '') {
      request.description = raw.description.trim()
    }
    result.push(request)
    if (result.length >= limit) break
  }
  return result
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
 * Normalize one report outcome (`ask`, `accepted`, `declined`, `completed`).
 * @param {unknown} value - raw outcome/status.
 * @returns {'ask' | 'accepted' | 'declined' | 'completed' | undefined}
 */
function normalizeReportOutcome(value) {
  return typeof value === 'string' && REPORT_OUTCOMES.includes(value)
    ? /** @type {'ask' | 'accepted' | 'declined' | 'completed'} */ (value)
    : undefined
}

/**
 * Whether a value is a UTC ISO-8601 timestamp (for `descriptionUpdatedAt` /
 * `workspaceDescriptionUpdatedAt`).
 * @param {unknown} value - candidate timestamp.
 * @returns {boolean}
 */
function isUtcTimestamp(value) {
  return typeof value === 'string' && ISO_UTC_TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value))
}

/**
 * Normalize the `routing` block of a remote publish request/record:
 * `{ reason, source }`. A remote publish requires a non-empty reason;
 * `source` defaults to `model_inferred`. There is no deterministic rule or
 * `confirmedByUser` flag.
 * @param {unknown} value - raw routing block.
 * @param {{ required?: boolean }} [options] - whether a routing block is required.
 * @returns {{ reason: string, source: 'user_selected' | 'model_inferred' } | undefined}
 */
function normalizeRouting(value, options = {}) {
  const required = options.required === true
  if (value === undefined || value === null) {
    if (required) throw new Error('routing 必填：需要 routing.reason 说明为什么投递到该用户机/工作区')
    return undefined
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('routing 必须是对象 { reason, source }')
  }
  const raw = /** @type {Record<string, unknown>} */ (value)
  const reason = typeof raw.reason === 'string' ? raw.reason.trim() : ''
  if (reason === '') {
    if (required) throw new Error('routing.reason 必填：说明为什么投递到该用户机/工作区')
    if (raw.source === undefined) return undefined
    throw new Error('routing.reason 必需')
  }
  const rawSource = raw.source === undefined || raw.source === null || raw.source === ''
    ? 'model_inferred'
    : raw.source
  if (typeof rawSource !== 'string' || !ROUTING_SOURCES.includes(rawSource)) {
    throw new Error(`routing.source 只能是 ${ROUTING_SOURCES.join(' 或 ')}（收到 ${JSON.stringify(rawSource)}）`)
  }
  return {
    reason,
    source: /** @type {'user_selected' | 'model_inferred'} */ (rawSource),
  }
}

/**
 * Extract the `routing` block from `guild_publish_commission` arguments
 * (`routingReason` / `routingSource`).
 * @param {unknown} args - publish arguments.
 * @param {{ required?: boolean }} [options] - whether routing is required.
 * @returns {{ reason: string, source: 'user_selected' | 'model_inferred' } | undefined}
 */
function routingFromArgs(args, options = {}) {
  const input = args !== null && typeof args === 'object' && !Array.isArray(args)
    ? /** @type {Record<string, unknown>} */ (args)
    : {}
  const hasRouting = input.routingReason !== undefined || input.routingSource !== undefined
  if (!hasRouting) {
    if (options.required === true) {
      throw new Error('远端发布必须提供 routingReason 与 routingSource，说明为什么投递到该用户机/工作区以及目标如何选定')
    }
    return undefined
  }
  return normalizeRouting({
    reason: input.routingReason,
    ...(input.routingSource === undefined ? {} : { source: input.routingSource }),
  }, { required: options.required === true })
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
  // Guild Server query rows serialize file references as content descriptors
  // (`{ name, bytes, digest }`); convert them to the shared FileRef envelope
  // so artifacts pointing at them can resolve from a query-only reconcile.
  const converted = Array.isArray(values)
    ? values.map(value => {
        if (common.isObject(value) && value.location === undefined && typeof value.digest === 'string') {
          const digest = value.digest
          const bytes = common.byteCountOf(value.bytes)
          return {
            ...(typeof value.name === 'string' ? { name: value.name } : {}),
            ...(bytes === undefined ? {} : { bytes }),
            sha256: digest,
            location: { protocol: fileRefs.FILE_PROTOCOL.guildServer, extra: { digest } },
          }
        }
        return value
      })
    : values
  return fileRefs.normalizeFileRefs(converted, limit)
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
    if (artifact === undefined || seen.has(artifact.file)) continue
    seen.add(artifact.file)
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
  REPORT_OUTCOMES,
  ROUTING_SOURCES,
  REMOTE_CODES,
  TERMINAL_CODES,
  isTerminalRemoteError,
  normalizeReportOutcome,
  isUtcTimestamp,
  normalizeRouting,
  routingFromArgs,
  basenameAny,
  sameRemotePath,
  matchWorkspaceCandidates,
  matchWorkspaceIn,
  normalizeRoutePath,
  artifactLine,
  normalizeArtifact,
  normalizeArtifactRequests,
  normalizeClientInfo,
  normalizeGuildInfo,
  normalizeFiles,
  normalizeArtifacts,
})
