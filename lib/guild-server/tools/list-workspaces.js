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
 * @typedef {import('../../../types/domain.js').GuildRuntime} GuildRuntime
 * @typedef {import('../../../types/domain.js').NormalizedTarget} GuildServerTarget
 * @typedef {import('../../../types/domain.js').NodeDiscoveryRow} NodeDiscoveryRow
 * @typedef {import('../../../types/domain.js').WorkspaceDiscoveryRow} WorkspaceDiscoveryRow
 * @typedef {GuildRuntime & {
 *   nodes: {
 *     configured(): GuildServerTarget[],
 *     auth(): { nodeId?: string, privateKey?: object, fingerprint?: string },
 *   },
 * }} LocalRuntime
 */

/**
 * @param {{
 *   runtime: GuildRuntime,
 *   group?: string,
 * }} deps
 * @returns {Promise<{ nodes: NodeDiscoveryRow[], workspaces: WorkspaceDiscoveryRow[] }>}
 */
async function listServerWorkspaces({ runtime, group }) {
  const { nodes } = /** @type {LocalRuntime} */ (runtime)
  const targets = nodes.configured()
  if (targets.length === 0) return { nodes: [], workspaces: [] }

  const results = await Promise.all(targets.map(async peer => {
    try {
      return { node: peer, ...(await guildServerClient.listWorkspaces(peer, nodes.auth(), { group })) }
    } catch {
      return undefined
    }
  }))

  /** @type {NodeDiscoveryRow[]} */
  const nodeRows = []
  /** @type {WorkspaceDiscoveryRow[]} */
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
      // server's routing key may carry an internal node prefix (for example
      // `N1/main`): expose it so two internal nodes with the same workspace id can
      // be told apart, while `id` stays the plain workspace id for compatibility.
      workspaces.push({
        id: String(workspace.id),
        title: String(workspace.title ?? ''),
        description: String(workspace.description ?? ''),
        ...(typeof workspace.descriptionUpdatedAt === 'string' && workspace.descriptionUpdatedAt !== ''
          ? { descriptionUpdatedAt: workspace.descriptionUpdatedAt }
          : {}),
        current: false,
        node: result.node.id,
        ...(typeof workspace.routingId === 'string' && workspace.routingId !== ''
          ? { routingId: workspace.routingId }
          : {}),
      })
    }
  }
  return { nodes: nodeRows, workspaces }
}

export const listWorkspaces = Object.freeze({ listServerWorkspaces })
