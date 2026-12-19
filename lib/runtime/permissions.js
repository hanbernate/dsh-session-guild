/**
 * Initial-permission resolution for the commission session, plus the optional
 * pre-publish confirmation.
 *
 * The catalog shape is read by `lib/shared/compat.js`, so this module only
 * consumes the normalized `{ value, name, sandbox, approval }` options.
 * @module dsh-session-guild/lib/runtime/permissions
 */

import { compat } from '../shared/compat.js'
import { signals } from '../shared/signals.js'

/** @typedef {import('../../types/domain.js').NormalizedConfig} NormalizedConfig */
/** @typedef {import('../../types/host.js').ApprovalService} ApprovalService */
/** @typedef {import('../../types/host.js').Logger} Logger */
/** @typedef {import('../../types/host.js').PermissionPresetsService} PermissionPresetsService */
/** @typedef {import('../../types/host.js').SandboxPolicyService} SandboxPolicyService */
/** @typedef {import('../../types/host.js').AgentLike} AgentLike */
/** @typedef {import('../../types/host.js').SessionLike} SessionLike */
/** @typedef {import('../../types/host.js').ToolExec} ToolExec */
/** @typedef {import('../../types/host.js').WorkspaceDescriptor} WorkspaceDescriptor */

/**
 * Resolved initial permission for one commission session.
 * @typedef {Object} PermissionResolution
 * @property {'explicit'|'default'|'inherit'|'inherit-custom'} [mode] - how it was chosen.
 * @property {string} [name] - selected catalog preset key.
 * @property {string} [sandbox] - sandbox mode of the selected preset.
 * @property {string} [note] - non-fatal fact for the publish result.
 * @property {string} [current] - caller permission when inheriting an uncatalogued mode.
 */

/** User-facing labels for the bundled permission presets, matching DSH's zh-CN UI. */
/** @type {Readonly<Record<string, string>>} */
const PERMISSION_LABELS = Object.freeze({
  'read-only': '仅可查看',
  'workspace-write': '工作区内修改',
  'danger-full-access': '完全权限',
})

/**
 * @param {{
 *   settings: NormalizedConfig,
 *   permissionPresets?: PermissionPresetsService,
 *   approval?: ApprovalService,
 *   sandboxPolicy?: SandboxPolicyService,
 *   logger?: Logger,
 * }} deps
 */
function createPermissions({ settings, permissionPresets, approval, sandboxPolicy, logger }) {
  /**
   * The DSH permission-presets service; this plugin does not work without it.
   * @returns {PermissionPresetsService}
   */
  function presets() {
    const service = permissionPresets
    if (service === undefined) {
      throw new Error('session-guild 需要 DSH 的 permission-presets 插件（ctx.permissionPresets）')
    }
    return service
  }

  /**
   * Preset values this deployment can switch to.
   * @returns {Array<{ value: string, name: string, sandbox?: string, approval?: string }>}
   */
  function presetCatalog() {
    try {
      return compat.catalogPresetOptions(presets())
    } catch (error) {
      logger?.warn?.(`session-guild: 权限目录不可用：${String(error)}`)
      return []
    }
  }

  /**
   * Pick the initial permission of the commission session.
   * An explicit argument wins, then the configured default, then the caller's
   * own permission (the `null` configuration).
   * @param {unknown} requested - model-provided preset key, when any.
   * @param {AgentLike | undefined} [agent] - tool execution agent.
   * @returns {PermissionResolution}
   */
  function resolvePermission(requested, agent) {
    const catalog = presetCatalog()
    const explicit = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : undefined
    if (explicit !== undefined) {
      if (catalog.length === 0) {
        throw new Error('session-guild 需要 DSH permission-presets 暴露可选的权限预设')
      }
      const hit = catalog.find(preset => preset.value === explicit)
      if (hit === undefined) {
        throw new Error(`未知权限 "${explicit}"；可用预设：${catalog.map(preset => preset.value).join(', ')}`)
      }
      return { mode: 'explicit', name: hit.value, sandbox: hit.sandbox }
    }

    const configured = settings.defaultPermissionPreset
    if (configured !== null && configured !== undefined && String(configured).trim() !== '') {
      const wanted = String(configured).trim()
      const hit = catalog.find(preset => preset.value === wanted)
      if (hit !== undefined) return { mode: 'default', name: hit.value, sandbox: hit.sandbox }
      const fallback = catalog.find(preset => preset.value === 'read-only') ?? catalog[0]
      logger?.warn?.(`session-guild: defaultPermissionPreset "${wanted}" 不在权限目录中，改用 "${fallback?.value ?? 'n/a'}"`)
      if (fallback !== undefined) {
        return {
          mode: 'default',
          name: fallback.value,
          sandbox: fallback.sandbox,
          note: `defaultPermissionPreset "${wanted}" 不可用，已改用 "${fallback.value}"`,
        }
      }
      return { mode: 'default', name: wanted }
    }

    // null / omitted: inherit the caller's current permission.
    const service = presets()
    if (agent === undefined) {
      return { mode: 'inherit', note: '没有 Agent 支持的会话；commissionAgent 沿用部署默认权限' }
    }
    /** @type {string | undefined} */
    let current
    try {
      current = /** @type {string | undefined} */ (service.current(agent.session))
    } catch (error) {
      return { mode: 'inherit', note: `无法读取调用方的 sandboxPermission：${String(error)}` }
    }
    const hit = catalog.find(preset => preset.value === current)
    if (hit !== undefined) return { mode: 'inherit', name: hit.value, sandbox: hit.sandbox }
    return { mode: 'inherit-custom', current }
  }

  /**
   * Write the resolved permission into the new Session once, at creation time.
   * @param {SessionLike} session - newly created commission session.
   * @param {PermissionResolution} permission - resolved initial permission.
   * @param {AgentLike | undefined} agent - tool execution agent.
   * @param {string[]} notes - collected non-fatal facts.
   * @returns {Promise<string>} The permission label recorded in the commission.
   */
  async function applyPermission(session, permission, agent, notes) {
    const service = presets()
    if (permission.mode === 'inherit-custom') {
      let mode
      try {
        mode = sandboxPolicy?.resolve?.({ session: agent.session })?.mode
      } catch {
        mode = undefined
      }
      if (mode !== undefined) {
        try {
          session.append('sandbox/mode', { mode })
        } catch (error) {
          notes.push(`无法继承沙箱模式（${String(error)}）`)
        }
      }
      let policy
      try {
        policy = approval?.overrideOf?.(agent.session)
      } catch {
        policy = undefined
      }
      if (policy !== undefined) {
        try {
          session.append('approval/policy', { policy })
        } catch (error) {
          notes.push(`无法继承审批策略（${String(error)}）`)
        }
      }
      return permission.current ?? 'custom'
    }
    if (permission.name === undefined) {
      notes.push('permissionPresets 未解析出预设；commissionSession 沿用部署默认权限')
      return 'deployment-default'
    }
    try {
      service.set(session, permission.name)
      return permission.name
    } catch (error) {
      notes.push(`无法设置权限 "${permission.name}"：${String(error)}`)
      return 'deployment-default'
    }
  }

  /**
   * The permission a commission starts with when `permission` is omitted, as
   * model-facing text. The configuration (`defaultPermissionPreset`) decides
   * it, so the wording lives here and `guild_publish_commission` only embeds it.
   * @returns {string}
   */
  function defaultPermissionText() {
    const configured = settings.defaultPermissionPreset
    if (configured === null || configured === undefined || String(configured).trim() === '') {
      return '调用方会话的权限（继承）'
    }
    const value = String(configured).trim()
    return `「${PERMISSION_LABELS[value] ?? value}」`
  }

  /**
   * Ask the user before creating the commission session. Off unless the deployment
   * opts in with `requireApproval: true`; there is no per-workspace allowlist —
   * every workspace starts automatically.
   * @param {AgentLike} agent - tool execution agent.
   * @param {ToolExec} exec - tool execution context.
   * @param {WorkspaceDescriptor} workspace - resolved target workspace.
   * @param {PermissionResolution} permission - resolved initial permission.
   * @param {string} commission - commission text.
   * @param {Array<{ name: string, bytes?: number }>} [files] - files that will be delivered.
   * @returns {Promise<{ ok: boolean, message?: string }>}
   */
  async function confirmPublishCommission(agent, exec, workspace, permission, commission, files = []) {
    if (settings.requireApproval !== true) return { ok: true }
    const service = approval
    if (service === undefined) {
      return { ok: false, message: '审批服务不可用，因此拒绝本次委托，而不是未经确认就启动' }
    }
    let policy
    try {
      policy = service.overrideOf?.(agent.session)
    } catch {
      policy = undefined
    }
    if (policy === 'never') {
      return {
        ok: false,
        message: '此会话从不请求审批（策略 "never"）；请为此配置设置 requireApproval: false，或将会话切换到 "ask"',
      }
    }
    const label = `${workspace.title} (${workspace.path})`
    const preview = commission.length > 400 ? `${commission.slice(0, 400)}…` : commission
    const fileLines = files.length === 0 ? '' : `\n\n附件：\n${files.map(file => `- ${file.name}${Number.isSafeInteger(file.bytes) ? `（${file.bytes} B）` : ''}`).join('\n')}`
    let outcome
    try {
      outcome = await service.request({
        agent,
        toolName: 'guild_publish_commission',
        callId: exec.callId,
        reason: `向工作区「${workspace.title}」交付一项需求`,
        displayReason: {
          en: `Start a new session in workspace "${label}" with permission "${permission.name ?? permission.current ?? 'inherited'}" and publish this commission?\n\n${preview}${fileLines}`,
          zh: `是否在工作区「${label}」新建会话，以「${permission.name ?? permission.current ?? '继承当前会话'}」权限接收该需求？\n\n${preview}${fileLines}`,
        },
        signal: signals.turnSignal(exec),
      })
    } catch (error) {
      return { ok: false, message: `审批请求失败：${String(error)}` }
    }
    if (outcome !== 'allowed-once') {
      return { ok: false, message: `委托未获批准（结果：${outcome}）` }
    }
    return { ok: true }
  }

  return { presetCatalog, resolvePermission, applyPermission, confirmPublishCommission, defaultPermissionText }
}

export const permissions = Object.freeze({ createPermissions })
