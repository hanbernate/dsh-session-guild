/**
 * Row configuration for dsh-session-guild.
 *
 * The plugin declares no Cordis `Config` schema, so every value is normalized
 * here. Quest and report lengths have no plugin-side cap; the model decides how
 * long they need to be.
 *
 * Two sides of one feature live in the same row:
 * - `peers` is the initiator side: each entry names a remote DSH instance.
 * - `control` is the receiver side: it enables the authenticated control route
 *   and declares which tokens, workspaces, and permission presets peers may use.
 * A deployment may configure either, both, or neither.
 * @module dsh-session-guild/lib/config
 */

import { isIP } from 'node:net'
import { hostname } from 'node:os'
import {
  DEFAULT_CONTROL_PATH,
  normalizeRoutePath,
  positiveInteger,
} from './remote/protocol.js'

export const DEFAULTS = Object.freeze({
  /**
   * Preset key for the contractor session. Read-only by default: the contractor confirms
   * the design first and the user escalates it from that session. Set `null`
   * explicitly to inherit the caller's permission instead. A remote peer never
   * inherits the initiator's permission: an omitted `permission` uses the
   * peer's own default, and `null` on the peer falls back to read-only.
   */
  defaultPermissionPreset: 'read-only',
  /**
   * UTF-8 byte budget for the contractor Session title. DSH enforces its own
   * `session-title` `maxTitleBytes` (80 in the shipped profile) on anything it
   * accepts; fitting here first lets the quest title survive instead of the
   * attribution tail being cut mid-character. Keep it at or below the
   * deployment's own limit.
   */
  titleMaxBytes: 80,
  /**
   * How a contractor's report reaches the client session.
   * - `auto` (default): a background job carries the report when the host
   *   exposes `jobs`; otherwise the legacy prompt delivery is used.
   * - `job`: always use the background job; publishing fails when the host
   *   cannot register one (a remote quest degrades to collect-only instead of
   *   failing, because the peer already accepted it).
   * - `prompt`: legacy behaviour — the report is admitted as a user message
   *   through `sessionController.prompt`, which opens a turn on the client.
   * Remote quests always report through the push/reconcile path; the job is
   * only the client-side notification carrier.
   */
  reportDelivery: 'auto',
  /** Ask the user before creating the contractor session. */
  requireApproval: false,
  /** Ask the user before every append message. */
  approveAppend: false,
  /** Remote DSH instances this session may publish to. */
  peers: Object.freeze([]),
  /** Receiver-side control route. Disabled unless a token is configured. */
  control: Object.freeze({ enabled: false }),
})

/** Default dedicated listener port: the DSH web default. */
export const DEFAULT_CONTROL_PORT = 3080

/** Per-peer network defaults. */
const PEER_DEFAULTS = Object.freeze({
  path: DEFAULT_CONTROL_PATH,
  timeoutMs: 15000,
  connectTimeoutMs: 10000,
  idleTimeoutMs: 60000,
  reconnectMinMs: 1000,
  reconnectMaxMs: 30000,
  autoConnect: true,
  insecure: false,
})

/** One peer id: file/config friendly, no separator that a workspace ref uses. */
const PEER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u

/**
 * Merge raw row config over the defaults and validate every value.
 * @param {Record<string, unknown> | undefined} raw - Config from the profile patch.
 * @returns {typeof DEFAULTS & Record<string, unknown>} Normalized settings.
 */
export function normalizeConfig(raw) {
  const merged = { ...DEFAULTS, ...(raw ?? {}) }
  const peers = normalizePeers(merged.peers)
  const control = normalizeControl(merged.control, peers.items)
  return {
    ...merged,
    titleMaxBytes: positiveInteger(merged.titleMaxBytes, DEFAULTS.titleMaxBytes),
    reportDelivery: deliveryMode(merged.reportDelivery),
    peers: peers.items,
    peersErrors: peers.errors,
    control: control.value,
    controlErrors: control.errors,
  }
}

/** Accept only the three documented delivery modes; anything else is `auto`. */
function deliveryMode(value) {
  return value === 'job' || value === 'prompt' ? value : DEFAULTS.reportDelivery
}

/**
 * Normalize the initiator's peer list. An invalid entry is dropped with a
 * message instead of preventing the plugin (and the local tools) from loading.
 * @param {unknown} raw - configured peers.
 * @returns {{ items: object[], errors: string[] }} normalized peers and problems.
 */
function normalizePeers(raw) {
  const errors = []
  const items = []
  if (raw === undefined || raw === null) return { items, errors }
  if (!Array.isArray(raw)) return { items, errors: ['peers must be an array'] }
  const seen = new Set()
  for (const [index, entry] of raw.entries()) {
    if (entry === null || typeof entry !== 'object') {
      errors.push(`peers[${index}] is not an object`)
      continue
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (!PEER_ID.test(id)) {
      errors.push(`peers[${index}] has an invalid id "${String(entry.id ?? '')}" (use letters, digits, ".", "_", "-")`)
      continue
    }
    if (seen.has(id)) {
      errors.push(`peers[${index}] repeats id "${id}"`)
      continue
    }
    let url
    try {
      url = new URL(String(entry.url ?? '').trim())
    } catch {
      errors.push(`peers[${index}] (${id}) has an invalid url`)
      continue
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      errors.push(`peers[${index}] (${id}) must use http:// or https://`)
      continue
    }
    const token = typeof entry.token === 'string' ? entry.token.trim() : ''
    if (token === '') {
      errors.push(`peers[${index}] (${id}) has no identity token`)
      continue
    }
    if (token.length < 16) {
      errors.push(`peers[${index}] (${id}) identity token must be at least 16 characters`)
      continue
    }
    seen.add(id)
    const insecure = entry.insecure === true
    if (insecure) {
      errors.push(`peers[${index}] (${id}) sets insecure: true; TLS verification is disabled for this peer`)
    }
    items.push({
      id,
      name: typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name.trim() : id,
      url: `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/u, '')}`,
      token,
      path: normalizeRoutePath(entry.path, PEER_DEFAULTS.path),
      timeoutMs: positiveInteger(entry.timeoutMs, PEER_DEFAULTS.timeoutMs),
      connectTimeoutMs: positiveInteger(entry.connectTimeoutMs, PEER_DEFAULTS.connectTimeoutMs),
      idleTimeoutMs: positiveInteger(entry.idleTimeoutMs, PEER_DEFAULTS.idleTimeoutMs),
      reconnectMinMs: positiveInteger(entry.reconnectMinMs, PEER_DEFAULTS.reconnectMinMs),
      reconnectMaxMs: positiveInteger(entry.reconnectMaxMs, PEER_DEFAULTS.reconnectMaxMs),
      autoConnect: entry.autoConnect !== false,
      insecure,
      ...(typeof entry.caFile === 'string' && entry.caFile.trim() !== '' ? { caFile: entry.caFile.trim() } : {}),
    })
  }
  return { items, errors }
}

/**
 * Normalize the receiver-side control route.
 * @param {unknown} raw - configured control section.
 * @returns {{ value: object, errors: string[] }} normalized control and problems.
 */
function normalizeControl(raw, peerEntries = []) {
  const errors = []
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const enabled = source.enabled === true
  const ownToken = typeof source.token === 'string' ? source.token.trim() : ''
  const peers = normalizeControlPeers(source.peers, errors)
  const trustedPeers = mergeTrustedPeers(peers, peerEntries, errors)
  const nodeId = sanitizeNodeId(source.nodeId)
  const nodeName = typeof source.nodeName === 'string' && source.nodeName.trim() !== ''
    ? source.nodeName.trim()
    : nodeId

  // `control.token` is THIS node's identity token. It is presented on outbound
  // calls and is never accepted as an inbound credential; inbound callers must
  // match a trusted peer token below.
  if (ownToken === '') {
    if (enabled || peerEntries.length > 0) {
      errors.push('control.token is this node\'s identity token; set it to at least 16 characters so peers can verify this node')
    }
  } else if (ownToken.length < 16) {
    errors.push('control.token is this node\'s identity token; use at least 16 characters (outbound calls would be rejected)')
  }
  if (enabled && trustedPeers.length === 0) {
    errors.push('control.enabled requires at least one trusted peer token (control.peers[].token or a peers[] entry with a token)')
  }
  const token = ownToken.length >= 16 ? ownToken : ''
  const listen = normalizeListen(source.listen, errors)
  const auth = source.auth === undefined ? 'static' : String(source.auth)
  if (auth !== 'static') {
    errors.push(`control.auth "${auth}" is not implemented yet; only "static" is available (the DSH 0.2.3 provider stays a separate implementation)`)
  }
  const allowedPermissions = stringList(source.allowedPermissions, 'control.allowedPermissions', errors)
  const allowedWorkspaces = stringList(source.allowedWorkspaces, 'control.allowedWorkspaces', errors)
  const maxBodyBytes = positiveInteger(source.maxBodyBytes, 1024 * 1024)
  const maxArtifacts = positiveInteger(source.maxArtifacts, 50)
  const ledgerTtlMs = positiveInteger(source.ledgerTtlMs, 7 * 24 * 60 * 60 * 1000)
  const maxConcurrent = Number.isSafeInteger(source.maxConcurrent) && source.maxConcurrent >= 0
    ? source.maxConcurrent
    : 0
  const active = enabled
    && auth === 'static'
    && token.length >= 16
    && trustedPeers.length > 0

  return {
    value: {
      enabled: active,
      token,
      peers,
      trustedPeers,
      nodeId,
      nodeName,
      path: normalizeRoutePath(source.path, DEFAULT_CONTROL_PATH),
      ...(listen === undefined ? {} : { listen }),
      auth,
      allowedPermissions,
      allowedWorkspaces,
      maxBodyBytes: Math.max(1024, maxBodyBytes),
      maxArtifacts,
      ledgerTtlMs,
      maxConcurrent,
      ...(typeof source.ledgerFile === 'string' && source.ledgerFile.trim() !== ''
        ? { ledgerFile: source.ledgerFile.trim() }
        : {}),
    },
    errors,
  }
}

/**
 * Validate the optional dedicated listener. A configured listener makes the
 * plugin open its own HTTP(S) port instead of reusing `ctx.webServer`; that is
 * what lets a desktop host (whose own web server is loopback-only) accept
 * remote peers.
 */
function normalizeListen(raw, errors) {
  if (raw === undefined || raw === null || raw === false) return undefined
  if (raw === true) return { port: DEFAULT_CONTROL_PORT }
  if (typeof raw !== 'object') {
    errors.push('control.listen must be true or an object')
    return undefined
  }
  const host = typeof raw.host === 'string' ? raw.host.trim() : ''
  if (host !== '') {
    if (isIP(host) === 0) {
      errors.push('control.listen.host must be a concrete IPv4 or IPv6 address literal')
      return undefined
    }
    if (host === '0.0.0.0' || host === '::') {
      errors.push('control.listen.host must name one interface, not a wildcard address')
      return undefined
    }
  }
  // Omitting the port uses the DSH web default (3080); omitting the host lets
  // the runtime pick the first non-loopback IPv4 interface.
  const port = raw.port === undefined
    ? DEFAULT_CONTROL_PORT
    : Number.isSafeInteger(raw.port) && raw.port >= 1 && raw.port <= 65535
      ? raw.port
      : undefined
  if (port === undefined) {
    errors.push('control.listen.port must be an integer from 1 through 65535')
    return undefined
  }
  const tls = normalizeListenTls(raw.tls, errors)
  return { ...(host === '' ? {} : { host }), port, ...(tls === undefined ? {} : { tls }) }
}

/** Optional TLS material for the dedicated listener. */
function normalizeListenTls(raw, errors) {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object') {
    errors.push('control.listen.tls must be an object')
    return undefined
  }
  const certFile = typeof raw.certFile === 'string' ? raw.certFile.trim() : ''
  const keyFile = typeof raw.keyFile === 'string' ? raw.keyFile.trim() : ''
  if (certFile === '' || keyFile === '') {
    errors.push('control.listen.tls requires both certFile and keyFile')
    return undefined
  }
  return { certFile, keyFile }
}

/**
 * Merge the trusted inbound identities: `control.peers` (inbound-only) and the
 * top-level `peers` entries (outbound targets that also trust their caller).
 * The token on each entry is the PEER's identity token.
 */
function mergeTrustedPeers(controlPeers, peerEntries, errors) {
  const byId = new Map()
  for (const peer of [...controlPeers, ...peerEntries]) {
    if (typeof peer.token !== 'string' || peer.token === '') continue
    const existing = byId.get(peer.id)
    if (existing !== undefined && existing.token !== peer.token) {
      errors.push(`peer "${peer.id}" has conflicting identity tokens between control.peers and peers; one token per peer`)
      continue
    }
    if (existing === undefined) {
      byId.set(peer.id, { id: peer.id, name: peer.name ?? peer.id, token: peer.token })
    }
  }
  return [...byId.values()]
}

/** Validate the optional per-peer token table of the control route. */
function normalizeControlPeers(raw, errors) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    errors.push('control.peers must be an array')
    return []
  }
  const result = []
  const seen = new Set()
  for (const [index, entry] of raw.entries()) {
    if (entry === null || typeof entry !== 'object') {
      errors.push(`control.peers[${index}] is not an object`)
      continue
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    const token = typeof entry.token === 'string' ? entry.token.trim() : ''
    if (!PEER_ID.test(id)) {
      errors.push(`control.peers[${index}] has an invalid id "${String(entry.id ?? '')}"`)
      continue
    }
    if (token === '') {
      errors.push(`control.peers[${index}] (${id}) has no identity token`)
      continue
    }
    if (token.length < 16) {
      errors.push(`control.peers[${index}] (${id}) identity token must be at least 16 characters`)
      continue
    }
    if (seen.has(id)) {
      errors.push(`control.peers[${index}] repeats id "${id}"`)
      continue
    }
    seen.add(id)
    result.push({
      id,
      name: typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name.trim() : id,
      token,
    })
  }
  return result
}

/** A non-empty string list, `null` when omitted; malformed entries are reported. */
function stringList(raw, label, errors) {
  if (raw === undefined || raw === null) return null
  if (!Array.isArray(raw)) {
    errors.push(`${label} must be an array of strings`)
    return null
  }
  const values = raw.map(value => typeof value === 'string' ? value.trim() : '').filter(value => value !== '')
  if (values.length !== raw.length) errors.push(`${label} drops empty entries`)
  return values.length === 0 ? null : values
}

/**
 * Normalize a node id: keep letters, digits, dot, underscore, and dash.
 * @param {unknown} value - configured id.
 * @returns {string} a safe id, never empty.
 */
export function sanitizeNodeId(value) {
  const raw = typeof value === 'string' && value.trim() !== '' ? value.trim() : hostname()
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 64)
  return cleaned === '' ? 'dsh-node' : cleaned
}
