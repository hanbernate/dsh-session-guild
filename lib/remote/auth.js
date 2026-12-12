/**
 * Authentication providers for the guild control route.
 *
 * The v1 provider is a static token table: either one shared token (the
 * one-sided configuration where the peer only knows the initiator's token) or
 * one token per peer (which lets the receiver attribute and revoke a peer).
 * A future DSH 0.2.3 remote-connection provider implements the same
 * `AuthProvider` contract and is selected with `control.auth`, without touching
 * the HTTP server, the tools, or the permission policy.
 * @module dsh-session-guild/lib/remote/auth
 */

import { AuthProvider } from './contracts.js'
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
 * Static token authentication.
 *
 * Every candidate is compared, so the time spent does not reveal which token
 * matched. A shared token yields a single `shared` principal: the caller's
 * self-declared node id is informational, not authenticated. Per-peer tokens
 * yield the configured peer principal and make ownership checks possible.
 */
export class StaticTokenAuth extends AuthProvider {
  /**
   * @param {{ sharedToken?: string, peers?: Array<{ id: string, name: string, token: string }> }} config
   */
  constructor({ sharedToken = '', peers = [] } = {}) {
    super()
    this.sharedToken = sharedToken
    this.peers = peers
  }

  get name() {
    return 'static-token'
  }

  get perPeer() {
    return this.peers.length > 0
  }

  /**
   * @param {{ headers?: Record<string, unknown> }} request - control request.
   * @returns {Promise<{ principal: object } | { code: string, reason: string }>}
   */
  async authenticate(request) {
    const token = bearerToken(request?.headers)
    if (token === undefined) {
      return {
        code: 'unauthorized',
        reason: 'missing Authorization: Bearer <token>; the peer must configure its token and the initiator its peer entry',
      }
    }
    let matched
    for (const peer of this.peers) {
      if (secretEqual(token, peer.token) && matched === undefined) matched = peer
    }
    if (matched !== undefined) {
      return {
        principal: {
          id: matched.id,
          name: matched.name,
          source: 'static-token',
          scopes: ['guild'],
        },
      }
    }
    if (this.sharedToken !== '' && secretEqual(token, this.sharedToken)) {
      return {
        principal: {
          id: 'shared',
          name: 'shared-token',
          source: 'static-token',
          scopes: ['guild'],
        },
      }
    }
    return {
      code: 'unauthorized',
      reason: 'token rejected; compare the initiator peer.token with the receiver control.token (or control.peers[].token)',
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
    return new StaticTokenAuth({ sharedToken: control?.token ?? '', peers: control?.peers ?? [] })
  }
  throw new Error(
    `control.auth "${String(control.auth)}" is not implemented yet; only "static" is available. `
    + 'The DSH 0.2.3 remote-auth provider implements the same contract (lib/remote/contracts.js) and can be added without changing the tools.',
  )
}
