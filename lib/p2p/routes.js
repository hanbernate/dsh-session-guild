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

/** Human label used in model-facing errors. */
function label(peer) {
  return `远端节点「${peer.name}」(${peer.id})`
}

/** A request target using the configured endpoint path rather than a shared prefix. */
function requestFor(peer, endpoint, params) {
  return {
    node: { ...peer, path: '' },
    route: endpoints.clientRoute(peer, endpoint, params),
  }
}

/** The direct-implementation operations. */
export const routes = Object.freeze({
  kind: 'direct',

  /**
   * `GET /workspaces` — the peer's exposed workspace list (ids and titles).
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

  /** `POST /commissions` — publish one commission (the peer creates the Session). */
  async publish(peer, payload, auth) {
    const request = requestFor(peer, 'commissions')
    return await client.requestJson(request.node, {
      method: 'POST',
      route: request.route,
      body: payload,
      auth,
    })
  },

  /** `POST /commissions/status` — batch query/reconcile by commission ids. */
  async reconcile(peer, items, auth) {
    const request = requestFor(peer, 'commissionStatus')
    return await client.requestJson(request.node, {
      method: 'POST',
      route: request.route,
      body: { commissionIds: items.map(item => String(item?.commissionId ?? item ?? '')) },
      timeoutMs: peer.timeoutMs,
      auth,
    })
  },

  /** `POST /commissions/{commissionId}/append` — deliver a follow-up or open a round. */
  async append(peer, commissionId, body, auth) {
    const request = requestFor(peer, 'append', { commissionId })
    return await client.requestJson(request.node, {
      method: 'POST',
      route: request.route,
      body,
      auth,
    })
  },

  /** `POST /commissions/{commissionId}/resume` — wake or restore the agent. */
  async resume(peer, commissionId, body, auth) {
    const request = requestFor(peer, 'resume', { commissionId })
    return await client.requestJson(request.node, {
      method: 'POST',
      route: request.route,
      body,
      auth,
    })
  },

})
