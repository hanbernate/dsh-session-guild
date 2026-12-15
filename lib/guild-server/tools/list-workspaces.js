/**
 * guild-server implementation of `guild_list_workspaces`.
 *
 * Discovery goes through `POST /availableNodes`: every `guildServer[]` implementation
 * is asked once, a failing implementation becomes a `peers` row with an explicit error,
 * and each reachable node contributes its workspaces plus its group list. The
 * entry tool merges these rows with the local registry.
 * @module dsh-session-guild/lib/guild-server/tools/list-workspaces
 */

import { guildServerTarget } from '../client.js'

/**
 * @param {{
 *   runtime: object,
 *   group?: string,
 * }} deps
 * @returns {Promise<{ peers: object[], workspaces: object[] }>}
 */
export async function listServerWorkspaces({ runtime, group }) {
  const { peers } = runtime
  const targets = peers.peersOfKind('server')
  if (targets.length === 0) return { peers: [], workspaces: [] }

  const results = await Promise.all(targets.map(async peer => {
    try {
      return { peer, ok: true, ...(await guildServerTarget.listWorkspaces(peer, peers.auth(), { group })) }
    } catch (error) {
      return { peer, ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }))

  const peerRows = []
  const workspaces = []
  for (const result of results) {
    const groups = []
    for (const node of result.nodes ?? []) {
      for (const groupId of node.groups ?? []) {
        if (typeof groupId === 'string' && groupId !== '' && !groups.includes(groupId)) groups.push(groupId)
      }
    }
    peerRows.push({
      id: result.peer.id,
      name: result.peer.name,
      url: result.peer.url,
      ok: result.ok,
      workspaceCount: result.ok ? result.workspaces.length : 0,
      ...(groups.length === 0 ? {} : { groups }),
      ...(result.ok ? {} : { error: result.error }),
    })
    if (!result.ok) continue
    for (const workspace of result.workspaces) {
      // The node exposes names only; a remote path is not ours to know. The
      // workspace id is node-qualified by the server, so it is the routing key.
      workspaces.push({
        id: String(workspace.id),
        title: String(workspace.title ?? ''),
        current: false,
        peer: result.peer.id,
        peerName: result.peer.name,
        ...(typeof workspace.nodeId === 'string' && workspace.nodeId !== '' ? { nodeId: workspace.nodeId } : {}),
        ...(typeof workspace.nodeName === 'string' && workspace.nodeName !== '' ? { nodeName: workspace.nodeName } : {}),
        ...(Array.isArray(workspace.nodeGroups) && workspace.nodeGroups.length > 0 ? { nodeGroups: workspace.nodeGroups } : {}),
        ref: `${result.peer.id}/${String(workspace.id)}`,
      })
    }
  }
  return { peers: peerRows, workspaces }
}
