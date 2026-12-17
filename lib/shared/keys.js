/**
 * Node identity and request signing (Ed25519 or RSA).
 *
 * No algorithm is implemented here: `node:crypto` (the same OpenSSL-backed
 * primitive the Harness itself uses for HMAC and hashing) generates the key,
 * signs the canonical request, and verifies the peer's signature. The private
 * key never leaves this machine; peers only ever store public keys.
 *
 * Two algorithms are supported, exactly the signature algorithms `node:crypto`
 * still recommends: Ed25519 (the default) and RSA-PSS/SHA-256. The configured
 * `auth` chooses this node's key at generation time; verification dispatches on
 * the *trusted peer key's* own type, so the two sides may pick different
 * algorithms without a wire change. Any other key type is rejected with a
 * clear message instead of being tried.
 *
 * Request identity is exactly two headers:
 * - `X-Guild-Node`        the caller's configured node id
 * - `X-Guild-Auth`        `v1.<timestamp>.<nonce>.<fingerprint>.<signature>`
 *
 * The token carries the Unix-second timestamp, the single-use 16-byte base64url
 * nonce, the base64url SHA-256 fingerprint of the caller's SPKI public key, and
 * the signature over the canonical text (Ed25519 raw, or RSA-PSS/SHA-256).
 * There is no separate key/timestamp/nonce/signature header, no shared token,
 * and no algorithm field — the fingerprint names the key, and the key's own
 * type says how to verify it.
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
 * @module dsh-session-guild/lib/shared/keys
 */

import {
  constants,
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

/** The signature algorithms this module generates and verifies. */
const SUPPORTED_ALGORITHMS = Object.freeze(['ed25519', 'rsa'])

/** RSA modulus size for a generated identity: Node's recommended minimum. */
const RSA_MODULUS_LENGTH = 2048

/** Generate a new identity private key for one supported algorithm. */
function generateIdentityKey(algorithm) {
  return algorithm === 'rsa'
    ? generateKeyPairSync('rsa', { modulusLength: RSA_MODULUS_LENGTH }).privateKey
    : generateKeyPairSync('ed25519').privateKey
}

/** Default private key file under the Harness home. */
function defaultKeyFile() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(home, 'session-guild', 'node-key.pem')
}

/** Public key file beside the private key: `node-key.pub`. */
function publicKeyFileFor(privateKeyFile) {
  return `${privateKeyFile.replace(/\.pem$/u, '')}.pub`
}

/** SHA-256 fingerprint of one SPKI DER public key. */
function fingerprintOfDer(der) {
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
 * Load the node's private key, generating it (and its public `.pub` file) on
 * first use with the configured `auth` algorithm. A malformed key, a key of an
 * unsupported type, or a key whose algorithm disagrees with `auth` all throw;
 * the caller disables remote features instead of falling back to a weaker or
 * unintended credential.
 * @param {{ file?: string, algorithm?: string, logger?: object }} [options]
 * @returns {{ algorithm: string, privateKey: object, publicKey: object, publicKeyBase64: string, fingerprint: string, privateKeyFile: string, publicKeyFile: string }}
 */
function loadOrCreateIdentity({ file = defaultKeyFile(), algorithm = 'ed25519', logger } = {}) {
  if (!SUPPORTED_ALGORITHMS.includes(algorithm)) {
    throw new Error(
      `session-guild: auth "${String(algorithm)}" 不受支持；请使用以下算法之一：${SUPPORTED_ALGORITHMS.join(', ')}`,
    )
  }
  const publicKeyFile = publicKeyFileFor(file)
  let privateKey
  try {
    privateKey = createPrivateKey(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw new Error(`session-guild: 无法读取私钥 ${file}：${String(error)}`)
    }
    privateKey = generateIdentityKey(algorithm)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  }
  const actual = privateKey.asymmetricKeyType
  if (!SUPPORTED_ALGORITHMS.includes(actual)) {
    throw new Error(
      `session-guild: 私钥 ${file} 使用了不受支持的算法 "${String(actual)}"；`
      + `请使用以下算法之一：${SUPPORTED_ALGORITHMS.join(', ')}（删除密钥文件可重新生成）`,
    )
  }
  if (actual !== algorithm) {
    throw new Error(
      `session-guild: 私钥 ${file} 的算法是 ${actual}，但 auth 为 ${algorithm}；`
      + `设置 auth: ${actual} 可继续使用该密钥，或删除密钥文件以 ${algorithm} 重新生成`,
    )
  }
  const publicKey = createPublicKey(privateKey)
  const described = describePublicKey(publicKey)
  try {
    writeFileSync(publicKeyFile, `${described.base64}\n`, { mode: 0o644 })
  } catch (error) {
    logger?.warn?.(`session-guild: 无法写入公钥 ${publicKeyFile}：${String(error)}`)
  }
  logger?.info?.(
    `session-guild: ${algorithm} 身份 ${described.fingerprint}（私钥 ${file}，公钥 ${publicKeyFile}）`,
  )
  return {
    algorithm: actual,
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
function parsePublicKey(value) {
  if (value === null || typeof value !== 'string' || value.trim() === '') {
    throw new Error('公钥必须是非空字符串')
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
  const type = publicKey.asymmetricKeyType
  if (!SUPPORTED_ALGORITHMS.includes(type)) {
    throw new Error(
      `公钥使用了不受支持的算法 "${String(type)}"；请使用以下算法之一：${SUPPORTED_ALGORITHMS.join(', ')}`,
    )
  }
  return describePublicKey(publicKey)
}

/**
 * Read a peer's configured public key from `publicKey` or `publicKeyFile`.
 * @param {{ publicKey?: string, publicKeyFile?: string }} entry - peer config.
 * @returns {{ publicKey: object, base64: string, fingerprint: string }} parsed key.
 */
function peerPublicKey(entry) {
  if (typeof entry?.publicKey === 'string' && entry.publicKey.trim() !== '') {
    return parsePublicKey(entry.publicKey)
  }
  if (typeof entry?.publicKeyFile === 'string' && entry.publicKeyFile.trim() !== '') {
    return parsePublicKey(readFileSync(entry.publicKeyFile.trim(), 'utf8'))
  }
  throw new Error(`节点 "${String(entry?.id ?? '?')}" 既没有 publicKey，也没有 publicKeyFile`)
}

/**
 * Canonical request text. The body hash covers the raw bytes: a string is
 * UTF-8 encoded exactly as it is written to the socket, a Buffer is hashed
 * as-is, and an absent body is the empty byte string.
 */
function canonicalRequest({ method, path, timestamp, nonce, body }) {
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
function encodeAuthToken({ timestamp, nonce, fingerprint, signature }) {
  return `v1.${timestamp}.${nonce}.${fingerprint}.${signature}`
}

/**
 * Parse one `X-Guild-Auth` credential. Throws a model-facing message when the
 * token is not exactly five dot-separated parts with a supported prefix.
 * @param {unknown} value - raw header value.
 * @returns {{ timestamp: number, nonce: string, fingerprint: string, signature: string }}
 */
function parseAuthToken(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('缺少认证令牌')
  }
  const parts = value.trim().split('.')
  if (parts.length !== 5) throw new Error('认证令牌必须由五个以点分隔的部分组成')
  if (parts[0] !== 'v1') throw new Error(`不支持的认证令牌前缀：${parts[0]}`)
  if (!/^\d{1,16}$/u.test(parts[1])) throw new Error('认证令牌 timestamp 不是 Unix 秒级时间值')
  const timestamp = Number(parts[1])
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new Error('认证令牌 timestamp 不是 Unix 秒级时间值')
  }
  if (!NONCE.test(parts[2])) throw new Error('认证令牌的 nonce 不是 16 字节的 base64url 值')
  if (!BASE64URL.test(parts[3])) throw new Error('认证令牌的 fingerprint 不是 base64url 编码')
  if (!BASE64URL.test(parts[4])) throw new Error('认证令牌的 signature 不是 base64url 编码')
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
function signRequest({ nodeId, privateKey, fingerprint, method, path, body }) {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const nonce = randomBytes(16).toString('base64url')
  const canonical = canonicalRequest({ method, path, timestamp, nonce, body })
  const signature = signCanonical(privateKey, canonical).toString('base64url')
  return {
    'x-guild-node': nodeId,
    'x-guild-auth': encodeAuthToken({ timestamp, nonce, fingerprint, signature }),
  }
}

/**
 * Sign the canonical text with one supported key. RSA uses RSA-PSS with a
 * SHA-256 digest and digest-length salt — the padding Node recommends for new
 * signatures; Ed25519 takes no digest argument.
 * @param {object} privateKey - this node's Ed25519 or RSA private KeyObject.
 * @param {string} canonical - the canonical request text.
 * @returns {Buffer} the raw signature.
 */
function signCanonical(privateKey, canonical) {
  const data = Buffer.from(canonical, 'utf8')
  const type = privateKey?.asymmetricKeyType
  if (type === 'ed25519') return sign(null, data, privateKey)
  if (type === 'rsa') {
    return sign('sha256', data, {
      key: privateKey,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
    })
  }
  throw new Error(`不支持的签名密钥类型 "${String(type)}"；请使用以下算法之一：${SUPPORTED_ALGORITHMS.join(', ')}`)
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
function verifyRequest({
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
    return { ok: false, code: 'unauthorized', reason: '缺少 X-Guild-Auth 请求头' }
  }
  let parsed
  try {
    parsed = parseAuthToken(token)
  } catch (error) {
    return { ok: false, code: 'unauthorized', reason: `认证令牌格式错误：${String(error?.message ?? error)}` }
  }
  if (Math.abs(now / 1000 - parsed.timestamp) > maxSkewSeconds) {
    return { ok: false, code: 'unauthorized', reason: 'timestamp 超出允许的时钟偏差范围' }
  }
  if (parsed.fingerprint !== peer.fingerprint) {
    return { ok: false, code: 'unauthorized', reason: '密钥 fingerprint 与受信任公钥不匹配' }
  }
  if (nonceCache.has(parsed.nonce)) {
    return { ok: false, code: 'unauthorized', reason: 'nonce 已被使用过' }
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
    valid = verifyCanonical(peer.publicKey, canonical, Buffer.from(parsed.signature, 'base64url'))
  } catch {
    valid = false
  }
  if (!valid) {
    return {
      ok: false,
      code: 'unauthorized',
      reason: `${String(peer.publicKey?.asymmetricKeyType ?? '未知')} signature 验证失败`,
    }
  }
  nonceCache.add(parsed.nonce)
  return { ok: true }
}

/**
 * Verify one signature with the trusted peer key. The key's own type decides
 * the algorithm (there is no algorithm field on the wire), so both sides may
 * configure different `auth` values. An unsupported key type fails closed.
 * @param {object} publicKey - the trusted peer's Ed25519 or RSA public KeyObject.
 * @param {string} canonical - the canonical request text.
 * @param {Buffer} signature - the raw signature bytes.
 * @returns {boolean} whether the signature is valid.
 */
function verifyCanonical(publicKey, canonical, signature) {
  const data = Buffer.from(canonical, 'utf8')
  const type = publicKey?.asymmetricKeyType
  if (type === 'ed25519') return verify(null, data, publicKey, signature)
  if (type === 'rsa') {
    return verify('sha256', data, {
      key: publicKey,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
    }, signature)
  }
  throw new Error(`不支持的公钥类型 "${String(type)}"；请使用以下算法之一：${SUPPORTED_ALGORITHMS.join(', ')}`)
}

/**
 * Bounded nonce cache for replay protection.
 * @param {{ ttlMs?: number, max?: number, now?: () => number }} [options]
 */
function createNonceCache({ ttlMs = 10 * 60 * 1000, max = 10000, now = Date.now } = {}) {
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

/** Public helpers and constants for this module. */
export const keys = Object.freeze({
  SUPPORTED_ALGORITHMS,
  defaultKeyFile,
  publicKeyFileFor,
  fingerprintOfDer,
  loadOrCreateIdentity,
  parsePublicKey,
  peerPublicKey,
  canonicalRequest,
  encodeAuthToken,
  parseAuthToken,
  signRequest,
  verifyRequest,
  createNonceCache,
})
