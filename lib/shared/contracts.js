/**
 * Stable contracts between the guild transport, authentication, and permission
 * policy.
 *
 * The transport (today a direct HTTP receiver route, later a relay service) must
 * not know how a caller is authenticated or which workspace/preset it may use;
 * the auth provider must not know HTTP routes; the policy must not know either.
 * Keeping the three apart is what makes a future official remote-auth
 * implementation a drop-in: it produces the same `GuildPrincipal`, and the same
 * `PermissionPolicy` decides what that principal may do.
 *
 * @module dsh-session-guild/lib/shared/contracts
 */

/** Actions a peer may ask for on the receiver route. */
export const GUILD_ACTIONS = Object.freeze([
  'list-workspaces',
  'publish',
  'status',
  'subscribe',
  'cancel',
  'append',
  'resume',
])

/**
 * @typedef {Object} GuildPrincipal
 * @property {string} id - stable peer/node id (the caller's receiver.nodeId).
 * @property {string} name - display name.
 * @property {'signed-request'|'dsh-remote'|'service'} source - how it was authenticated.
 * @property {string[]} [scopes] - optional action scopes.
 */

/**
 * @typedef {Object} PermissionRequest
 * @property {GuildPrincipal} principal - authenticated caller.
 * @property {string} action - one of {@link GUILD_ACTIONS}.
 * @property {{ workspaceId?: string, commissionId?: string }} resource - what the call touches.
 * @property {string|null} [requestedSandboxPermission] - preset the publisher asked for.
 */

/**
 * @typedef {Object} PermissionDecision
 * @property {boolean} allow - whether the call may proceed.
 * @property {string} [code] - `forbidden`, `unknown-permission`, `over-ceiling`, ...
 * @property {string} [reason] - model-facing explanation when denied.
 * @property {string} [grantedPermission] - preset the peer session must get.
 * @property {string} [sandbox] - sandbox mode of the granted preset.
 * @property {string[]} [notes] - non-fatal facts for the publish result.
 */

/**
 * Authentication contract: map one control request to a principal.
 *
 * Implementations: `SignedRequestAuth` today (Ed25519/RSA signed requests);
 * a `DshRemoteAuth` (or service-issued principal) can be added without
 * touching the HTTP server. The server only calls this method.
 */
export class AuthProvider {
  /** @returns {string} provider name for diagnostics. */
  get name() {
    return 'auth'
  }

  /**
   * @param {{ headers: Record<string, unknown>, method: string, path: string, remoteAddress?: string }} _request
   * @returns {Promise<{ principal: GuildPrincipal } | { code: string, reason: string }>}
   */
  async authenticate(_request) {
    throw new Error('AuthProvider.authenticate is not implemented')
  }

  /** Whether the provider maps individual peers (so the server may enforce ownership). */
  get perPeer() {
    return false
  }
}

/**
 * Permission contract: validate an action's shape and decide which preset a
 * published commission starts with.
 *
 * Acceptance is not part of this contract: the receiving session's intelligence
 * judges a commission against its declared policy. Implementations:
 * `RemoteCatalogPolicy` today (the peer's own preset catalog plus its default);
 * `ServicePermissionPolicy` later.
 */
export class PermissionPolicy {
  /** @returns {string} policy name for diagnostics. */
  get name() {
    return 'policy'
  }

  /**
   * @param {PermissionRequest} _request
   * @returns {Promise<PermissionDecision>}
   */
  async evaluate(_request) {
    throw new Error('PermissionPolicy.evaluate is not implemented')
  }

  /**
   * The selectable presets of this peer, for display in errors and publish results.
   * @returns {Promise<Array<{ value: string, name?: string, sandbox?: string }>>}
   */
  async catalog() {
    return []
  }
}

/**
 * Build a denial decision.
 * @param {string} code - machine-readable reason.
 * @param {string} reason - model-facing explanation.
 * @returns {PermissionDecision}
 */
export function deny(code, reason) {
  return { allow: false, code, reason }
}

/**
 * Build an allow decision.
 * @param {Partial<PermissionDecision>} [extra] - granted preset and notes.
 * @returns {PermissionDecision}
 */
export function allow(extra = {}) {
  return { allow: true, ...extra }
}
