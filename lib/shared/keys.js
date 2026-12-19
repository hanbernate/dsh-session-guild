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
 * Request identity is four headers:
 * - `X-Guild-Node`        the caller's configured node id
 * - `X-Guild-Auth`        `<METHOD>.<path+query>.<base64url SHA-256 of body>.<Unix seconds>`
 * - `X-Guild-Nonce`       a fresh high-entropy random string per request (base64url, 16-64 chars)
 * - `X-Guild-Signature`   signature over `<X-Guild-Node>.<X-Guild-Auth>.<X-Guild-Nonce>`
 *
 * There is no shared token and no algorithm field; the trusted peer key's own
 * type decides Ed25519 or RSA-PSS/SHA-256 verification. The signature input is
 * the node id, a dot, the exact auth header value, a dot, and the nonce; the
 * auth value binds the method, path+query, body hash and timestamp, and the
 * nonce makes every signed request distinct so a receiver can reject replays.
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
import { dirname, join } from 'node:path'
import { common } from './common.js'

/** The signature algorithms this module generates and verifies. */
const SUPPORTED_ALGORITHMS = Object.freeze(['ed25519', 'rsa'])

/** RSA modulus size for a generated identity: Node's recommended minimum. */
const RSA_MODULUS_LENGTH = 2048

/**
 * Generate a new identity private key for one supported algorithm.
 * @param {string} algorithm - configured key algorithm.
 * @returns {object} generated private KeyObject.
 */
function generateIdentityKey(algorithm) {
  return algorithm === 'rsa'
    ? generateKeyPairSync('rsa', { modulusLength: RSA_MODULUS_LENGTH }).privateKey
    : generateKeyPairSync('ed25519').privateKey
}

/**
 * Default private key file under the Harness home.
 * @returns {string}
 */
function defaultKeyFile() {
  return join(common.harnessHome(), 'session-guild', 'node-key.pem')
}

/**
 * Public key file beside the private key: `node-key.pub`.
 * @param {string} privateKeyFile - private key path.
 * @returns {string}
 */
function publicKeyFileFor(privateKeyFile) {
  return `${privateKeyFile.replace(/\.pem$/u, '')}.pub`
}

/**
 * SHA-256 fingerprint of one SPKI DER public key.
 * @param {Buffer | string} der - DER bytes or base64 text.
 * @returns {string}
 */
function fingerprintOfDer(der) {
  return createHash('sha256').update(der).digest('base64url')
}

/**
 * Normalize a KeyObject into the facts the wire needs.
 * @param {object} publicKey - public KeyObject.
 * @returns {{ publicKey: object, der: Buffer | string, base64: string, fingerprint: string }}
 */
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
 * @param {{ id?: string, publicKey?: string, publicKeyFile?: string }} entry - peer config.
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
 * SHA-256 of the raw request body bytes, unpadded base64url.
 * @param {unknown} body - raw request body.
 * @returns {string}
 */
function bodyHashOf(body) {
  const bodyBytes = Buffer.isBuffer(body)
    ? body
    : body === undefined || body === null
      ? Buffer.alloc(0)
      : Buffer.from(String(body), 'utf8')
  return createHash('sha256').update(bodyBytes).digest('base64url')
}

/**
 * Signature input: `<nodeId>.<X-Guild-Auth value>.<X-Guild-Nonce value>`.
 * @param {unknown} nodeId - node id.
 * @param {unknown} auth - auth header value.
 * @param {unknown} nonce - nonce header value.
 * @returns {string}
 */
function signatureInput(nodeId, auth, nonce) {
  return `${String(nodeId)}.${String(auth)}.${String(nonce)}`
}

const BODY_HASH = /^[A-Za-z0-9_-]{43}$/u
const BASE64URL = /^[A-Za-z0-9_-]+$/u

/** Random bytes per generated request nonce (16 bytes -> 22 base64url chars). */
const NONCE_BYTES = 16

/** Accepted `X-Guild-Nonce` shape: unpadded base64url, 16-64 characters. */
const NONCE = /^[A-Za-z0-9_-]{16,64}$/u

/**
 * Encode `X-Guild-Auth`: `<METHOD>.<path+query>.<bodyhash>.<timestamp>`.
 * @param {{ method: string, path: string, bodyHash: string, timestamp: number|string }} parts
 * @returns {string}
 */
function encodeAuthToken({ method, path, bodyHash, timestamp }) {
  return `${String(method).toUpperCase()}.${path}.${bodyHash}.${timestamp}`
}

/**
 * Parse `X-Guild-Auth` (`<METHOD>.<path+query>.<bodyhash>.<timestamp>`).
 * The path is everything between the method and the fixed-width body hash, so
 * literal dots in a path are preserved.
 * @param {unknown} value - raw header value.
 * @returns {{ method: string, path: string, bodyHash: string, timestamp: number }}
 */
function parseAuthToken(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('缺少 X-Guild-Auth 请求头')
  }
  const raw = value.trim()
  const parts = raw.split('.')
  if (parts.length < 4) throw new Error('X-Guild-Auth 必须由 method、path、bodyhash 和 timestamp 四段组成')
  const method = parts[0]
  const timestampText = parts.at(-1)
  const bodyHash = parts.at(-2)
  const path = parts.slice(1, -2).join('.')
  if (!/^[A-Z]+$/u.test(method)) throw new Error('X-Guild-Auth 的 method 无效')
  if (!path.startsWith('/')) throw new Error('X-Guild-Auth 的 path 必须以 / 开头')
  if (!BODY_HASH.test(bodyHash)) throw new Error('X-Guild-Auth 的 bodyhash 不是 base64url SHA-256 值')
  if (!/^\d{1,16}$/u.test(timestampText)) throw new Error('X-Guild-Auth 的 timestamp 不是 Unix 秒级时间值')
  const timestamp = Number(timestampText)
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new Error('X-Guild-Auth 的 timestamp 不是 Unix 秒级时间值')
  }
  return { method, path, bodyHash, timestamp }
}

/**
 * Sign one outbound request.
 * @param {{
 *   nodeId: string,
 *   privateKey: object,
 *   method: string,
 *   path: string,
 *   body?: string,
 * }} request - request facts.
 * @returns {Record<string, string>} signing headers.
 */
function signRequest({ nodeId, privateKey, method, path, body }) {
  if (typeof method !== 'string' || method.trim() === '') throw new Error('签名请求缺少 method')
  if (typeof path !== 'string' || path === '') throw new Error('签名请求缺少 path')
  const timestamp = String(Math.floor(Date.now() / 1000))
  const bodyHash = bodyHashOf(body)
  const nonce = randomBytes(NONCE_BYTES).toString('base64url')
  const auth = encodeAuthToken({ method, path, bodyHash, timestamp })
  const signature = signCanonical(privateKey, signatureInput(nodeId, auth, nonce)).toString('base64url')
  return {
    'x-guild-node': nodeId,
    'x-guild-auth': auth,
    'x-guild-nonce': nonce,
    'x-guild-signature': signature,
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

/**
 * Header value from Node's lowercase header object or a plain object.
 * @param {Record<string, unknown> | undefined} headers - request headers.
 * @param {string} name - lowercase header name.
 * @returns {unknown}
 */
function headerOf(headers, name) {
  return headers?.[name] ?? headers?.[name.replace(/(^|-)([a-z])/gu, (_, dash, letter) => `${dash}${letter.toUpperCase()}`)]
}

/**
 * Verify one inbound signed request.
 * @param {{
 *   peer: { publicKey: object, fingerprint?: string },
 *   method: string,
 *   path: string,
 *   headers: Record<string, unknown>,
 *   body?: string,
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
  maxSkewSeconds = 300,
  now = Date.now(),
}) {
  const rawNodeId = headerOf(headers, 'x-guild-node')
  if (typeof rawNodeId !== 'string' || rawNodeId.trim() === '') {
    return { ok: false, code: 'unauthorized', reason: '缺少 X-Guild-Node 请求头' }
  }
  const nodeId = rawNodeId.trim()
  const token = headerOf(headers, 'x-guild-auth')
  if (typeof token !== 'string' || token.trim() === '') {
    return { ok: false, code: 'unauthorized', reason: '缺少 X-Guild-Auth 请求头' }
  }
  const rawSignature = headerOf(headers, 'x-guild-signature')
  if (typeof rawSignature !== 'string' || rawSignature.trim() === '') {
    return { ok: false, code: 'unauthorized', reason: '缺少 X-Guild-Signature 请求头' }
  }
  const rawNonce = headerOf(headers, 'x-guild-nonce')
  if (typeof rawNonce !== 'string' || rawNonce.trim() === '') {
    return { ok: false, code: 'unauthorized', reason: '缺少 X-Guild-Nonce 请求头' }
  }
  const nonce = rawNonce.trim()
  if (!NONCE.test(nonce)) {
    return { ok: false, code: 'unauthorized', reason: 'X-Guild-Nonce 不是合法的 base64url 随机串（16-64 字符）' }
  }
  let parsed
  try {
    parsed = parseAuthToken(token)
  } catch (error) {
    return { ok: false, code: 'unauthorized', reason: `认证令牌格式错误：${common.errorText(error)}` }
  }
  if (Math.abs(now / 1000 - parsed.timestamp) > maxSkewSeconds) {
    return { ok: false, code: 'unauthorized', reason: 'timestamp 超出允许的时钟偏差范围' }
  }
  if (parsed.method !== String(method).toUpperCase()) {
    return { ok: false, code: 'unauthorized', reason: 'method 与 X-Guild-Auth 不匹配' }
  }
  if (parsed.path !== path) {
    return { ok: false, code: 'unauthorized', reason: 'path 与 X-Guild-Auth 不匹配' }
  }
  if (parsed.bodyHash !== bodyHashOf(body)) {
    return { ok: false, code: 'unauthorized', reason: 'bodyhash 与请求体不匹配' }
  }
  const signatureText = rawSignature.trim()
  if (!BASE64URL.test(signatureText)) {
    return { ok: false, code: 'unauthorized', reason: 'X-Guild-Signature 不是 base64url 编码' }
  }
  const input = signatureInput(nodeId, token.trim(), nonce)
  let valid = false
  try {
    const signature = Buffer.from(signatureText, 'base64url')
    valid = verifyCanonical(peer.publicKey, input, signature)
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

/** Public helpers and constants for this module. */
export const keys = Object.freeze({
  SUPPORTED_ALGORITHMS,
  defaultKeyFile,
  publicKeyFileFor,
  fingerprintOfDer,
  loadOrCreateIdentity,
  parsePublicKey,
  peerPublicKey,
  bodyHashOf,
  signatureInput,
  encodeAuthToken,
  parseAuthToken,
  signRequest,
  verifyRequest,
})
