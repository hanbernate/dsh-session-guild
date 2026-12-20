/**
 * `guild_list_workspaces` discovery for direct plugin↔plugin nodes.
 *
 * A direct node exposes `{id, title, description}` per workspace, never a
 * path, and has no node grouping (that is a guild-server
 * concept). A failing node is omitted, so it never hides another node or the
 * local list; the caller merges these rows with the local and guild-server rows.
 *
 * Row shapes match the entry `guild_list_workspaces` output:
 * - node: `{ id, name, url }`
 * - workspace: `{ id, title, description, current: false, node }`, where `node` references
 *   the node row; publish accepts the `<nodeId>/<workspaceId>` form.
 * @module dsh-session-guild/lib/p2p/tools/list-workspaces
 */

import { routes } from '../routes.js'

/**
 * @typedef {import('../../../types/domain.js').GuildRuntime} P2PListWorkspacesRuntime
 */

/**
 * List every configured direct node's exposed workspaces.
 * @param {{ runtime: P2PListWorkspacesRuntime }} deps
 * @returns {Promise<Pick<import('../../../types/domain.js').WorkspaceDiscoveryResult, 'nodes' | 'workspaces'>>}
 */
async function listP2PWorkspaces({ runtime }) {
  const peers = /** @type {import('../peers.js').P2PPeers} */ (runtime.peers)
  const targets = peers.configured()
  if (targets.length === 0) return { nodes: [], workspaces: [] }
  const auth = peers.auth()
  const results = await Promise.all(targets.map(async peer => {
    try {
      return { node: peer, ...(await routes.listWorkspaces(peer, auth)) }
    } catch {
      return undefined
    }
  }))

  /** @type {import('../../../types/domain.js').NodeDiscoveryRow[]} */
  const nodeRows = []
  /** @type {import('../../../types/domain.js').WorkspaceDiscoveryRow[]} */
  const workspaceRows = []
  for (const result of results) {
    if (result === undefined) continue
    const listed = Array.isArray(result.workspaces) ? result.workspaces : []
    nodeRows.push({
      id: result.node.id,
      name: result.node.name,
      url: result.node.url,
    })
    for (const workspace of listed) {
      // The node exposes title/description; a remote path is not ours to know.
      workspaceRows.push({
        id: String(workspace.id),
        title: String(workspace.title ?? ''),
        description: String(workspace.description ?? ''),
        ...(typeof workspace.descriptionUpdatedAt === 'string' && workspace.descriptionUpdatedAt !== ''
          ? { descriptionUpdatedAt: workspace.descriptionUpdatedAt }
          : {}),
        current: false,
        node: result.node.id,
      })
    }
  }
  return { nodes: nodeRows, workspaces: workspaceRows }
}

export const listWorkspaces = Object.freeze({ listP2PWorkspaces })
