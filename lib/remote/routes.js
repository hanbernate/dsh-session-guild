/**
 * Direct plugin↔plugin target operations.
 *
 * One entry of `remote[]` calls another DSH node's own receiver route with the
 * symmetric four-route contract: `GET /workspaces`, `POST /quests`,
 * `GET /quests/{id}` and `POST /quests/status`. Everything shared with the
 * guild-server target (auth headers, TLS, timeouts, typed errors) lives in
 * `client.js`; this module only owns which routes a *direct* target uses, its
 * legacy `protocol` check, and how its responses are shaped.
 *
 * The caller (`peers.js`) resolves records and labels; each function here
 * takes an already-normalized target plus this node's outbound identity.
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

/** The four direct-target operations. */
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

  /** `POST /quests` — publish one quest (the peer creates the Session). */
  async publish(peer, payload, auth) {
    return checked(peer, await requestJson(peer, { method: 'POST', route: '/quests', body: payload, auth }))
  },

  /** `GET /quests/{id}?sessionId=` — one quest's status/report. */
  async status(peer, record, { timeoutMs } = {}, auth) {
    const questId = String(record.id)
    const sessionId = String(record.contractorSessionId ?? '')
    const query = sessionId === '' ? '' : `?sessionId=${encodeURIComponent(sessionId)}`
    return checked(peer, await requestJson(peer, {
      route: `/quests/${encodeURIComponent(questId)}${query}`,
      timeoutMs: timeoutMs ?? peer.timeoutMs,
      auth,
    }))
  },

  /** `POST /quests/status` — batch reconcile after a link reconnects. */
  async reconcile(peer, items, auth) {
    return checked(peer, await requestJson(peer, {
      method: 'POST',
      route: '/quests/status',
      body: { quests: items },
      timeoutMs: peer.timeoutMs,
      auth,
    }))
  },

  /** `POST /quests/{questId}/append` — deliver a follow-up or open a round. */
  async append(peer, questId, body, auth) {
    return checked(peer, await requestJson(peer, {
      method: 'POST',
      route: `/quests/${encodeURIComponent(String(questId))}/append`,
      body,
      auth,
    }))
  },

  /** `POST /quests/{questId}/resume` — wake or restore the contractor. */
  async resume(peer, questId, body, auth) {
    return checked(peer, await requestJson(peer, {
      method: 'POST',
      route: `/quests/${encodeURIComponent(String(questId))}/resume`,
      body,
      auth,
    }))
  },

  /** `POST /quests/{questId}/cancel` — cancel the active turn. */
  async cancel(peer, questId, body, auth) {
    return checked(peer, await requestJson(peer, {
      method: 'POST',
      route: `/quests/${encodeURIComponent(String(questId))}/cancel`,
      body,
      auth,
    }))
  },
}
