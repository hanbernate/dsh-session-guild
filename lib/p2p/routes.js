/**
 * Direct plugin↔plugin implementation operations.
 *
 * One entry of `remote[]` calls another DSH node's own receiver route:
 * `GET /workspaces`, `POST /commissions`, `POST /commissions/status` and the
 * append/resume operations. There is no single-commission GET; batch query is
 * the only read path. Everything shared with the guild-server implementation
 * (auth headers, TLS, timeouts, typed errors) lives in `client.js`; this module
 * only owns which routes a *direct* implementation uses and how its responses
 * are shaped.
 *
 * The caller (`peers.js`) resolves records and labels; each function here
 * takes an already-normalized peer plus this node's outbound identity.
 * @module dsh-session-guild/lib/p2p/routes
 */

import { client } from '../shared/client.js'
import { endpoints } from './endpoints.js'
import { RemoteNodeError } from '../shared/protocol.js'

/**
 * @typedef {import('./peers.js').PeerConfig} PeerConfig
 * @typedef {import('../../types/domain.js').AuthIdentity} AuthIdentity
 * @typedef {{
 *   commissionId: string,
 *   workspace: string,
 *   title: string,
 *   commission: string,
 *   sandboxPermission?: string | null,
 *   client?: Record<string, unknown>,
 *   group?: string,
 *   access?: string,
 *   routing: { reason: string, source: 'user_selected' | 'model_inferred' },
 *   files?: import('../../types/domain.js').FileRef[],
 * }} PublishRequest
 * @typedef {{
 *   commissionId: string,
 *   message: string,
 *   round?: number,
 *   client?: Record<string, unknown>,
 *   guild?: Record<string, unknown>,
 *   files?: import('../../types/domain.js').FileRef[],
 * }} AppendRequest
 * @typedef {{
 *   ok?: boolean,
 *   commissionId?: string,
 *   commissionSessionId?: string,
 *   title?: string,
 *   workspace?: { id?: string, title?: string, [key: string]: unknown },
 *   sandboxPermission?: string,
 *   group?: string,
 *   access?: string,
 *   files?: import('../../types/domain.js').FileRef[],
 *   duplicate?: boolean,
 *   notes?: string[],
 *   [key: string]: unknown,
 * }} PublishResponse
 * @typedef {{
 *   ok?: boolean,
 *   commissionId?: string,
 *   commissionSessionId?: string,
 *   round?: number,
 *   [key: string]: unknown,
 * }} AppendResponse
 * @typedef {{
 *   ok?: boolean,
 *   commissionId?: string,
 *   commissionSessionId?: string,
 *   restored?: boolean,
 *   delivered?: boolean,
 *   [key: string]: unknown,
 * }} ResumeResponse
 * @typedef {{
 *   ok?: boolean,
 *   commissions?: Array<Record<string, unknown>>,
 *   [key: string]: unknown,
 * }} ReconcileResponse
 */

/**
 * Human label used in model-facing errors.
 * @param {PeerConfig} peer
 * @returns {string}
 */
function label(peer) {
  return `远端节点「${peer.name}」(${peer.id})`
}

/**
 * A request target using the configured endpoint path rather than a shared prefix.
 * @param {PeerConfig} peer
 * @param {import('./endpoints.js').EndpointName} endpoint
 * @param {Record<string, string>} [params]
 * @returns {{ node: PeerConfig, route: string }}
 */
function requestFor(peer, endpoint, params) {
  return {
    node: { ...peer, path: '' },
    route: endpoints.clientRoute(peer, endpoint, params),
  }
}

/**
 * Pull the commission id out of one reconcile item (object or bare string)
 * without changing the existing stringification.
 * @param {unknown} item
 * @returns {string}
 */
function itemCommissionId(item) {
  if (item !== null && typeof item === 'object') {
    return String(/** @type {Record<string, unknown>} */ (item).commissionId ?? item ?? '')
  }
  return String(item ?? '')
}

/** The direct-implementation operations. */
export const routes = Object.freeze({
  kind: 'direct',

  /**
   * `GET /workspaces` — the peer's exposed workspace list (ids and titles).
   * @param {PeerConfig} peer
   * @param {AuthIdentity} auth
   * @returns {Promise<{ workspaces: object[], nodes: object[] }>} direct peers
   *   have no node grouping, so `nodes` is empty.
   */
  async listWorkspaces(peer, auth) {
    const request = requestFor(peer, 'workspaces')
    const body = await client.requestJson(request.node, { route: request.route, auth })
    if (!Array.isArray(body?.workspaces)) {
      throw new RemoteNodeError(
        `${label(peer)} 的 /workspaces 响应缺少 workspaces 数组；检查两端插件版本`,
        { code: 'protocol', peer: peer.id, url: peer.url },
      )
    }
    return { workspaces: body.workspaces, nodes: [] }
  },

  /**
   * `POST /commissions` — publish one commission (the peer creates the Session).
   * @param {PeerConfig} peer
   * @param {PublishRequest} payload
   * @param {AuthIdentity} auth
   * @returns {Promise<PublishResponse>}
   */
  async publish(peer, payload, auth) {
    const request = requestFor(peer, 'commissions')
    return /** @type {PublishResponse} */ (await client.requestJson(request.node, {
      method: 'POST',
      route: request.route,
      body: payload,
      auth,
    }))
  },

  /**
   * `POST /commissions/status` — batch query/reconcile by commission ids.
   * @param {PeerConfig} peer
   * @param {unknown[]} items
   * @param {AuthIdentity} auth
   * @returns {Promise<ReconcileResponse>}
   */
  async reconcile(peer, items, auth) {
    const request = requestFor(peer, 'commissionStatus')
    return /** @type {ReconcileResponse} */ (await client.requestJson(request.node, {
      method: 'POST',
      route: request.route,
      body: { commissionIds: items.map(itemCommissionId) },
      timeoutMs: peer.timeoutMs,
      auth,
    }))
  },

  /**
   * `POST /commissions/{commissionId}/append` — deliver a follow-up or open a round.
   * @param {PeerConfig} peer
   * @param {string} commissionId
   * @param {AppendRequest} body
   * @param {AuthIdentity} auth
   * @returns {Promise<AppendResponse>}
   */
  async append(peer, commissionId, body, auth) {
    const request = requestFor(peer, 'append', { commissionId })
    return /** @type {AppendResponse} */ (await client.requestJson(request.node, {
      method: 'POST',
      route: request.route,
      body,
      auth,
    }))
  },

  /**
   * `POST /commissions/{commissionId}/resume` — wake or restore the agent.
   * @param {PeerConfig} peer
   * @param {string} commissionId
   * @param {{ commissionId?: string }} body
   * @param {AuthIdentity} auth
   * @returns {Promise<ResumeResponse>}
   */
  async resume(peer, commissionId, body, auth) {
    const request = requestFor(peer, 'resume', { commissionId })
    return /** @type {ResumeResponse} */ (await client.requestJson(request.node, {
      method: 'POST',
      route: request.route,
      body,
      auth,
    }))
  },

})
