/**
 * Local implementation of `guild_list_workspaces`: the registered workspaces of
 * this DSH node, with the calling session's workspace marked `current`.
 *
 * A headless/remote-only publisher may compose no local workspace registry.
 * Local discovery then contributes no rows instead of failing, so the entry
 * tool can still report the other implementations' workspaces and nodes.
 * @module dsh-session-guild/lib/local/tools/list-workspaces
 */

import { paths } from '../../shared/paths.js'

/**
 * @param {{ runtime: object, exec: { agent?: object } }} deps
 * @returns {Promise<{ workspaces: object[] }>}
 */
async function listLocalWorkspaces({ runtime, exec }) {
  if (runtime.workspaceRegistry === undefined) return { workspaces: [] }
  const { workspaces } = runtime
  const items = []
  const directory = workspaces.currentDirectory(exec.agent)
  for (const workspace of workspaces.list()) {
    items.push({
      id: String(workspace.id),
      title: String(workspace.title ?? ''),
      path: String(workspace.path ?? ''),
      current: await paths.sameDirectory(workspace.path, directory),
    })
  }
  return { workspaces: items }
}

export const listWorkspaces = Object.freeze({ listLocalWorkspaces })
