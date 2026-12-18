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
 * The receiver only depends on `name`, `perNode`, and
 * `authenticate(request)`; `SignedRequestAuth` is the single provider.
 * @module dsh-session-guild/lib/runtime/auth
 */

import { keys } from '../shared/keys.js'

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
 * Build the outbound auth handle for one node identity. Every remote call
 * signs with this identity; `client` reads it from the request options.
 * @param {object} identity - this node's loaded signing identity.
 * @returns {() => object} a getter returning that identity.
 */
function outbound(identity) {
  return () => identity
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
export class SignedRequestAuth {
  /**
   * @param {{ nodes?: Array<{ id: string, name: string, publicKey?: string, publicKeyFile?: string }> }} config
   */
  constructor({ nodes = [] } = {}) {
    this.nodes = nodes.map(peer => {
      const parsed = keys.peerPublicKey(peer)
      return { id: peer.id, name: peer.name, publicKey: parsed.publicKey, fingerprint: parsed.fingerprint }
    })
    this.nonceCache = keys.createNonceCache()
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
    const result = keys.verifyRequest({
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

export const auth = Object.freeze({ nodeIdOf, outbound })
