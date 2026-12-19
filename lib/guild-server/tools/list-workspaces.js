/**
 * guild-server implementation of `guild_list_workspaces`.
 *
 * Discovery goes through `POST /availableNodes`: every `guildServer[]`
 * implementation is asked once, a failing implementation is omitted, and each
 * reachable node contributes its workspaces plus its group list. The entry tool
 * merges these rows with the local registry.
 * @module dsh-session-guild/lib/guild-server/tools/list-workspaces
 */

import { guildServerClient } from '../client.js'

/**
 * @param {{
 *   runtime: object,
 *   group?: string,
 * }} deps
 * @returns {Promise<{ nodes: object[], workspaces: object[] }>}
 */
async function listServerWorkspaces({ runtime, group }) {
  const { nodes } = runtime
  const targets = nodes.configured()
  if (targets.length === 0) return { nodes: [], workspaces: [] }

  const results = await Promise.all(targets.map(async peer => {
    try {
      return { node: peer, ...(await guildServerClient.listWorkspaces(peer, nodes.auth(), { group })) }
    } catch {
      return undefined
    }
  }))

  const nodeRows = []
  const workspaces = []
  for (const result of results) {
    if (result === undefined) continue
    const groups = []
    for (const serverNode of result.nodes ?? []) {
      for (const groupId of serverNode.groups ?? []) {
        if (typeof groupId === 'string' && groupId !== '' && !groups.includes(groupId)) groups.push(groupId)
      }
    }
    nodeRows.push({
      id: result.node.id,
      name: result.node.name,
      url: result.node.url,
      ...(groups.length === 0 ? {} : { groups }),
    })
    for (const workspace of result.workspaces ?? []) {
      // The node exposes title/description; a remote path is not ours to know. The
      // server's node-qualified routing key is kept internally for publish;
      // the public row carries the plain workspace id and its node reference.
      workspaces.push({
        id: String(workspace.id),
        title: String(workspace.title ?? ''),
        description: String(workspace.description ?? ''),
        current: false,
        node: result.node.id,
      })
    }
  }
  return { nodes: nodeRows, workspaces }
}

export const listWorkspaces = Object.freeze({ listServerWorkspaces })
