/**
 * Guild-server target operations.
 *
 * A `guildServer[]` entry is called by this node only — the server never calls
 * back — so it speaks the guild-server contract instead of the direct one:
 * `POST /availableNodes` for discovery, `POST /quests/publish` to publish, and
 * jsonbom `POST /quests` for both single-status reads and batch reconcile.
 * Every response is the unified `{code, error, traceId, data}` envelope; the
 * request builders never carry a protocol field or a client-generated quest id.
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
    description: '',
    groups: Object.freeze([]),
    workspaces: Object.freeze({ id: '', title: '' }),
  }),
})

/** Fields the initiator applies from one quest status query. */
const QUEST_QUERY_BOM = Object.freeze({
  quests: Object.freeze({
    questId: '',
    sessionId: '',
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
    code: '',
    error: '',
  }),
})

/** Human label used in model-facing errors. */
function label(peer) {
  return `远端节点「${peer.name}」(${peer.id})`
}

/** The four guild-server operations. */
export const guildServerTarget = {
  kind: 'server',

  /**
   * `POST /availableNodes` — nodes and their nested workspaces (jsonbom).
   * @param {{ group?: string }} [options] - optional node-group filter.
   * @returns {Promise<{ workspaces: object[], nodes: object[] }>}
   */
  async listWorkspaces(peer, auth, { group } = {}) {
    const filter = typeof group === 'string' ? group.trim() : ''
    const body = await requestJson(peer, {
      method: 'POST',
      route: '/availableNodes',
      body: {
        ...(filter === '' ? {} : { group: filter }),
        bom: AVAILABLE_NODES_BOM,
      },
      auth,
      envelope: true,
    })
    if (!Array.isArray(body?.nodes)) {
      throw new RemoteNodeError(
        `${label(peer)} 的 /availableNodes 响应缺少 nodes 数组；检查 guild server 版本`,
        { code: 'protocol', peer: peer.id, url: peer.url },
      )
    }
    const workspaces = []
    const nodes = []
    for (const node of body.nodes) {
      if (node === null || typeof node !== 'object') continue
      const nodeId = typeof node.id === 'string' ? node.id : ''
      const nodeName = typeof node.name === 'string' ? node.name : ''
      const description = typeof node.description === 'string' ? node.description : ''
      const groups = Array.isArray(node.groups)
        ? node.groups.filter(value => typeof value === 'string' && value !== '')
        : []
      const nested = Array.isArray(node.workspaces) ? node.workspaces : []
      nodes.push({
        id: nodeId,
        name: nodeName,
        ...(description === '' ? {} : { description }),
        groups,
        workspaceCount: nested.length,
      })
      for (const workspace of nested) {
        if (workspace === null || typeof workspace !== 'object') continue
        workspaces.push({
          id: String(workspace.id ?? ''),
          title: String(workspace.title ?? ''),
          ...(nodeId === '' ? {} : { nodeId }),
          ...(nodeName === '' ? {} : { nodeName }),
          nodeGroups: groups,
        })
      }
    }
    return { workspaces, nodes }
  },

  /** `POST /quests/publish` — publish one quest (server resolves the group). */
  async publish(peer, payload, auth) {
    return await requestJson(peer, { method: 'POST', route: '/quests/publish', body: payload, auth, envelope: true })
  },

  /** `POST /quests` with `questIds` — one quest's status/report (jsonbom). */
  async status(peer, record, { timeoutMs } = {}, auth) {
    const questId = String(record.id)
    const body = await requestJson(peer, {
      method: 'POST',
      route: '/quests',
      body: { questIds: [questId], bom: QUEST_QUERY_BOM },
      timeoutMs: timeoutMs ?? peer.timeoutMs,
      auth,
      envelope: true,
    })
    const found = Array.isArray(body?.quests) ? body.quests[0] : undefined
    if (found === undefined || found === null) {
      throw new RemoteNodeError(
        `${label(peer)} 的 /quests 查询没有返回委托 ${questId}`,
        { code: 'not-found', peer: peer.id, url: peer.url },
      )
    }
    if (found.status === 'missing') {
      const wireCode = typeof found.code === 'string' && found.code !== '' ? found.code : 'not-found'
      const detail = typeof found.error === 'string' && found.error !== '' ? found.error : 'the server did not return this quest'
      throw new RemoteNodeError(
        `${label(peer)} 的 /quests 查询没有返回委托 ${questId}（${wireCode}）：${detail}`,
        { code: 'not-found', peer: peer.id, url: peer.url, wireCode },
      )
    }
    return found
  },

  /** `POST /quests` with `questIds` — batch reconcile (jsonbom, max 200). */
  async reconcile(peer, items, auth) {
    const questIds = items.map(item => String(item.questId)).filter(id => id !== '').slice(0, 200)
    if (questIds.length === 0) return { quests: [] }
    const body = await requestJson(peer, {
      method: 'POST',
      route: '/quests',
      body: { questIds, bom: QUEST_QUERY_BOM },
      timeoutMs: peer.timeoutMs,
      auth,
      envelope: true,
    })
    return { quests: Array.isArray(body?.quests) ? body.quests : [] }
  },
}
