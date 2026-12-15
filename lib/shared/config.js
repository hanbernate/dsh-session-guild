/**
 * Row configuration for dsh-session-guild.
 *
 * The plugin declares no Cordis `Config` schema, so every value is normalized
 * here. Commission and report lengths have no plugin-side cap; the model decides how
 * long they need to be.
 *
 * The row has four sections, each with one job:
 * - `auth` is this node's asymmetric signature algorithm (an identity choice,
 *   so it sits at the top level, next to neither transport).
 * - `remote` is the direct plugin↔plugin table: `url` to call a peer, and/or
 *   the peer's `publicKey` to trust it inbound. An entry may carry only one of
 *   the two (one-way publisher, or inbound-only trust).
 * - `guildServer` is the guild-server table: `url` only. A Guild Server never
 *   calls this node back, so it takes no public key and no `server` flag —
 *   which table an entry lives in decides which routes are used.
 * - `receiver` is the authenticated inbound route: this node's own identity,
 *   listener, exposure list and local file limits. Its trust table is derived
 *   from `remote` entries that carry a public key; it has no peer list of its
 *   own, and no `allowedPermissions` ceiling (acceptance is the receiving
 *   session's judgment, see the `guild-receive` skill).
 * @module dsh-session-guild/lib/shared/config
 */

import { isIP } from 'node:net'
import { hostname } from 'node:os'
import { FILE_LIMITS } from './files.js'
import { defaultKeyFile } from './keys.js'
import {
  DEFAULT_CONTROL_PATH,
  normalizeRoutePath,
  positiveInteger,
} from './protocol.js'

/**
 * Asymmetric algorithms this node may sign with: exactly the signature
 * algorithms `node:crypto` recommends for new applications (Ed25519 first,
 * RSA as the interoperable fallback). The list is deliberately short — an
 * algorithm Node later deprecates must not be something a deployment relies
 * on, so new values are added only when Node itself still recommends them.
 */
export const AUTH_ALGORITHMS = Object.freeze(['ed25519', 'rsa'])

export const DEFAULTS = Object.freeze({
  /**
   * Preset key for the commission session. Read-only by default: the agent confirms
   * the design first and the user escalates it from that session. Set `null`
   * explicitly to inherit the caller's permission instead. A remote peer never
   * inherits the publisher's permission preset: an omitted `sandboxPermission` uses the
   * peer's own default, and `null` on the peer falls back to read-only.
   */
  defaultPermissionPreset: 'read-only',
  /**
   * UTF-8 byte budget for the agent Session title. DSH enforces its own
   * `session-title` `maxTitleBytes` (80 in the shipped profile) on anything it
   * accepts; fitting here first lets the commission title survive instead of the
   * attribution tail being cut mid-character. Keep it at or below the
   * deployment's own limit.
   */
  titleMaxBytes: 80,
  /**
   * How a agent's report reaches the client session.
   * - `auto` (default): a background job carries the report when the host
   *   exposes `jobs`; otherwise the legacy prompt delivery is used.
   * - `job`: always use the background job; publishing fails when the host
   *   cannot register one (a remote commission degrades to collect-only instead of
   *   failing, because the peer already accepted it).
   * - `prompt`: legacy behaviour — the report is admitted as a user message
   *   through `sessionController.prompt`, which opens a turn on the client.
   * Remote commissions always report through the push/reconcile path; the job is
   * only the client-side notification carrier.
   */
  reportDelivery: 'auto',
  /** Ask the user before creating the commission session. */
  requireApproval: false,
  /** Ask the user before every append message. */
  approveAppend: false,
  /**
   * This node's signature algorithm. `null` means an invalid configured value:
   * remote features stay off instead of silently downgrading the credential.
   */
  auth: 'ed25519',
  /** Direct plugin↔plugin implementations and inbound trust (see module doc). */
  remote: Object.freeze([]),
  /** Guild-server implementations: `url` only, never called back. */
  guildServer: Object.freeze([]),
  /** Receiver-side inbound route. Disabled unless a trusted peer public key exists. */
  receiver: Object.freeze({ enabled: false }),
})

/** Default dedicated listener port: the DSH web default. */
export const DEFAULT_CONTROL_PORT = 3080

/** Per-implementation network defaults, shared by `remote` and `guildServer` entries. */
const TARGET_DEFAULTS = Object.freeze({
  path: DEFAULT_CONTROL_PATH,
  timeoutMs: 15000,
  connectTimeoutMs: 10000,
  idleTimeoutMs: 60000,
  reconnectMinMs: 1000,
  reconnectMaxMs: 30000,
  autoConnect: true,
  insecure: false,
})

/** One target id: file/config friendly, no separator that a workspace ref uses. */
const PEER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u

/**
 * Merge raw row config over the defaults and validate every value.
 *
 * The legacy `peers` / `control` keys are not migrated: they produce config
 * errors that name their replacements, the same way a removed credential does.
 * @param {Record<string, unknown> | undefined} raw - Config from the profile patch.
 * @returns {object} normalized settings plus one error list per section.
 */
export function normalizeConfig(raw) {
  const source = raw ?? {}
  const configErrors = []
  if (source.peers !== undefined) {
    configErrors.push(
      'peers was split: direct implementations go in remote[] (url and/or publicKey), '
      + 'guild-server targets go in guildServer[] (url only); the `server` flag was removed',
    )
  }
  if (source.control !== undefined) {
    configErrors.push(
      'control was renamed to receiver: control.peers moved into remote[] (publicKey), '
      + 'control.auth moved to the top-level auth, control.allowedPermissions was removed',
    )
  }
  const merged = { ...DEFAULTS, ...source }
  // The legacy keys were reported above; they must not survive into the
  // normalized object, or a consumer could still read them by accident.
  delete merged.peers
  delete merged.control
  const auth = normalizeAuth(merged.auth, configErrors)
  const remoteErrors = []
  const remote = normalizeRemote(merged.remote, remoteErrors)
  const guildServerErrors = []
  const guildServer = normalizeGuildServer(merged.guildServer, guildServerErrors)
  // Ids are workspace-ref prefixes (`peerId/workspaceId`), so they must be
  // unique across both tables, not only within one of them.
  const seen = new Map()
  for (const [table, entries] of [['remote', remote], ['guildServer', guildServer]]) {
    for (const entry of entries) {
      const owner = seen.get(entry.id)
      if (owner === undefined) {
        seen.set(entry.id, table)
        continue
      }
      const message = `${table}[] repeats id "${entry.id}" already used by ${owner}[]`
      configErrors.push(message)
      ;(table === 'remote' ? remoteErrors : guildServerErrors).push(message)
    }
  }
  const receiverResult = normalizeReceiver(merged.receiver, remote, guildServer, auth)
  return {
    ...merged,
    titleMaxBytes: positiveInteger(merged.titleMaxBytes, DEFAULTS.titleMaxBytes),
    reportDelivery: deliveryMode(merged.reportDelivery),
    auth,
    configErrors,
    remote,
    remoteErrors,
    guildServer,
    guildServerErrors,
    receiver: receiverResult.value,
    receiverErrors: receiverResult.errors,
  }
}

/**
 * Accept only the documented algorithms; anything else disables remote
 * features (`auth: null`) with an error instead of falling back quietly.
 * @param {unknown} value - configured algorithm.
 * @param {string[]} errors - collected configuration problems.
 * @returns {'ed25519'|'rsa'|null} the algorithm, or null when unusable.
 */
function normalizeAuth(value, errors) {
  if (value === undefined) return DEFAULTS.auth
  if (typeof value === 'string' && AUTH_ALGORITHMS.includes(value)) return value
  errors.push(
    `auth "${String(value)}" is not supported; use one of: ${AUTH_ALGORITHMS.join(', ')} `
    + '(the signature algorithms node:crypto still recommends)',
  )
  return null
}

/** Accept only the three documented delivery modes; anything else is `auto`. */
function deliveryMode(value) {
  return value === 'job' || value === 'prompt' ? value : DEFAULTS.reportDelivery
}

/**
 * The Ed25519/RSA public key fields of one entry, when present.
 * @param {Record<string, unknown>} entry - raw entry.
 * @returns {{ publicKey?: string, publicKeyFile?: string }} trimmed key fields.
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
 * Shared normalization for one network target: id, name, url, optional key
 * material and the transport tuning knobs.
 *
 * Returns `undefined` and pushes an error when the entry cannot be used at
 * all; a valid entry is always an object with `kind`.
 * @param {unknown} entry - raw entry.
 * @param {string} label - `remote[i]` or `guildServer[i]` for messages.
 * @param {'direct'|'server'} kind - which table the entry came from.
 * @param {string[]} errors - collected configuration problems.
 * @returns {object | undefined} the normalized entry.
 */
function normalizeTarget(entry, label, kind, errors) {
  if (entry === null || typeof entry !== 'object') {
    errors.push(`${label} is not an object`)
    return undefined
  }
  const id = typeof entry.id === 'string' ? entry.id.trim() : ''
  if (!PEER_ID.test(id)) {
    errors.push(`${label} has an invalid id "${String(entry.id ?? '')}" (use letters, digits, ".", "_", "-")`)
    return undefined
  }
  if (entry.token !== undefined) {
    errors.push(`${label} (${id}) sets token; static-token auth was removed. Use publicKey, or omit it for a guild-server implementation.`)
  }
  if (entry.server !== undefined) {
    errors.push(
      `${label} (${id}) sets the server flag; it was removed — move this entry to guildServer[] `
      + '(or drop the flag to keep it in remote[]): which table it lives in decides the routes',
    )
    return undefined
  }
  let url
  const rawUrl = typeof entry.url === 'string' ? entry.url.trim() : ''
  if (rawUrl !== '') {
    try {
      url = new URL(rawUrl)
    } catch {
      errors.push(`${label} (${id}) has an invalid url`)
      return undefined
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      errors.push(`${label} (${id}) must use http:// or https://`)
      return undefined
    }
  }
  const identity = optionalIdentityFields(entry)
  const hasIdentity = identity.publicKey !== undefined || identity.publicKeyFile !== undefined
  const insecure = entry.insecure === true
  if (insecure) {
    errors.push(`${label} (${id}) sets insecure: true; TLS verification is disabled for this implementation`)
  }
  return {
    kind,
    id,
    name: typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name.trim() : id,
    ...(url === undefined
      ? {}
      : { url: `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/u, '')}` }),
    ...identity,
    path: normalizeRoutePath(entry.path, TARGET_DEFAULTS.path),
    timeoutMs: positiveInteger(entry.timeoutMs, TARGET_DEFAULTS.timeoutMs),
    connectTimeoutMs: positiveInteger(entry.connectTimeoutMs, TARGET_DEFAULTS.connectTimeoutMs),
    idleTimeoutMs: positiveInteger(entry.idleTimeoutMs, TARGET_DEFAULTS.idleTimeoutMs),
    reconnectMinMs: positiveInteger(entry.reconnectMinMs, TARGET_DEFAULTS.reconnectMinMs),
    reconnectMaxMs: positiveInteger(entry.reconnectMaxMs, TARGET_DEFAULTS.reconnectMaxMs),
    autoConnect: entry.autoConnect !== false,
    insecure,
    ...(typeof entry.caFile === 'string' && entry.caFile.trim() !== '' ? { caFile: entry.caFile.trim() } : {}),
  }
}

/**
 * Normalize the direct-target table. A valid entry calls out (`url`) and/or
 * trusts an inbound caller (`publicKey`); an entry with neither is dropped —
 * it could do nothing.
 * @param {unknown} raw - configured `remote` entries.
 * @param {string[]} errors - collected configuration problems.
 * @returns {object[]} normalized entries.
 */
function normalizeRemote(raw, errors) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    errors.push('remote must be an array')
    return []
  }
  const items = []
  const seen = new Set()
  for (const [index, entry] of raw.entries()) {
    const item = normalizeTarget(entry, `remote[${index}]`, 'direct', errors)
    if (item === undefined) continue
    if (seen.has(item.id)) {
      errors.push(`remote[${index}] repeats id "${item.id}"`)
      continue
    }
    const hasUrl = item.url !== undefined
    const hasKey = item.publicKey !== undefined || item.publicKeyFile !== undefined
    if (!hasUrl && !hasKey) {
      errors.push(`remote[${index}] (${item.id}) needs a url (to call it) or a publicKey (to trust it inbound)`)
      continue
    }
    seen.add(item.id)
    items.push(item)
  }
  return items
}

/**
 * Normalize the guild-server table. A Guild Server is only ever called by this
 * node, so `url` is mandatory and key material is rejected rather than
 * ignored: trusting an inbound identity that can never arrive hides a
 * misunderstanding of the topology.
 * @param {unknown} raw - configured `guildServer` entries.
 * @param {string[]} errors - collected configuration problems.
 * @returns {object[]} normalized entries.
 */
function normalizeGuildServer(raw, errors) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    errors.push('guildServer must be an array')
    return []
  }
  const items = []
  const seen = new Set()
  for (const [index, entry] of raw.entries()) {
    const item = normalizeTarget(entry, `guildServer[${index}]`, 'server', errors)
    if (item === undefined) continue
    if (item.publicKey !== undefined || item.publicKeyFile !== undefined) {
      errors.push(
        `guildServer[${index}] (${item.id}) sets publicKey/publicKeyFile; a Guild Server never calls `
        + 'this node back, so it needs no trusted identity — put direct peers in remote[] instead',
      )
      continue
    }
    if (item.url === undefined) {
      errors.push(`guildServer[${index}] (${item.id}) needs a url`)
      continue
    }
    if (seen.has(item.id)) {
      errors.push(`guildServer[${index}] repeats id "${item.id}"`)
      continue
    }
    seen.add(item.id)
    items.push(item)
  }
  return items
}

/**
 * Normalize the receiver-side inbound route.
 *
 * The trust table is the identity-bearing half of `remote`: every `remote`
 * entry with a public key is a peer whose signed requests this node accepts.
 * There is no separate peer list here, and no `allowedPermissions` — the
 * receiving session judges each commission against the `guild-receive` skill.
 * @param {unknown} raw - configured `receiver` section.
 * @param {object[]} remote - normalized direct implementations (trust source).
 * @param {object[]} guildServer - normalized guild-server implementations (downlink source).
 * @param {'ed25519'|'rsa'|null} auth - this node's signature algorithm.
 * @returns {{ value: object, errors: string[] }} receiver settings and problems.
 */
function normalizeReceiver(raw, remote, guildServer, auth) {
  const receiverErrors = []
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  if (source.peers !== undefined) {
    receiverErrors.push('receiver.peers was removed; trusted peer public keys live in remote[]')
  }
  if (source.auth !== undefined) {
    receiverErrors.push('receiver.auth was removed; the signature algorithm is the top-level auth')
  }
  if (source.allowedPermissions !== undefined) {
    receiverErrors.push(
      'receiver.allowedPermissions was removed; this node does not declare a permission ceiling — '
      + 'the receiving session decides per commission (guild-receive skill)',
    )
  }
  const enabled = source.enabled === true
  const trustedPeers = remote
    .filter(entry => entry.publicKey !== undefined || entry.publicKeyFile !== undefined)
    .map(entry => ({
      id: entry.id,
      name: entry.name,
      ...(entry.publicKey === undefined ? {} : { publicKey: entry.publicKey }),
      ...(entry.publicKeyFile === undefined ? {} : { publicKeyFile: entry.publicKeyFile }),
    }))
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

  // A direct inbound route needs a trust table; a node that only receives
  // guild-server pushes does not, because the Guild Server authenticates the outbound
  // event link with this node's own key and never calls back.
  const hasServer = Array.isArray(guildServer) && guildServer.length > 0
  if (enabled && trustedPeers.length === 0 && !hasServer) {
    receiverErrors.push(
      'receiver.enabled requires at least one remote[] entry with publicKey/publicKeyFile (the trust table) '
      + 'or one guildServer[] implementation (the Guild Server that pushes commission.assigned over the outbound event link)',
    )
  }
  if (enabled && auth === null) {
    receiverErrors.push('receiver stays disabled because the top-level auth is not a supported algorithm')
  }
  // The local private key is loaded at runtime; an unreadable/malformed key
  // disables the receiver route then instead of silently weakening auth.

  const listen = normalizeListen(source.listen, receiverErrors)
  // `allowedWorkspaces` is the exposure list: which workspaces a peer may
  // discover (names only, never paths). It is not an acceptance rule and does
  // not reject a publish request; who may publish to what is written in the
  // `guild-receive` skill.
  const allowedWorkspaces = stringList(source.allowedWorkspaces, 'receiver.allowedWorkspaces', receiverErrors)
  const maxBodyBytes = positiveInteger(source.maxBodyBytes, 1024 * 1024)
  const maxArtifacts = positiveInteger(source.maxArtifacts, 50)
  const ledgerTtlMs = positiveInteger(source.ledgerTtlMs, 7 * 24 * 60 * 60 * 1000)
  // File limits are local policy: the sender pre-checks its own receiver values
  // before uploading, and the receiver re-checks the same request against its
  // own values.
  const maxFileBytes = positiveInteger(source.maxFileBytes, FILE_LIMITS.maxFileBytes)
  const maxFilesPerSet = positiveInteger(source.maxFilesPerSet, FILE_LIMITS.maxFilesPerSet)
  const maxFileSetBytes = positiveInteger(source.maxFileSetBytes, FILE_LIMITS.maxFileSetBytes)
  const blobTtlMs = positiveInteger(source.blobTtlMs, 7 * 24 * 60 * 60 * 1000)
  const fileTimeoutMs = positiveInteger(source.fileTimeoutMs, 5 * 60 * 1000)
  const maxBlobBytesPerPeer = positiveInteger(source.maxBlobBytesPerPeer, 2 * 1024 * 1024 * 1024)
  const acceptFiles = source.acceptFiles !== false
  if (maxFileSetBytes < maxFileBytes) {
    receiverErrors.push('receiver.maxFileSetBytes must be at least receiver.maxFileBytes')
  }
  if (maxFilesPerSet > 100) {
    receiverErrors.push('receiver.maxFilesPerSet must not exceed 100')
  }
  const blobDir = typeof source.blobDir === 'string' && source.blobDir.trim() !== ''
    ? source.blobDir.trim()
    : undefined
  const maxConcurrent = Number.isSafeInteger(source.maxConcurrent) && source.maxConcurrent >= 0
    ? source.maxConcurrent
    : 0
  const active = enabled && auth !== null && (trustedPeers.length > 0 || hasServer)

  return {
    value: {
      enabled: active,
      trustedPeers,
      nodeId,
      nodeName,
      description,
      privateKeyFile,
      path: normalizeRoutePath(source.path, DEFAULT_CONTROL_PATH),
      ...(listen === undefined ? {} : { listen }),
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
    errors: receiverErrors,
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
    errors.push('receiver.listen must be true or an object')
    return undefined
  }
  const host = typeof raw.host === 'string' ? raw.host.trim() : ''
  if (host !== '') {
    if (isIP(host) === 0) {
      errors.push('receiver.listen.host must be a concrete IPv4 or IPv6 address literal')
      return undefined
    }
    if (host === '0.0.0.0' || host === '::') {
      errors.push('receiver.listen.host must name one interface, not a wildcard address')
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
    errors.push('receiver.listen.port must be an integer from 1 through 65535')
    return undefined
  }
  const tls = normalizeListenTls(raw.tls, errors)
  return { ...(host === '' ? {} : { host }), port, ...(tls === undefined ? {} : { tls }) }
}

/** Optional TLS material for the dedicated listener. */
function normalizeListenTls(raw, errors) {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object') {
    errors.push('receiver.listen.tls must be an object')
    return undefined
  }
  const certFile = typeof raw.certFile === 'string' ? raw.certFile.trim() : ''
  const keyFile = typeof raw.keyFile === 'string' ? raw.keyFile.trim() : ''
  if (certFile === '' || keyFile === '') {
    errors.push('receiver.listen.tls requires both certFile and keyFile')
    return undefined
  }
  return { certFile, keyFile }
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
