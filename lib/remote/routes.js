/**
 * Direct plugin↔plugin implementation operations.
 *
 * One entry of `remote[]` calls another DSH node's own receiver route with the
 * symmetric four-route contract: `GET /workspaces`, `POST /commissions`,
 * `GET /commissions/{id}` and `POST /commissions/status`. Everything shared with the
 * guild-server implementation (auth headers, TLS, timeouts, typed errors) lives in
 * `client.js`; this module only owns which routes a *direct* implementation uses, its
 * legacy `protocol` check, and how its responses are shaped.
 *
 * The caller (`peers.js`) resolves records and labels; each function here
 * takes an already-normalized peer plus this node's outbound identity.
 * @module dsh-session-guild/lib/remote/routes
 */

import { requestJson } from '../shared/client.js'
import { RemoteNodeError } from '../shared/protocol.js'

/** Human label used in model-facing errors. */
function label(peer) {
  return `远端节点「${peer.name}」(${peer.id})`
}

/** The direct plugin contract still carries this version field. */
const DIRECT_PROTOCOL_VERSION = 1

/**
 * The direct dialect keeps its legacy version check; guild-server responses
 * carry no `protocol` and never reach this function.
 */
function checked(peer, body) {
  if (body !== null && typeof body === 'object' && 'protocol' in body && body.protocol !== DIRECT_PROTOCOL_VERSION) {
    throw new RemoteNodeError(
      `${label(peer)} 的 guild 协议版本是 ${String(body.protocol)}，本机是 ${DIRECT_PROTOCOL_VERSION}；两端升级到同一版本`,
      { code: 'protocol', peer: peer.id, url: peer.url },
    )
  }
  return body
}

/** The four direct-implementation operations. */
export const directTarget = {
  kind: 'direct',

  /**
   * `GET /workspaces` — the peer's exposed workspace list (ids and titles).
   * @returns {Promise<{ workspaces: object[], nodes: object[] }>} direct peers
   *   have no node grouping, so `nodes` is empty.
   */
  async listWorkspaces(peer, auth) {
    const body = checked(peer, await requestJson(peer, { route: '/workspaces', auth }))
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
    return checked(peer, await requestJson(peer, { method: 'POST', route: '/commissions', body: payload, auth }))
  },

  /** `GET /commissions/{id}?commissionSessionId=` — one commission's status/report. */
  async status(peer, record, { timeoutMs } = {}, auth) {
    const commissionId = String(record.id)
    const sessionId = String(record.commissionSessionId ?? '')
    const query = sessionId === '' ? '' : `?commissionSessionId=${encodeURIComponent(sessionId)}`
    return checked(peer, await requestJson(peer, {
      route: `/commissions/${encodeURIComponent(commissionId)}${query}`,
      timeoutMs: timeoutMs ?? peer.timeoutMs,
      auth,
    }))
  },

  /** `POST /commissions/status` — batch reconcile after a link reconnects. */
  async reconcile(peer, items, auth) {
    return checked(peer, await requestJson(peer, {
      method: 'POST',
      route: '/commissions/status',
      body: { commissions: items },
      timeoutMs: peer.timeoutMs,
      auth,
    }))
  },

  /** `POST /commissions/{commissionId}/append` — deliver a follow-up or open a round. */
  async append(peer, commissionId, body, auth) {
    return checked(peer, await requestJson(peer, {
      method: 'POST',
      route: `/commissions/${encodeURIComponent(String(commissionId))}/append`,
      body,
      auth,
    }))
  },

  /** `POST /commissions/{commissionId}/resume` — wake or restore the agent. */
  async resume(peer, commissionId, body, auth) {
    return checked(peer, await requestJson(peer, {
      method: 'POST',
      route: `/commissions/${encodeURIComponent(String(commissionId))}/resume`,
      body,
      auth,
    }))
  },

  /** `POST /commissions/{commissionId}/cancel` — cancel the active turn. */
  async cancel(peer, commissionId, body, auth) {
    return checked(peer, await requestJson(peer, {
      method: 'POST',
      route: `/commissions/${encodeURIComponent(String(commissionId))}/cancel`,
      body,
      auth,
    }))
  },
}
