/**
 * Authentication provider for the guild receiver route.
 *
 * The community guild protocol has exactly one credential: a signed request
 * (Ed25519 or RSA — the key's own type decides, see `keys.js`). This node has
 * one key pair (its private half never leaves the machine), and each trusted
 * peer has its registered public key in `remote[]`. The caller presents
 * `X-Guild-Node`, `X-Guild-Auth` (bodyhash + timestamp), `X-Guild-Nonce`, and
 * `X-Guild-Signature`; the provider looks up the peer's public key by node id,
 * verifies the signature (which covers the nonce), and rejects a nonce already
 * seen from that node within the timestamp window as a replay.
 *
 * The receiver only depends on `name`, `perNode`, and
 * `authenticate(request)`; `SignedRequestAuth` is the single provider.
 * @module dsh-session-guild/lib/runtime/auth
 */

import { keys } from '../shared/keys.js'

/**
 * A loaded node identity as the outbound signing routines consume it.
 * @typedef {import('../../types/domain.js').AuthIdentity & {
 *   privateKey?: import('node:crypto').KeyObject,
 *   publicKey?: import('node:crypto').KeyObject,
 * }} SigningIdentity
 */
/** @typedef {import('./contracts.js').GuildPrincipal} GuildPrincipal */

/**
 * One inbound request as seen by the authentication provider.
 * @typedef {Object} SignedRequest
 * @property {Record<string, unknown>} [headers] - request headers.
 * @property {string} [method] - HTTP method.
 * @property {string} [path] - request path plus query.
 * @property {string} [body] - raw body text.
 * @property {string} [remoteAddress] - peer socket address, when available.
 */

/**
 * Either the authenticated principal or a machine-readable refusal.
 * @typedef {{ principal: GuildPrincipal } | { code: 'unauthorized', reason: string }} AuthenticateResult
 */

/**
 * Read the caller's node id from `X-Guild-Node` (Node lower-cases header
 * names; plain test objects may keep the canonical spelling).
 * @param {Record<string, unknown> | undefined} headers - request headers.
 * @returns {string | undefined} the presented node id.
 */
function nodeIdOf(headers) {
  if (headers === undefined || headers === null) return undefined
  const raw = headers['x-guild-node'] ?? headers['X-Guild-Node']
  if (typeof raw !== 'string') return undefined
  const id = raw.trim()
  return id === '' ? undefined : id
}

/**
 * Read the replay nonce from `X-Guild-Nonce`, matching the same lowercase and
 * canonical spellings as `nodeIdOf`.
 * @param {Record<string, unknown> | undefined} headers - request headers.
 * @returns {string | undefined} the presented nonce.
 */
function nonceOf(headers) {
  if (headers === undefined || headers === null) return undefined
  const raw = headers['x-guild-nonce'] ?? headers['X-Guild-Nonce']
  if (typeof raw !== 'string') return undefined
  const nonce = raw.trim()
  return nonce === '' ? undefined : nonce
}

/**
 * Build the outbound auth handle for one node identity. Every remote call
 * signs with this identity; `client` reads it from the request options.
 * @param {SigningIdentity | undefined} identity - this node's loaded signing identity.
 * @returns {() => SigningIdentity | undefined} a getter returning that identity.
 */
function outbound(identity) {
  return () => identity
}

/**
 * Signed-request authentication (Ed25519 or RSA).
 *
 * The caller signs `<X-Guild-Node>.<X-Guild-Auth>.<X-Guild-Nonce>` with its
 * private key; this provider looks up the trusted public key by
 * `X-Guild-Node`, checks timestamp and bodyhash, verifies the signature with
 * that key's own algorithm, then records `(nodeId, nonce)` so the same signed
 * request cannot be accepted twice within the allowed clock-skew window. No
 * secret is shared, and the two sides may choose different `auth` values.
 */
export class SignedRequestAuth {
  /**
   * @param {{
   *   nodes?: Array<{ id: string, name: string, publicKey?: string, publicKeyFile?: string }>,
   *   maxSkewSeconds?: number,
   *   replayTtlMs?: number,
   *   pruneIntervalMs?: number,
   *   now?: () => number,
   * }} [config] - trusted peers plus optional replay-window tuning.
   */
  constructor({
    nodes = [],
    maxSkewSeconds = 300,
    replayTtlMs = maxSkewSeconds * 2 * 1000 + 60_000,
    pruneIntervalMs = Math.min(replayTtlMs, 60_000),
    now = Date.now,
  } = {}) {
    if (!Number.isFinite(maxSkewSeconds) || maxSkewSeconds < 0) {
      throw new Error('session-guild: maxSkewSeconds 必须是非负有限数')
    }
    if (!Number.isFinite(replayTtlMs) || replayTtlMs <= 0) {
      throw new Error('session-guild: replayTtlMs 必须是正有限数')
    }
    this.nodes = nodes.map(peer => {
      const parsed = keys.peerPublicKey(peer)
      return { id: peer.id, name: peer.name, publicKey: parsed.publicKey, fingerprint: parsed.fingerprint }
    })
    this.maxSkewSeconds = maxSkewSeconds
    this.replayTtlMs = replayTtlMs
    this.pruneIntervalMs = pruneIntervalMs
    this.now = typeof now === 'function' ? now : () => Number(now)
    /** @type {Map<string, number>} node id + nonce -> expiry (ms epoch). */
    this.seen = new Map()
    this.lastPruneAt = 0
    this.maxSeenEntries = 50_000
  }

  get name() {
    return 'signed-request'
  }

  get perNode() {
    return this.nodes.length > 0
  }

  /** Number of nonce slots currently held (expired slots are pruned lazily). */
  get pendingNonceCount() {
    return this.seen.size
  }

  /**
   * Drop nonce slots whose replay window has elapsed, then cap the map under
   * extreme load by evicting the oldest slots. Returns the number removed.
   * @param {number} [nowMs] - current time in milliseconds.
   * @returns {number} removed slot count.
   */
  pruneSeen(nowMs = this.now()) {
    let removed = 0
    for (const [key, expiresAt] of this.seen) {
      if (expiresAt <= nowMs) {
        this.seen.delete(key)
        removed += 1
      }
    }
    if (this.seen.size > this.maxSeenEntries) {
      let excess = this.seen.size - this.maxSeenEntries
      for (const key of this.seen.keys()) {
        if (excess <= 0) break
        this.seen.delete(key)
        excess -= 1
        removed += 1
      }
    }
    this.lastPruneAt = nowMs
    return removed
  }

  /**
   * Authenticate one signed inbound request.
   * @param {SignedRequest} request - request facts.
   * @returns {Promise<AuthenticateResult>} the principal, or an unauthorized refusal.
   */
  async authenticate(request) {
    const headers = request?.headers
    const nodeId = nodeIdOf(headers)
    if (nodeId === undefined) {
      return {
        code: 'unauthorized',
        reason: '缺少 X-Guild-Node 请求头；每个节点都会携带自己的 id 和签名令牌',
      }
    }
    const peer = this.nodes.find(candidate => candidate.id === nodeId)
    if (peer === undefined) {
      return {
        code: 'unauthorized',
        reason: `节点 "${nodeId}" 不在受信任公钥列表中`,
      }
    }
    const nowMs = this.now()
    const result = keys.verifyRequest({
      peer,
      method: request.method,
      path: request.path,
      headers,
      body: request.body,
      maxSkewSeconds: this.maxSkewSeconds,
      now: nowMs,
    })
    if (result.ok === false) {
      return { code: 'unauthorized', reason: `节点 "${nodeId}" 的签名被拒绝：${result.reason}` }
    }
    const nonce = nonceOf(headers)
    if (nonce === undefined) {
      return {
        code: 'unauthorized',
        reason: `节点 "${nodeId}" 的请求缺少 X-Guild-Nonce，无法防止重放`,
      }
    }
    // Everything from the lookup through `seen.set` is synchronous: with two
    // concurrent requests carrying the same nonce, the first one records it
    // before yielding, so the second cannot also pass.
    const key = JSON.stringify([peer.id, nonce])
    const expiresAt = this.seen.get(key)
    if (expiresAt !== undefined && expiresAt > nowMs) {
      return {
        code: 'unauthorized',
        reason: `节点 "${nodeId}" 的请求被拒绝：X-Guild-Nonce 已在允许时间窗内使用（重放）`,
      }
    }
    this.seen.set(key, nowMs + this.replayTtlMs)
    if (nowMs - this.lastPruneAt >= this.pruneIntervalMs || this.seen.size > this.maxSeenEntries) {
      this.pruneSeen(nowMs)
    }
    return {
      principal: {
        id: peer.id,
        name: peer.name,
        source: 'signed-request',
        scopes: ['guild'],
      },
    }
  }
}

export const auth = Object.freeze({ nodeIdOf, outbound })
