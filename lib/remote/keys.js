/**
 * Ed25519 node identity and request signing.
 *
 * No algorithm is implemented here: `node:crypto` (the same OpenSSL-backed
 * primitive the Harness itself uses for HMAC and hashing) generates the key,
 * signs the canonical request, and verifies the peer's signature. The private
 * key never leaves this machine; peers only ever store public keys.
 *
 * Request identity:
 * - `X-Guild-Node`        the caller's configured node id
 * - `X-Guild-Key`         base64url SHA-256 of the caller's SPKI public key
 * - `X-Guild-Timestamp`   Unix seconds
 * - `X-Guild-Nonce`       random 16-byte base64url value
 * - `X-Guild-Signature`   base64url Ed25519 signature over the canonical text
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

/** Canonical request text. */
export function canonicalRequest({ method, path, timestamp, nonce, body }) {
  const bodyText = typeof body === 'string' ? body : body === undefined || body === null ? '' : String(body)
  const bodyHash = createHash('sha256').update(bodyText, 'utf8').digest('base64url')
  return `v1\n${String(method).toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${bodyHash}`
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
    'x-guild-key': fingerprint,
    'x-guild-timestamp': timestamp,
    'x-guild-nonce': nonce,
    'x-guild-signature': signature,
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
  const timestamp = headerOf(headers, 'x-guild-timestamp')
  const nonce = headerOf(headers, 'x-guild-nonce')
  const signature = headerOf(headers, 'x-guild-signature')
  const keyFingerprint = headerOf(headers, 'x-guild-key')
  if (typeof timestamp !== 'string' || typeof nonce !== 'string' || typeof signature !== 'string') {
    return { ok: false, code: 'unauthorized', reason: 'missing timestamp, nonce, or signature header' }
  }
  const seconds = Number(timestamp)
  if (!Number.isFinite(seconds) || Math.abs(now / 1000 - seconds) > maxSkewSeconds) {
    return { ok: false, code: 'unauthorized', reason: 'request timestamp is outside the allowed clock skew' }
  }
  if (typeof keyFingerprint === 'string' && keyFingerprint !== peer.fingerprint) {
    return { ok: false, code: 'unauthorized', reason: 'X-Guild-Key does not match the trusted public key' }
  }
  if (nonce.length < 16 || nonceCache.has(nonce)) {
    return { ok: false, code: 'unauthorized', reason: 'nonce was already used or is too short' }
  }
  const canonical = canonicalRequest({ method, path, timestamp, nonce, body })
  let valid = false
  try {
    valid = verify(
      null,
      Buffer.from(canonical, 'utf8'),
      peer.publicKey,
      Buffer.from(signature, 'base64url'),
    )
  } catch {
    valid = false
  }
  if (!valid) return { ok: false, code: 'unauthorized', reason: 'Ed25519 signature did not verify' }
  nonceCache.add(nonce)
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
