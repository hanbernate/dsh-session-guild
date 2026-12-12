/**
 * Authentication providers for the guild control route.
 *
 * The v1 provider is a static identity table: this node has one identity token
 * (presented outbound as `X-Guild-Node` + `Authorization: Bearer`), and each
 * trusted peer has its own token (verified inbound by matching the presented
 * node id). There is no shared token. A future DSH 0.2.3 remote-connection
 * provider implements the same
 * `AuthProvider` contract and is selected with `control.auth`, without touching
 * the HTTP server, the tools, or the permission policy.
 * @module dsh-session-guild/lib/remote/auth
 */

import { AuthProvider } from './contracts.js'
import { createNonceCache, peerPublicKey, verifyRequest } from './keys.js'
import { secretEqual } from './protocol.js'

/**
 * Read `Authorization: Bearer <token>` from Node request headers.
 * @param {Record<string, unknown> | undefined} headers - request headers.
 * @returns {string | undefined} the presented token.
 */
export function bearerToken(headers) {
  if (headers === undefined || headers === null) return undefined
  const raw = headers.authorization ?? headers.Authorization
  if (typeof raw !== 'string') return undefined
  const match = /^Bearer\s+(.+)$/iu.exec(raw.trim())
  return match === null ? undefined : match[1].trim()
}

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
 * Static identity authentication.
 *
 * The caller presents `X-Guild-Node` and its own identity token. The provider
 * finds the trusted peer with that id and compares the token in constant time;
 * the resulting principal is that peer, so quest ownership is per node.
 */
export class StaticTokenAuth extends AuthProvider {
  /**
   * @param {{ peers?: Array<{ id: string, name: string, token: string }> }} config
   */
  constructor({ peers = [] } = {}) {
    super()
    this.peers = peers
  }

  get name() {
    return 'static-token'
  }

  get perPeer() {
    return this.peers.length > 0
  }

  /**
   * Authenticate `X-Guild-Node` + `Authorization: Bearer <that node's token>`.
   * The token is the caller's own identity token, never a shared secret and
   * never this node's token.
   * @param {{ headers?: Record<string, unknown> }} request - control request.
   * @returns {Promise<{ principal: object } | { code: string, reason: string }>}
   */
  async authenticate(request) {
    const nodeId = nodeIdOf(request?.headers)
    if (nodeId === undefined) {
      return {
        code: 'unauthorized',
        reason: 'missing X-Guild-Node header; every peer presents its own node id and identity token',
      }
    }
    const token = bearerToken(request?.headers)
    if (token === undefined) {
      return {
        code: 'unauthorized',
        reason: `peer "${nodeId}" presented no Authorization: Bearer token`,
      }
    }
    const peer = this.peers.find(candidate => candidate.id === nodeId)
    if (peer === undefined || !secretEqual(token, peer.token)) {
      return {
        code: 'unauthorized',
        reason: `peer "${nodeId}" did not match a trusted identity; compare its control.token with this node's peers[].token (or control.peers[].token)`,
      }
    }
    return {
      principal: {
        id: peer.id,
        name: peer.name,
        source: 'static-token',
        scopes: ['guild'],
      },
    }
  }
}

/**
 * Ed25519 request authentication.
 *
 * The caller signs the canonical request with its private key; this provider
 * looks up the trusted public key by `X-Guild-Node`, checks timestamp/nonce/
 * fingerprint, and verifies the signature. No secret is shared.
 */
export class Ed25519Auth extends AuthProvider {
  /**
   * @param {{ peers?: Array<{ id: string, name: string, publicKey?: string, publicKeyFile?: string }> }} config
   */
  constructor({ peers = [] } = {}) {
    super()
    this.peers = peers.map(peer => {
      const parsed = peerPublicKey(peer)
      return { id: peer.id, name: peer.name, publicKey: parsed.publicKey, fingerprint: parsed.fingerprint }
    })
    this.nonceCache = createNonceCache()
  }

  get name() {
    return 'ed25519'
  }

  get perPeer() {
    return this.peers.length > 0
  }

  async authenticate(request) {
    const nodeId = nodeIdOf(request?.headers)
    if (nodeId === undefined) {
      return {
        code: 'unauthorized',
        reason: 'missing X-Guild-Node header; every peer presents its node id and signature',
      }
    }
    const peer = this.peers.find(candidate => candidate.id === nodeId)
    if (peer === undefined) {
      return {
        code: 'unauthorized',
        reason: `peer "${nodeId}" is not in the trusted public-key list`,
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
      return { code: 'unauthorized', reason: `peer "${nodeId}" signature rejected: ${result.reason}` }
    }
    return {
      principal: {
        id: peer.id,
        name: peer.name,
        source: 'ed25519',
        scopes: ['guild'],
      },
    }
  }
}

/**
 * Build the configured authentication provider.
 * @param {object} control - normalized `control` config.
 * @returns {AuthProvider} an implementation of the auth contract.
 */
export function createAuthProvider(control) {
  if (control?.auth === undefined || control.auth === 'static') {
    return new StaticTokenAuth({ peers: control?.trustedPeers ?? [] })
  }
  if (control.auth === 'ed25519') {
    return new Ed25519Auth({ peers: control?.trustedPeers ?? [] })
  }
  throw new Error(
    `control.auth "${String(control.auth)}" is not implemented; use "static" or "ed25519". `
    + 'The DSH 0.2.3 remote-auth provider implements the same contract (lib/remote/contracts.js) and can be added without changing the tools.',
  )
}
