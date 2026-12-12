/**
 * Permission policy for incoming guild calls.
 *
 * The policy answers two questions that are deliberately independent of the
 * transport and the authentication provider:
 * 1. may this principal perform this action on this workspace/quest?
 * 2. when a quest is published, which preset does the contractor session get?
 *
 * The preset comes from the receiver's own catalog. A remote request may ask
 * for a preset, but it can never exceed the receiver's ceiling and it never
 * inherits the initiator session's permission. `allowedPermissions` is a hard
 * ceiling; `defaultPermissionPreset` is the receiver's default for an omitted
 * request (with read-only as the fallback when the receiver has no default and
 * therefore nothing to inherit).
 * @module dsh-session-guild/lib/remote/policy
 */

import { GUILD_ACTIONS, PermissionPolicy, allow, deny } from './contracts.js'

/**
 * Catalog-backed policy for a directly connected DSH peer.
 */
export class RemoteCatalogPolicy extends PermissionPolicy {
  /**
   * @param {{
   *   catalog: () => Array<{ value: string, name?: string, sandbox?: string }>,
   *   defaultPermissionPreset?: string | null,
   *   allowedPermissions?: string[] | null,
   *   allowedWorkspaces?: string[] | null,
   * }} config
   */
  constructor({ catalog, defaultPermissionPreset, allowedPermissions = null, allowedWorkspaces = null }) {
    super()
    this.readCatalog = typeof catalog === 'function' ? catalog : () => []
    this.defaultPermissionPreset = defaultPermissionPreset
    this.allowedPermissions = Array.isArray(allowedPermissions) && allowedPermissions.length > 0
      ? allowedPermissions
      : null
    this.allowedWorkspaces = Array.isArray(allowedWorkspaces) && allowedWorkspaces.length > 0
      ? allowedWorkspaces
      : null
  }

  get name() {
    return 'remote-catalog'
  }

  /**
   * Selectable presets of this peer.
   * @returns {Promise<Array<{ value: string, name?: string, sandbox?: string }>>}
   */
  async catalog() {
    return this.readCatalog()
  }

  /**
   * @param {import('./contracts.js').PermissionRequest} request
   * @returns {Promise<import('./contracts.js').PermissionDecision>}
   */
  async evaluate({ action, resource = {}, requestedPermission }) {
    if (!GUILD_ACTIONS.includes(action)) return deny('forbidden', `unknown guild action "${String(action)}"`)
    if (action === 'list-workspaces') return allow()
    if (action === 'publish') {
      const workspaceId = typeof resource.workspaceId === 'string' ? resource.workspaceId : ''
      if (workspaceId === '') return deny('request', 'publish requires a workspace id')
      if (this.allowedWorkspaces !== null && !this.allowedWorkspaces.includes(workspaceId)) {
        return deny(
          'forbidden',
          `this peer does not accept quests for workspace "${workspaceId}"; allowed: ${this.allowedWorkspaces.join(', ')}`,
        )
      }
      return this.resolvePermission(requestedPermission)
    }
    // Status, subscription, cancellation, append, and resume are allowed for an
    // authenticated principal; the server checks that the quest belongs to it.
    return allow()
  }

  /**
   * Resolve the preset for a published quest.
   * @param {unknown} requested - preset the initiator asked for, or null/undefined.
   * @returns {import('./contracts.js').PermissionDecision}
   */
  resolvePermission(requested) {
    const catalog = this.readCatalog()
    const values = catalog.map(preset => preset.value)
    if (catalog.length === 0) {
      return deny('unknown-permission', 'this peer exposes no selectable permission preset (permissionPresets is not mounted or empty)')
    }
    const explicit = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : undefined
    if (explicit !== undefined) {
      const hit = catalog.find(preset => preset.value === explicit)
      if (hit === undefined) {
        return deny('unknown-permission', `unknown permission "${explicit}" on this peer; available: ${values.join(', ')}`)
      }
      if (this.allowedPermissions !== null && !this.allowedPermissions.includes(hit.value)) {
        return deny(
          'over-ceiling',
          `permission "${hit.value}" exceeds this peer's ceiling; allowed: ${this.allowedPermissions.join(', ')}`,
        )
      }
      return allow({ grantedPermission: hit.value, sandbox: hit.sandbox })
    }

    const configured = typeof this.defaultPermissionPreset === 'string' && this.defaultPermissionPreset.trim() !== ''
      ? this.defaultPermissionPreset.trim()
      : 'read-only'
    const notes = []
    if (this.defaultPermissionPreset === null || this.defaultPermissionPreset === undefined || this.defaultPermissionPreset === '') {
      notes.push('the initiator omitted permission and this peer has no default to inherit; read-only was used')
    }
    let chosen = catalog.find(preset => preset.value === configured)
    if (chosen === undefined) {
      const fallback = catalog.find(preset => preset.value === 'read-only') ?? catalog[0]
      notes.push(`default permission "${configured}" is not selectable on this peer; used "${fallback.value}"`)
      chosen = fallback
    }
    if (this.allowedPermissions !== null && !this.allowedPermissions.includes(chosen.value)) {
      const allowed = catalog.find(preset => this.allowedPermissions.includes(preset.value))
      if (allowed === undefined) {
        return deny(
          'forbidden',
          `this peer's default permission "${chosen.value}" is outside its allowed ceiling and no allowed preset exists`,
        )
      }
      notes.push(`default permission "${chosen.value}" is outside this peer's ceiling; used "${allowed.value}"`)
      chosen = allowed
    }
    return allow({ grantedPermission: chosen.value, sandbox: chosen.sandbox, notes })
  }

  /**
   * Whether one workspace may be discovered by peers.
   * @param {{ id?: unknown }} workspace - workspace row.
   * @returns {boolean} true when the workspace is exposed.
   */
  exposesWorkspace(workspace) {
    if (this.allowedWorkspaces === null) return true
    return this.allowedWorkspaces.includes(String(workspace?.id))
  }
}

/**
 * Build the configured policy.
 * @param {{ catalog: () => Array<object>, defaultPermissionPreset?: string | null, control: object }} deps
 * @returns {PermissionPolicy}
 */
export function createPermissionPolicy({ catalog, defaultPermissionPreset, control }) {
  if (control?.auth !== undefined && control.auth !== 'static') {
    throw new Error(`control.auth "${String(control.auth)}" has no permission policy implementation yet`)
  }
  return new RemoteCatalogPolicy({
    catalog,
    defaultPermissionPreset,
    allowedPermissions: control?.allowedPermissions ?? null,
    allowedWorkspaces: control?.allowedWorkspaces ?? null,
  })
}
