/**
 * Transport policy for incoming guild calls.
 *
 * The policy is deliberately thin: it validates the shape of a call and picks
 * the permission a commission session starts with. It does **not** decide
 * whether the receiving machine should accept a commission — that judgment belongs
 * to the session's intelligence (the person there and the agent), guided by the
 * `guild-receive` skill. `allowedWorkspaces` is the machine's **declared**
 * exposure list: it travels to the receiving session as context for that
 * judgment instead of rejecting the request here. There is no declared
 * permission ceiling — that judgment belongs to the receiving session too.
 *
 * The starting permission is the receiver's own `defaultPermissionPreset`
 * (read-only when unset). A remote request may state which permission it thinks
 * the work needs, but that statement is a requirement, not a grant: the caller
 * never chooses the executor's sandbox, and the person in the agent
 * session is the one who escalates when the work genuinely needs more.
 * @module dsh-session-guild/lib/runtime/policy
 */

import { PermissionPolicy, contracts } from './contracts.js'

/** @typedef {import('./contracts.js').GuildAction} GuildAction */
/** @typedef {import('./contracts.js').PermissionDecision} PermissionDecision */
/** @typedef {import('./contracts.js').PermissionPreset} PermissionPreset */
/** @typedef {import('./contracts.js').PermissionRequest} PermissionRequest */

/**
 * Catalog-backed policy for a directly connected DSH peer.
 */
export class RemoteCatalogPolicy extends PermissionPolicy {
  /**
   * @param {{
   *   catalog: () => PermissionPreset[],
   *   defaultPermissionPreset?: string | null,
   * }} config
   */
  constructor({ catalog, defaultPermissionPreset }) {
    super()
    this.readCatalog = typeof catalog === 'function' ? catalog : () => []
    this.defaultPermissionPreset = defaultPermissionPreset
  }

  get name() {
    return 'remote-catalog'
  }

  /**
   * Selectable presets of this peer.
   * @returns {Promise<PermissionPreset[]>}
   */
  async catalog() {
    return this.readCatalog()
  }

  /**
   * @param {PermissionRequest} request
   * @returns {Promise<PermissionDecision>}
   */
  async evaluate({ action, resource = {}, requestedSandboxPermission }) {
    if (!contracts.GUILD_ACTIONS.includes(action)) return contracts.deny('forbidden', `未知的 guild 动作 "${String(action)}"`)
    if (action === 'list-workspaces') return contracts.allow()
    if (action === 'publish') {
      const workspaceId = typeof resource.workspaceId === 'string' ? resource.workspaceId : ''
      if (workspaceId === '') return contracts.deny('request', 'publish 需要 workspace id')
      // Acceptance by workspace is a judgment for the receiving session, not a
      // transport gate: `allowedWorkspaces` reaches that session as context.
      return this.resolvePermission(requestedSandboxPermission)
    }
    // Status, subscription, cancellation, append, and resume are allowed for an
    // authenticated principal; the server checks that the commission belongs to it.
    return contracts.allow()
  }

  /**
   * Resolve the preset a commission session starts with.
   *
   * The starting preset is always this machine's default; the publisher's
   * request is recorded as a requirement so the receiving session can decide
   * what to do about it (accept under the default, ask its person to escalate,
   * or decline).
   * @param {unknown} requested - preset the publisher says the work needs.
   * @returns {PermissionDecision}
   */
  resolvePermission(requested) {
    const catalog = this.readCatalog()
    const values = catalog.map(preset => preset.value)
    if (catalog.length === 0) {
      return contracts.deny('unknown-permission', '此节点未暴露可选的权限预设（permissionPresets 未挂载或为空）')
    }
    const explicit = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : undefined

    const configured = typeof this.defaultPermissionPreset === 'string' && this.defaultPermissionPreset.trim() !== ''
      ? this.defaultPermissionPreset.trim()
      : 'read-only'
    const notes = []
    if (this.defaultPermissionPreset === null || this.defaultPermissionPreset === undefined || this.defaultPermissionPreset === '') {
      notes.push('本机没有配置默认权限，本会话按 read-only 启动')
    }
    let chosen = catalog.find(preset => preset.value === configured)
    if (chosen === undefined) {
      const fallback = catalog.find(preset => preset.value === 'read-only') ?? catalog[0]
      notes.push(`本机默认权限 "${configured}" 不在可选列表中，改用 "${fallback.value}"`)
      chosen = fallback
    }
    if (explicit !== undefined && explicit !== chosen.value) {
      const known = values.includes(explicit) ? '' : `（"${explicit}" 不是本机可选项）`
      notes.push(
        `commissionClient 请求权限 "${explicit}"${known}；本会话按本机默认 "${chosen.value}" 启动。`
        + '若任务确实需要更高权限，先在本会话向人申请放行，拿不到就拒收。',
      )
    }
    return contracts.allow({ grantedPermission: chosen.value, sandbox: chosen.sandbox, notes })
  }
}

/**
 * Build the configured policy.
 * @param {{ catalog: () => PermissionPreset[], defaultPermissionPreset?: string | null }} deps
 * @returns {PermissionPolicy}
 */
function createPermissionPolicy({ catalog, defaultPermissionPreset }) {
  // The policy is auth-agnostic: it only consumes the normalized catalog and
  // the receiver's default, whatever authenticated the caller. The declared
  // scope and ceiling are read by the publish flow when it builds the delivered
  // requirement; this policy does not enforce them.
  return new RemoteCatalogPolicy({
    catalog,
    defaultPermissionPreset,
  })
}

export const policy = Object.freeze({ createPermissionPolicy })
