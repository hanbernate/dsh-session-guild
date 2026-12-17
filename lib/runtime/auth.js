/**
 * Authentication provider for the guild receiver route.
 *
 * The community guild protocol has exactly one credential: a signed request
 * (Ed25519 or RSA — the key's own type decides, see `keys.js`). This node has
 * one key pair (its private half never leaves the machine), and each trusted
 * peer has its registered public key in `remote[]`. The caller presents only
 * `X-Guild-Node` and `X-Guild-Auth`; the provider looks up the peer's public
 * key by node id and verifies the token.
 *
 * A future DSH remote-connection provider can implement the same
 * `AuthProvider` contract and be selected with the top-level `auth`, without
 * touching the HTTP server, the tools, or the permission policy.
 * @module dsh-session-guild/lib/runtime/auth
 */

import { AuthProvider } from './contracts.js'
import { createNonceCache, peerPublicKey, verifyRequest } from '../shared/keys.js'

/**
 * Read the caller's node id from `X-Guild-Node` (Node lower-cases header
 * names; plain test objects may keep the canonical spelling).
 * @param {Record<string, unknown> | undefined} headers - request headers.
 * @returns {string | undefined} the presented node id.
 */
export function nodeIdOf(headers) {
  if (headers === undefined || headers === null) return undefined
  const raw = headers['x-guild-node'] ?? headers['X-Guild-Node']
  if (typeof raw !== 'string') return undefined
  const id = raw.trim()
  return id === '' ? undefined : id
}

/**
 * Signed-request authentication (Ed25519 or RSA).
 *
 * The caller signs the canonical request with its private key; this provider
 * looks up the trusted public key by `X-Guild-Node`, checks the token's
 * fingerprint, timestamp and nonce, and verifies the signature with that key's
 * own algorithm. No secret is shared, and the two sides may choose different
 * `auth` values.
 */
export class SignedRequestAuth extends AuthProvider {
  /**
   * @param {{ nodes?: Array<{ id: string, name: string, publicKey?: string, publicKeyFile?: string }> }} config
   */
  constructor({ nodes = [] } = {}) {
    super()
    this.nodes = nodes.map(peer => {
      const parsed = peerPublicKey(peer)
      return { id: peer.id, name: peer.name, publicKey: parsed.publicKey, fingerprint: parsed.fingerprint }
    })
    this.nonceCache = createNonceCache()
  }

  get name() {
    return 'signed-request'
  }

  get perNode() {
    return this.nodes.length > 0
  }

  async authenticate(request) {
    const nodeId = nodeIdOf(request?.headers)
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
    const result = verifyRequest({
      peer,
      method: request.method,
      path: request.path,
      headers: request.headers,
      body: request.body,
      nonceCache: this.nonceCache,
    })
    if (!result.ok) {
      return { code: 'unauthorized', reason: `节点 "${nodeId}" 的签名被拒绝：${result.reason}` }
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

/**
 * Build the configured authentication provider. The guild protocol implements
 * signed requests only: the trusted peers come from `remote[]` entries that
 * carry a public key, and each key verifies with its own algorithm. A null
 * top-level `auth` (an unsupported configured value) is a hard configuration
 * error rather than a silent downgrade.
 * @param {object} settings - normalized row config.
 * @returns {AuthProvider} an implementation of the auth contract.
 */
export function createAuthProvider(settings) {
  if (settings?.auth == null) {
    throw new Error(
      `auth "${String(settings?.auth)}" 不受支持；请把 auth 设为受支持的算法之一，`
      + '并在 remote[] 中登记每个节点的 publicKey。',
    )
  }
  return new SignedRequestAuth({ nodes: settings?.receiver?.trustedNodes ?? [] })
}
