/**
 * Ed25519 node identity and request signing.
 *
 * No algorithm is implemented here: `node:crypto` (the same OpenSSL-backed
 * primitive the Harness itself uses for HMAC and hashing) generates the key,
 * signs the canonical request, and verifies the peer's signature. The private
 * key never leaves this machine; peers only ever store public keys.
 *
 * Request identity is exactly two headers:
 * - `X-Guild-Node`        the caller's configured node id
 * - `X-Guild-Auth`        `v1.<timestamp>.<nonce>.<fingerprint>.<signature>`
 *
 * The token carries the Unix-second timestamp, the single-use 16-byte base64url
 * nonce, the base64url SHA-256 fingerprint of the caller's SPKI public key, and
 * the base64url Ed25519 signature over the canonical text. There is no separate
 * key/timestamp/nonce/signature header and no shared token.
 *
 * Canonical text:
 *
 *   v1
 *   <METHOD>
 *   <path + query>
 *   <timestamp>
 *   <nonce>
 *   <base64url SHA-256 of the raw body>
 *
 * @module dsh-session-guild/lib/remote/keys
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Default private key file under the Harness home. */
export function defaultKeyFile() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(home, 'session-guild', 'node-key.pem')
}

/** Public key file beside the private key: `node-key.pub`. */
export function publicKeyFileFor(privateKeyFile) {
  return `${privateKeyFile.replace(/\.pem$/u, '')}.pub`
}

/** SHA-256 fingerprint of one SPKI DER public key. */
export function fingerprintOfDer(der) {
  return createHash('sha256').update(der).digest('base64url')
}

/** Normalize a KeyObject into the facts the wire needs. */
function describePublicKey(publicKey) {
  const der = publicKey.export({ type: 'spki', format: 'der' })
  return {
    publicKey,
    der,
    base64: Buffer.from(der).toString('base64url'),
    fingerprint: fingerprintOfDer(der),
  }
}

/**
 * Load the node's Ed25519 private key, generating it (and its public `.pub`
 * file) on first use. A malformed key throws; the caller disables remote
 * features instead of falling back to a weaker credential.
 * @param {{ file?: string, logger?: object }} [options]
 * @returns {{ privateKey: object, publicKey: object, publicKeyBase64: string, fingerprint: string, privateKeyFile: string, publicKeyFile: string }}
 */
export function loadOrCreateIdentity({ file = defaultKeyFile(), logger } = {}) {
  const publicKeyFile = publicKeyFileFor(file)
  let privateKey
  try {
    privateKey = createPrivateKey(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw new Error(`session-guild: cannot read Ed25519 private key ${file}: ${String(error)}`)
    }
    const pair = generateKeyPairSync('ed25519')
    privateKey = pair.privateKey
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  }
  const publicKey = createPublicKey(privateKey)
  const described = describePublicKey(publicKey)
  try {
    writeFileSync(publicKeyFile, `${described.base64}\n`, { mode: 0o644 })
  } catch (error) {
    logger?.warn?.(`session-guild: could not write public key ${publicKeyFile}: ${String(error)}`)
  }
  logger?.info?.(
    `session-guild: Ed25519 identity ${described.fingerprint} (private key ${file}, public key ${publicKeyFile})`,
  )
  return {
    privateKey,
    publicKey,
    publicKeyBase64: described.base64,
    fingerprint: described.fingerprint,
    privateKeyFile: file,
    publicKeyFile,
  }
}

/**
 * Parse a configured peer public key: base64url SPKI DER, standard base64 DER,
 * or PEM text.
 * @param {unknown} value - configured public key text.
 * @returns {{ publicKey: object, base64: string, fingerprint: string }} parsed key.
 */
export function parsePublicKey(value) {
  if (value === null || typeof value !== 'string' || value.trim() === '') {
    throw new Error('public key must be a non-empty string')
  }
  const text = value.trim()
  let publicKey
  if (text.startsWith('-----BEGIN')) {
    publicKey = createPublicKey(text)
  } else {
    let der
    try {
      der = Buffer.from(text, 'base64url')
      publicKey = createPublicKey({ key: der, format: 'der', type: 'spki' })
    } catch {
      der = Buffer.from(text, 'base64')
      publicKey = createPublicKey({ key: der, format: 'der', type: 'spki' })
    }
  }
  return describePublicKey(publicKey)
}

/**
 * Read a peer's configured public key from `publicKey` or `publicKeyFile`.
 * @param {{ publicKey?: string, publicKeyFile?: string }} entry - peer config.
 * @returns {{ publicKey: object, base64: string, fingerprint: string }} parsed key.
 */
export function peerPublicKey(entry) {
  if (typeof entry?.publicKey === 'string' && entry.publicKey.trim() !== '') {
    return parsePublicKey(entry.publicKey)
  }
  if (typeof entry?.publicKeyFile === 'string' && entry.publicKeyFile.trim() !== '') {
    return parsePublicKey(readFileSync(entry.publicKeyFile.trim(), 'utf8'))
  }
  throw new Error(`peer "${String(entry?.id ?? '?')}" has neither publicKey nor publicKeyFile`)
}

/**
 * Canonical request text. The body hash covers the raw bytes: a string is
 * UTF-8 encoded exactly as it is written to the socket, a Buffer is hashed
 * as-is, and an absent body is the empty byte string.
 */
export function canonicalRequest({ method, path, timestamp, nonce, body }) {
  const bodyBytes = Buffer.isBuffer(body)
    ? body
    : body === undefined || body === null
      ? Buffer.alloc(0)
      : Buffer.from(String(body), 'utf8')
  const bodyHash = createHash('sha256').update(bodyBytes).digest('base64url')
  return `v1\n${String(method).toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${bodyHash}`
}

/** Strict nonce shape: 16 random bytes encoded as unpadded base64url. */
const NONCE = /^[A-Za-z0-9_-]{22}$/u
/** Fingerprints and signatures are unpadded base64url; length is checked by parse. */
const BASE64URL = /^[A-Za-z0-9_-]+$/u

/**
 * Encode the single `X-Guild-Auth` credential.
 * @param {{ timestamp: number|string, nonce: string, fingerprint: string, signature: string }} parts
 * @returns {string} `v1.<timestamp>.<nonce>.<fingerprint>.<signature>`
 */
export function encodeAuthToken({ timestamp, nonce, fingerprint, signature }) {
  return `v1.${timestamp}.${nonce}.${fingerprint}.${signature}`
}

/**
 * Parse one `X-Guild-Auth` credential. Throws a model-facing message when the
 * token is not exactly five dot-separated parts with a supported prefix.
 * @param {unknown} value - raw header value.
 * @returns {{ timestamp: number, nonce: string, fingerprint: string, signature: string }}
 */
export function parseAuthToken(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('missing auth token')
  }
  const parts = value.trim().split('.')
  if (parts.length !== 5) throw new Error('auth token must have five dot-separated parts')
  if (parts[0] !== 'v1') throw new Error(`unsupported auth token prefix: ${parts[0]}`)
  if (!/^\d{1,16}$/u.test(parts[1])) throw new Error('auth token timestamp is not a Unix second value')
  const timestamp = Number(parts[1])
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new Error('auth token timestamp is not a Unix second value')
  }
  if (!NONCE.test(parts[2])) throw new Error('auth token nonce is not a 16-byte base64url value')
  if (!BASE64URL.test(parts[3])) throw new Error('auth token fingerprint is not base64url')
  if (!BASE64URL.test(parts[4])) throw new Error('auth token signature is not base64url')
  return {
    timestamp,
    nonce: parts[2],
    fingerprint: parts[3],
    signature: parts[4],
  }
}

/**
 * Sign one outbound request.
 * @param {{
 *   nodeId: string,
 *   privateKey: object,
 *   fingerprint: string,
 *   method: string,
 *   path: string,
 *   body?: string,
 * }} request - request facts.
 * @returns {Record<string, string>} signing headers.
 */
export function signRequest({ nodeId, privateKey, fingerprint, method, path, body }) {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const nonce = randomBytes(16).toString('base64url')
  const canonical = canonicalRequest({ method, path, timestamp, nonce, body })
  const signature = sign(null, Buffer.from(canonical, 'utf8'), privateKey).toString('base64url')
  return {
    'x-guild-node': nodeId,
    'x-guild-auth': encodeAuthToken({ timestamp, nonce, fingerprint, signature }),
  }
}

/** Header value from Node's lowercase header object or a plain object. */
function headerOf(headers, name) {
  return headers?.[name] ?? headers?.[name.replace(/(^|-)([a-z])/gu, (_, dash, letter) => `${dash}${letter.toUpperCase()}`)]
}

/**
 * Verify one inbound signed request.
 * @param {{
 *   peer: { publicKey: object, fingerprint: string },
 *   method: string,
 *   path: string,
 *   headers: Record<string, unknown>,
 *   body?: string,
 *   nonceCache: { has: (nonce: string) => boolean, add: (nonce: string) => void },
 *   maxSkewSeconds?: number,
 *   now?: number,
 * }} request - request facts.
 * @returns {{ ok: true } | { ok: false, code: string, reason: string }}
 */
export function verifyRequest({
  peer,
  method,
  path,
  headers,
  body,
  nonceCache,
  maxSkewSeconds = 300,
  now = Date.now(),
}) {
  const token = headerOf(headers, 'x-guild-auth')
  if (typeof token !== 'string' || token.trim() === '') {
    return { ok: false, code: 'unauthorized', reason: 'missing X-Guild-Auth header' }
  }
  let parsed
  try {
    parsed = parseAuthToken(token)
  } catch (error) {
    return { ok: false, code: 'unauthorized', reason: `malformed auth token: ${String(error?.message ?? error)}` }
  }
  if (Math.abs(now / 1000 - parsed.timestamp) > maxSkewSeconds) {
    return { ok: false, code: 'unauthorized', reason: 'timestamp outside the allowed clock skew' }
  }
  if (parsed.fingerprint !== peer.fingerprint) {
    return { ok: false, code: 'unauthorized', reason: 'key fingerprint does not match the trusted public key' }
  }
  if (nonceCache.has(parsed.nonce)) {
    return { ok: false, code: 'unauthorized', reason: 'nonce was already used' }
  }
  const canonical = canonicalRequest({
    method,
    path,
    timestamp: String(parsed.timestamp),
    nonce: parsed.nonce,
    body,
  })
  let valid = false
  try {
    valid = verify(
      null,
      Buffer.from(canonical, 'utf8'),
      peer.publicKey,
      Buffer.from(parsed.signature, 'base64url'),
    )
  } catch {
    valid = false
  }
  if (!valid) return { ok: false, code: 'unauthorized', reason: 'Ed25519 signature failed to verify' }
  nonceCache.add(parsed.nonce)
  return { ok: true }
}

/**
 * Bounded nonce cache for replay protection.
 * @param {{ ttlMs?: number, max?: number, now?: () => number }} [options]
 */
export function createNonceCache({ ttlMs = 10 * 60 * 1000, max = 10000, now = Date.now } = {}) {
  const entries = new Map()
  const prune = current => {
    for (const [nonce, expires] of entries) {
      if (expires <= current) entries.delete(nonce)
    }
    while (entries.size > max) entries.delete(entries.keys().next().value)
  }
  return {
    has(nonce) {
      const current = now()
      prune(current)
      return entries.has(nonce)
    },
    add(nonce) {
      const current = now()
      prune(current)
      entries.set(nonce, current + ttlMs)
      while (entries.size > max) entries.delete(entries.keys().next().value)
    },
    get size() {
      return entries.size
    },
  }
}
