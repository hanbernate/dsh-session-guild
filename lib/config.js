/**
 * Row configuration for dsh-session-guild.
 *
 * The plugin declares no Cordis `Config` schema, so every value is normalized
 * here. Quest and report lengths have no plugin-side cap; the model decides how
 * long they need to be.
 *
 * Two sides of one feature live in the same row:
 * - `peers` is the publisher side: each entry names a remote DSH instance.
 * - `control` is the receiver side: it enables the authenticated control route
 *   and declares which peer public keys, workspaces, and permission presets
 *   are trusted.
 * A deployment may configure either, both, or neither.
 * @module dsh-session-guild/lib/config
 */

import { isIP } from 'node:net'
import { hostname } from 'node:os'
import { FILE_LIMITS } from './files.js'
import { defaultKeyFile } from './remote/keys.js'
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
   * inherits the publisher's permission: an omitted `permission` uses the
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
  /** Receiver-side control route. Disabled unless a trusted peer public key exists. */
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
 * The Ed25519 public key fields of one entry, when present. Direct peers need
 * them for bidirectional verification; a guild-server peer does not (the
 * server never calls this node back).
 */
function optionalIdentityFields(entry) {
  const publicKey = typeof entry.publicKey === 'string' ? entry.publicKey.trim() : ''
  const publicKeyFile = typeof entry.publicKeyFile === 'string' ? entry.publicKeyFile.trim() : ''
  return {
    ...(publicKey === '' ? {} : { publicKey }),
    ...(publicKeyFile === '' ? {} : { publicKeyFile }),
  }
}

/**
 * One trusted inbound peer's identity: the peer's Ed25519 public key, inline or
 * in a file. An inbound-only entry without a usable public key cannot be
 * authenticated and is dropped with a message.
 */
function identityFields(entry, label, errors) {
  const identity = optionalIdentityFields(entry)
  if (identity.publicKey === undefined && identity.publicKeyFile === undefined) {
    errors.push(`${label} needs publicKey or publicKeyFile (the peer's Ed25519 public key)`)
    return undefined
  }
  return identity
}

/**
 * Normalize the publisher's peer list. An invalid entry is dropped with a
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
    // A configured outbound peer without a public key is a guild-server peer:
    // this node calls the server, the server never calls back, so no inbound
    // verification key is needed. A peer with a public key is a direct peer and
    // keeps the symmetric bidirectional identity.
    const identity = optionalIdentityFields(entry)
    const hasIdentity = identity.publicKey !== undefined || identity.publicKeyFile !== undefined
    if (entry.token !== undefined) {
      errors.push(`peers[${index}] (${id}) sets token; static-token auth was removed. Use publicKey for a direct peer, or omit it for a guild-server peer.`)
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
      ...identity,
      // `server: true` is an explicit override; otherwise a peer without a
      // public key is a guild server (it never calls this node back).
      server: entry.server === true || !hasIdentity,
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
  const requestedAuth = source.auth === undefined ? 'ed25519' : String(source.auth)
  const peers = normalizeControlPeers(source.peers, errors)
  const trustedPeers = mergeTrustedPeers(peers, peerEntries, errors)
  const nodeId = sanitizeNodeId(source.nodeId)
  const nodeName = typeof source.nodeName === 'string' && source.nodeName.trim() !== ''
    ? source.nodeName.trim()
    : nodeId
  // Free-form node description carried by the wire (identity, ready, client and
  // guild blocks, directory node refs). It is display text only.
  const description = typeof source.description === 'string' && source.description.trim() !== ''
    ? source.description.trim()
    : nodeName
  const privateKeyFile = typeof source.privateKeyFile === 'string' && source.privateKeyFile.trim() !== ''
    ? source.privateKeyFile.trim()
    : defaultKeyFile()

  if (requestedAuth !== 'ed25519') {
    errors.push(
      `control.auth "${requestedAuth}" is not implemented; the guild control route uses Ed25519 signed requests only. Set control.auth: ed25519.`,
    )
  }
  if (source.token !== undefined) {
    errors.push(
      'control.token is no longer supported (static-token auth was removed); '
      + 'use an Ed25519 identity: control.auth: ed25519, control.privateKeyFile and peers[].publicKey.',
    )
  }
  const keyPeers = trustedPeers.filter(peer =>
    (typeof peer.publicKey === 'string' && peer.publicKey !== '')
    || (typeof peer.publicKeyFile === 'string' && peer.publicKeyFile !== ''))

  if (enabled && keyPeers.length === 0) {
    errors.push('control.enabled requires at least one trusted peer publicKey/publicKeyFile (control.peers[] or peers[])')
  }
  for (const peer of trustedPeers) {
    if (peer.publicKey === undefined && peer.publicKeyFile === undefined) {
      errors.push(`peer "${peer.id}" has no publicKey/publicKeyFile`)
    }
  }
  // The local private key is loaded at runtime; an unreadable/malformed key
  // disables the control route then instead of silently weakening auth.

  const listen = normalizeListen(source.listen, errors)
  // `allowedWorkspaces` is the exposure list: which workspaces a peer may
  // discover (names only, never paths). It is not an acceptance rule and does
  // not reject a publish request; who may publish to what is written in the
  // `guild-receive` skill. `allowedPermissions` is the declared ceiling, also
  // delivered as context rather than enforced here.
  const allowedPermissions = stringList(source.allowedPermissions, 'control.allowedPermissions', errors)
  const allowedWorkspaces = stringList(source.allowedWorkspaces, 'control.allowedWorkspaces', errors)
  const maxBodyBytes = positiveInteger(source.maxBodyBytes, 1024 * 1024)
  const maxArtifacts = positiveInteger(source.maxArtifacts, 50)
  const ledgerTtlMs = positiveInteger(source.ledgerTtlMs, 7 * 24 * 60 * 60 * 1000)
  // File limits are local policy: the sender pre-checks its own control values
  // before uploading, and the receiver re-checks the same request against its
  // own control values.
  const maxFileBytes = positiveInteger(source.maxFileBytes, FILE_LIMITS.maxFileBytes)
  const maxFilesPerSet = positiveInteger(source.maxFilesPerSet, FILE_LIMITS.maxFilesPerSet)
  const maxFileSetBytes = positiveInteger(source.maxFileSetBytes, FILE_LIMITS.maxFileSetBytes)
  const blobTtlMs = positiveInteger(source.blobTtlMs, 7 * 24 * 60 * 60 * 1000)
  const fileTimeoutMs = positiveInteger(source.fileTimeoutMs, 5 * 60 * 1000)
  const maxBlobBytesPerPeer = positiveInteger(source.maxBlobBytesPerPeer, 2 * 1024 * 1024 * 1024)
  const acceptFiles = source.acceptFiles !== false
  if (maxFileSetBytes < maxFileBytes) {
    errors.push('control.maxFileSetBytes must be at least control.maxFileBytes')
  }
  if (maxFilesPerSet > 100) {
    errors.push('control.maxFilesPerSet must not exceed 100')
  }
  const blobDir = typeof source.blobDir === 'string' && source.blobDir.trim() !== ''
    ? source.blobDir.trim()
    : undefined
  const maxConcurrent = Number.isSafeInteger(source.maxConcurrent) && source.maxConcurrent >= 0
    ? source.maxConcurrent
    : 0
  const active = enabled && requestedAuth === 'ed25519' && keyPeers.length > 0

  return {
    value: {
      enabled: active,
      peers,
      trustedPeers,
      nodeId,
      nodeName,
      description,
      auth: 'ed25519',
      privateKeyFile,
      path: normalizeRoutePath(source.path, DEFAULT_CONTROL_PATH),
      ...(listen === undefined ? {} : { listen }),
      allowedPermissions,
      allowedWorkspaces,
      maxBodyBytes: Math.max(1024, maxBodyBytes),
      maxArtifacts,
      maxFileBytes,
      maxFilesPerSet,
      maxFileSetBytes,
      blobTtlMs,
      fileTimeoutMs,
      maxBlobBytesPerPeer,
      acceptFiles,
      ...(blobDir === undefined ? {} : { blobDir }),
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
 * The public key on each entry is the PEER's Ed25519 public key.
 */
function mergeTrustedPeers(controlPeers, peerEntries, errors) {
  const byId = new Map()
  for (const peer of [...controlPeers, ...peerEntries]) {
    if (peer.publicKey === undefined && peer.publicKeyFile === undefined) continue
    const existing = byId.get(peer.id)
    if (existing === undefined) {
      byId.set(peer.id, { id: peer.id, name: peer.name ?? peer.id, ...identityOnly(peer) })
      continue
    }
    if (existing.name === existing.id && typeof peer.name === 'string' && peer.name !== '') existing.name = peer.name
    for (const field of ['publicKey', 'publicKeyFile']) {
      if (peer[field] === undefined) continue
      if (existing[field] !== undefined && existing[field] !== peer[field]) {
        errors.push(`peer "${peer.id}" has conflicting ${field} between control.peers and peers; one identity per peer`)
        continue
      }
      existing[field] = peer[field]
    }
  }
  return [...byId.values()]
}

/** The identity fields of one peer, without URL/network settings. */
function identityOnly(peer) {
  return {
    ...(peer.publicKey === undefined ? {} : { publicKey: peer.publicKey }),
    ...(peer.publicKeyFile === undefined ? {} : { publicKeyFile: peer.publicKeyFile }),
  }
}
/** Validate the optional per-peer public-key table of the control route. */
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
    if (!PEER_ID.test(id)) {
      errors.push(`control.peers[${index}] has an invalid id "${String(entry.id ?? '')}"`)
      continue
    }
    if (seen.has(id)) {
      errors.push(`control.peers[${index}] repeats id "${id}"`)
      continue
    }
    const identity = identityFields(entry, `control.peers[${index}] (${id})`, errors)
    if (identity === undefined) continue
    seen.add(id)
    result.push({
      id,
      name: typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name.trim() : id,
      ...identity,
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
