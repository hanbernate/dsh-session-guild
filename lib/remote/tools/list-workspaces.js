/**
 * `guild_list_workspaces` discovery for direct plugin↔plugin peers.
 *
 * A direct peer exposes names only: `GET /workspaces` returns `{id, title}` per
 * workspace, never a path, and has no node grouping (that is a guild-server
 * concept). A failing peer becomes a `peers` row with `ok: false` and its own
 * error, so it never hides another peer or the local list; the caller merges
 * these rows with the local and guild-server rows.
 *
 * Row shapes match the entry `guild_list_workspaces` output:
 * - peer: `{ id, name, url, ok, workspaceCount, error? }`
 * - workspace: `{ id, title, current: false, peer, peerName, ref }` where `ref`
 *   is the `peerId/workspaceId` form accepted by `guild_publish_commission`.
 * @module dsh-session-guild/lib/remote/tools/list-workspaces
 */

import { directTarget } from '../routes.js'

/**
 * List every configured direct peer's exposed workspaces.
 * @param {{ runtime: object }} deps
 * @returns {Promise<{ peers: object[], workspaces: object[] }>}
 */
export async function listRemoteWorkspaces({ runtime }) {
  const { peers } = runtime
  const targets = peers.peersOfKind('remote')
  if (targets.length === 0) return { peers: [], workspaces: [] }
  const auth = peers.auth()
  const results = await Promise.all(targets.map(async peer => {
    try {
      return { peer, ok: true, ...(await directTarget.listWorkspaces(peer, auth)) }
    } catch (error) {
      return { peer, ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }))

  const peerRows = []
  const workspaceRows = []
  for (const result of results) {
    const listed = result.ok && Array.isArray(result.workspaces) ? result.workspaces : []
    peerRows.push({
      id: result.peer.id,
      name: result.peer.name,
      url: result.peer.url,
      ok: result.ok,
      workspaceCount: result.ok ? listed.length : 0,
      ...(result.ok ? {} : { error: result.error }),
    })
    if (!result.ok) continue
    for (const workspace of listed) {
      // The peer exposes names only; a remote path is not ours to know.
      workspaceRows.push({
        id: String(workspace.id),
        title: String(workspace.title ?? ''),
        current: false,
        peer: result.peer.id,
        peerName: result.peer.name,
        ref: `${result.peer.id}/${String(workspace.id)}`,
      })
    }
  }
  return { peers: peerRows, workspaces: workspaceRows }
}
