/**
 * Guild-server target operations.
 *
 * A `guildServer[]` entry is called by this node only — the server never calls
 * back — so it speaks the server-side contract instead of the direct one:
 * `POST /availableNodes` for discovery, `POST /quests/publish` to publish, and
 * jsonbom `POST /quests` for both single-status reads and batch reconcile.
 * The plugin never requests `/workspaces`, `/quests/status` or `/health` from
 * a guild server (see docs/remote.md §5).
 *
 * Everything shared with a direct target (auth headers, TLS, timeouts, typed
 * errors) lives in `client.js`; this module only owns the server routes and
 * the jsonbom projections the server fills in.
 * @module dsh-session-guild/lib/remote/guild-server
 */

import { requestJson } from './client.js'
import { RemoteNodeError } from './protocol.js'

/** jsonbom tree: only these response fields are populated by the guild server. */
const AVAILABLE_NODES_BOM = Object.freeze({
  nodes: Object.freeze({
    id: '',
    name: '',
    workspaces: Object.freeze({ id: '', title: '' }),
  }),
})

/** Fields the initiator applies from one quest status query. */
const QUEST_QUERY_BOM = Object.freeze({
  quests: Object.freeze({
    questId: '',
    status: '',
    outcome: '',
    summary: '',
    round: '',
    title: '',
    group: '',
    access: Object.freeze({ owner: '', group: '', other: '' }),
    artifacts: Object.freeze({
      path: '',
      description: '',
      exists: '',
      bytes: '',
      isDirectory: '',
    }),
    files: Object.freeze({ digest: '', name: '', bytes: '' }),
    archived: '',
    running: '',
    active: '',
    checkedAt: '',
  }),
})

/** Human label used in model-facing errors. */
function label(peer) {
  return `远端节点「${peer.name}」(${peer.id})`
}

/** The four guild-server operations. */
export const guildServerTarget = {
  kind: 'server',

  /** `POST /availableNodes` — nodes and their nested workspaces (jsonbom). */
  async listWorkspaces(peer, auth) {
    const body = await requestJson(peer, {
      method: 'POST',
      route: '/availableNodes',
      body: { bom: AVAILABLE_NODES_BOM },
      auth,
    })
    if (!Array.isArray(body?.nodes)) {
      throw new RemoteNodeError(
        `${label(peer)} 的 /availableNodes 响应缺少 nodes 数组；检查 guild server 版本`,
        { code: 'protocol', peer: peer.id, url: peer.url },
      )
    }
    const workspaces = []
    for (const node of body.nodes) {
      if (node === null || typeof node !== 'object' || !Array.isArray(node.workspaces)) continue
      for (const workspace of node.workspaces) {
        if (workspace === null || typeof workspace !== 'object') continue
        workspaces.push({
          id: String(workspace.id ?? ''),
          title: String(workspace.title ?? ''),
          ...(typeof node.id === 'string' ? { nodeId: node.id } : {}),
          ...(typeof node.name === 'string' ? { nodeName: node.name } : {}),
        })
      }
    }
    return workspaces
  },

  /** `POST /quests/publish` — publish one quest (server resolves the group). */
  async publish(peer, payload, auth) {
    return await requestJson(peer, { method: 'POST', route: '/quests/publish', body: payload, auth })
  },

  /** `POST /quests` with `questIds` — one quest's status/report (jsonbom). */
  async status(peer, record, { timeoutMs } = {}, auth) {
    const questId = String(record.id)
    const body = await requestJson(peer, {
      method: 'POST',
      route: '/quests',
      body: { questIds: [questId], limit: 1, bom: QUEST_QUERY_BOM },
      timeoutMs: timeoutMs ?? peer.timeoutMs,
      auth,
    })
    const found = Array.isArray(body?.quests) ? body.quests[0] : undefined
    if (found === undefined || found === null) {
      throw new RemoteNodeError(
        `${label(peer)} 的 /quests 查询没有返回委托 ${questId}`,
        { code: 'not-found', peer: peer.id, url: peer.url },
      )
    }
    return found
  },

  /** `POST /quests` with `questIds` — batch reconcile (jsonbom, max 200). */
  async reconcile(peer, items, auth) {
    const questIds = items.map(item => String(item.questId)).filter(id => id !== '').slice(0, 200)
    return await requestJson(peer, {
      method: 'POST',
      route: '/quests',
      body: {
        ...(questIds.length === 0 ? {} : { questIds }),
        limit: Math.max(1, Math.min(200, questIds.length || 1)),
        bom: QUEST_QUERY_BOM,
      },
      timeoutMs: peer.timeoutMs,
      auth,
    })
  },
}
