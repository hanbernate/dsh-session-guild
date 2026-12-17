/**
 * Local implementation of `guild_list_workspaces`: the registered workspaces of
 * this DSH node, with the calling session's workspace marked `current`.
 *
 * A headless/remote-only publisher may compose no local workspace registry, so
 * the failure is returned as `localError` instead of thrown; the entry tool
 * decides whether that is fatal (it is when no p2p implementation is configured) and
 * merges peer discovery on top.
 * @module dsh-session-guild/lib/local/tools/list-workspaces
 */

import { paths } from '../../shared/paths.js'

/**
 * @param {{ runtime: object, exec: { agent?: object } }} deps
 * @returns {Promise<{ workspaces: object[], localError?: string }>}
 */
async function listLocalWorkspaces({ runtime, exec }) {
  const { workspaces } = runtime
  const items = []
  try {
    const directory = workspaces.currentDirectory(exec.agent)
    for (const workspace of workspaces.list()) {
      items.push({
        id: String(workspace.id),
        title: String(workspace.title ?? ''),
        path: String(workspace.path ?? ''),
        current: await paths.sameDirectory(workspace.path, directory),
      })
    }
  } catch (error) {
    // A headless/remote-only publisher may compose no local workspace
    // registry. Peer discovery must still work; a local publish will fail
    // later with the registry's own message.
    return { workspaces: items, localError: String(error?.message ?? error) }
  }
  return { workspaces: items }
}

export const listWorkspaces = Object.freeze({ listLocalWorkspaces })
