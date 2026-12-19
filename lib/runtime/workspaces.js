/**
 * Workspace discovery and target resolution.
 *
 * A commission target may be named by id, title, absolute path, or directory
 * basename. `matchWorkspace` preserves that order, and refuses to guess when
 * nothing matches so the model can list the workspace registry instead.
 * @module dsh-session-guild/lib/runtime/workspaces
 */

import { basename } from 'node:path'
import { paths } from '../shared/paths.js'

/** @typedef {import('../../types/host.js').AgentLike} AgentLike */
/** @typedef {import('../../types/host.js').WorkspaceDescriptor} WorkspaceDescriptor */
/** @typedef {import('../../types/host.js').WorkspaceRegistryService} WorkspaceRegistryService */
/** @typedef {import('../../types/host.js').WorkingDirectoryService} WorkingDirectoryService */

/**
 * Workspace discovery surface consumed by tools and remote implementations.
 * @typedef {Object} Workspaces
 * @property {() => WorkspaceDescriptor[]} list
 * @property {() => readonly string[]} archivedIds
 * @property {() => string} descriptors
 * @property {(agent: AgentLike | undefined) => string | undefined} currentDirectory
 * @property {(agent: AgentLike | undefined) => Promise<WorkspaceDescriptor | undefined>} currentWorkspace
 * @property {(input: unknown) => Promise<WorkspaceDescriptor | undefined>} findWorkspace
 * @property {(input: unknown) => Promise<WorkspaceDescriptor>} matchWorkspace
 */

/**
 * @param {{ registry?: WorkspaceRegistryService, workingDirectory?: WorkingDirectoryService }} deps
 * @returns {Workspaces}
 */
function createWorkspaces({ registry, workingDirectory }) {
  /**
   * Registered workspaces; a deployment without the service cannot commission.
   * @returns {WorkspaceDescriptor[]}
   */
  function list() {
    const service = registry
    if (service === undefined) {
      throw new Error('session-guild: 此部署未挂载 workspaceRegistry')
    }
    return service.list()
  }

  /**
   * Sessions the registry currently considers archived.
   * @returns {readonly string[]}
   */
  function archivedIds() {
    try {
      return registry?.archivedSessionIds ?? []
    } catch {
      return []
    }
  }

  /**
   * Human-readable list used in "unknown workspace" errors.
   * @returns {string}
   */
  function descriptors() {
    return list().map(workspace => `${workspace.title} (${workspace.path})`).join('; ')
  }

  /**
   * Current directory of the calling session.
   * @param {AgentLike | undefined} agent - tool execution agent.
   * @returns {string | undefined}
   */
  function currentDirectory(agent) {
    return paths.directoryOf(workingDirectory, agent)
  }

  /**
   * Registered workspace that owns the calling session's directory.
   * @param {AgentLike | undefined} agent - tool execution agent.
   * @returns {Promise<WorkspaceDescriptor | undefined>}
   */
  async function currentWorkspace(agent) {
    const directory = currentDirectory(agent)
    for (const workspace of list()) {
      if (await paths.sameDirectory(workspace.path, directory)) return workspace
    }
    return undefined
  }

  /**
   * Resolve a local workspace argument, or return undefined. Exact id wins,
   * then title, then directory basename, then a symlink-aware absolute-path
   * comparison. Kept separate from {@link matchWorkspace} so a caller that can
   * also target peers can try local matching without catching an exception.
   * @param {unknown} input - Tool argument.
   * @returns {Promise<WorkspaceDescriptor | undefined>}
   */
  async function findWorkspace(input) {
    const raw = String(input ?? '').trim()
    if (raw.length === 0) return undefined
    const all = list()
    const lower = raw.toLowerCase()

    const byId = all.find(workspace => String(workspace.id) === raw)
    if (byId !== undefined) return byId

    const byTitle = all.find(workspace => String(workspace.title ?? '').toLowerCase() === lower)
    if (byTitle !== undefined) return byTitle

    const byBase = all.find(workspace => basename(String(workspace.path ?? '')).toLowerCase() === lower)
    if (byBase !== undefined) return byBase

    const absolute = await paths.canonical(raw)
    if (absolute !== undefined) {
      for (const workspace of all) {
        if (await paths.sameDirectory(workspace.path, absolute)) return workspace
      }
    }
    return undefined
  }

  /**
   * Resolve a local workspace argument, throwing the historical list-shaped
   * error when nothing matches.
   * @param {unknown} input - Tool argument.
   * @returns {Promise<WorkspaceDescriptor>}
   */
  async function matchWorkspace(input) {
    const raw = String(input ?? '').trim()
    if (raw.length === 0) throw new Error(`必须提供工作区；可用工作区：${descriptors()}`)
    const found = await findWorkspace(raw)
    if (found !== undefined) return found
    throw new Error(`未知工作区 "${raw}"；可用工作区：${descriptors()}`)
  }

  return { list, archivedIds, descriptors, currentDirectory, currentWorkspace, findWorkspace, matchWorkspace }
}

export const workspaces = Object.freeze({ createWorkspaces })
