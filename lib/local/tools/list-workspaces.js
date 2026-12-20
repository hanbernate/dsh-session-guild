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
 * @typedef {import('../../../types/domain.js').GuildRuntime} GuildRuntime
 * @typedef {import('../../../types/domain.js').WorkspaceDiscoveryRow} WorkspaceDiscoveryRow
 * @typedef {import('../../../types/host.js').ToolExec} ToolExec
 * @typedef {GuildRuntime & {
 *   workspaceRegistry?: object,
 *   workspaces: {
 *     currentDirectory(agent: unknown): string | undefined,
 *     list(): WorkspaceDiscoveryRow[],
 *   },
 * }} LocalRuntime
 */

/**
 * @param {{ runtime: GuildRuntime, exec: ToolExec }} deps
 * @returns {Promise<{ workspaces: WorkspaceDiscoveryRow[] }>}
 */
async function listLocalWorkspaces({ runtime, exec }) {
  const { workspaceRegistry, workspaces } = /** @type {LocalRuntime} */ (runtime)
  if (workspaceRegistry === undefined) return { workspaces: [] }
  /** @type {WorkspaceDiscoveryRow[]} */
  const items = []
  const directory = workspaces.currentDirectory(exec.agent)
  for (const workspace of workspaces.list()) {
    const descriptor = /** @type {Record<string, unknown>} */ (workspace)
    items.push({
      id: String(workspace.id),
      title: String(workspace.title ?? ''),
      path: String(workspace.path ?? ''),
      current: await paths.sameDirectory(workspace.path, directory),
      ...(typeof descriptor.description === 'string' ? { description: descriptor.description } : {}),
      ...(typeof descriptor.descriptionUpdatedAt === 'string'
        ? { descriptionUpdatedAt: descriptor.descriptionUpdatedAt }
        : {}),
    })
  }
  return { workspaces: items }
}

export const listWorkspaces = Object.freeze({ listLocalWorkspaces })
