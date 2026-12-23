/**
 * `guild_publish_commission`: create a fresh ordinary Session in another
 * workspace, seed its permission, cache the commission, and deliver its requirement.
 * @module dsh-session-guild/lib/tools/publish-commission
 */

import { registry } from '../contracts/registry.js'
import { commissionView } from '../shared/commission-view.js'
import { render as toolRender } from './render.js'

/** @typedef {import('../../types/domain.js').GuildContentBlock} GuildContentBlock */
/** @typedef {import('../../types/domain.js').GuildRuntime} GuildRuntime */
/** @typedef {import('../../types/domain.js').GuildToolDefinition} GuildToolDefinition */
/** @typedef {import('../../types/domain.js').PublishArgs} PublishArgs */
/** @typedef {import('../../types/domain.js').PublishResult} PublishResult */
/** @typedef {import('./render.js').ToolRuntime} ToolRuntime */

/**
 * Runtime as seen by `guild_publish_commission`: the entry-tool runtime plus the
 * permission catalog.
 * @typedef {ToolRuntime & {
 *   permissions: {
 *     presetCatalog(): Array<{ value: string, name?: string, sandbox?: string, approval?: string }>
 *     defaultPermissionText(): string
 *   }
 * }} PublishRuntime
 */

/**
 * Model-facing copy. Static text lives here so the schema below stays
 * structural; runtime-dependent text stays a computed field.
 */
const PARAMETER_DESCRIPTION = {
  tool: '发布委托：在目标工作区创建一个全新的普通 commissionSession（会显示在该工作区的侧边栏中），'
    + '设置其初始权限，并把 commission 作为第一条用户消息投递过去，由 commissionAgent 在 commissionSession 中执行并回报给 commissionClient。'
    + '适用于把工作交给另一个工作区、远端节点，或需要用户可见并能对话的子会话；'
    + '聚焦、自包含、不需要监督或侧边栏会话的任务应使用 subagent。'
    + '首次向远端节点（p2p 或 guild-server）投递前，先调用 guild_list_workspaces，把候选节点/工作区做成带说明的选项与用户交互；'
    + '用户选定目标后再发布，并用 `routingReason` 说明为什么投递到该用户机/工作区、`routingSource` 标明目标来源。'
    + '远端发布不使用插件审批卡；本地 `requireApproval` 行为只属于本地实现。',
  workspace: '目标工作区：id、标题、绝对路径或目录 basename。允许使用当前工作区，会在其中创建一个与本会话并列的子会话（共享同一 checkout，避免同时修改同一批文件）。'
    + '其他 implementation 可能接受其特有的工作区 ref，例如 `nodeId/workspaceId`。'
    + 'guild-server 多节点工作区用 `<配置节点 id>/<routingId>`（形如 "S/N1/main"）精确指定；'
    + '未限定写法命中多个候选时会报错并列出候选，不会静默选取第一个。',
  commission: '委托内容：目标与验收标准，需自成一体。commissionSession 看不到当前对话。不要放入执行计划或思路；如何完成由 commissionAgent 决定。'
    + '默认发送终态回报前要先在本会话与用户确认；只有要明确授权跳过这一步时，才在这段文本里写出来（例如「无需确认，直接回报」）。'
    + '其他回报要求也写在这段文本里；插件不会额外添加。',
  files: '随委托投递的文件绝对路径，通常是文件句柄文本中保存的路径。'
    + '省略时会自动转发最新一条用户消息携带的文件；传 [] 表示不转发任何文件。'
    + '文件会以只读方式附加到 commissionSession，绝不会进入模型上下文；远端 implementation 会通过节点间传输路由接收这些文件，并受双方节点的文件大小限制。',
  title: 'commissionSession 的标题：这条委托的简短名称，会显示在该会话的侧边栏条目和委托列表中。'
    + '写一个点明交付物或结果的标题——几个词，中文不超过约 12 个字——'
    + '不要写成句子，不要重复委托内容，也不要带结尾标点。',
  provider: '可选的模型 provider 路由，用于 commissionSession（例如 "opencode-go"）。'
    + '需与 model 一起提供，或两者都省略以沿用部署的默认模型。'
    + '该选择只影响这一个会话，不会改变部署的默认模型。'
    + '只有 local implementation 支持它：远端 implementation 始终使用其自身部署的默认模型。',
  model: '可选的 provider 下的模型 id。必须存在于宿主的模型目录中；不可用的路由会在需求投递前使发布失败。',
  reasoningEffort: '可选的推理强度，用于显式指定的 provider/model。需要同时提供 provider 和 model，且必须是该模型声明支持的取值。',
  group: '可选的接收方 ACL 组 id。在 guild-server implementation 上省略时，服务器会解析 commissionClient 的主组并返回生效的组；'
    + '如果 commissionClient 没有主组或主组不明确，请显式传入。'
    + '直连节点没有组，因此 access 的 group 位为 0。'
    + '组仅用于选择 ACL 受众；`workspace` 仍然指定执行目标。',
  access: '委托的 ACL 权限模式，与 `sandboxPermission` 无关：三位八进制，依次是 owner、group、other；'
    + '每位 4=读（正文、状态、报告、事件）、2=写（追加、steer、取消）、1=认领执行（领取、执行、提交完成或拒绝）。'
    + '默认为 750。',
  routingReason: '为什么把委托投递到这台用户机/这个工作区：目标机器或工作区具备完成委托所需的资源、环境或人。'
    + '远端实现必填；本地委托可选。',
  routingSource: '目标选择来源：`user_selected`（用户自己指定目标，或从候选中选择了非模型推荐项）'
    + '或 `model_inferred`（用户选择了模型标为“推荐”的选项，或明确让模型决定）；默认 `model_inferred`。'
    + '插件无法验证该来源，由 guild-workflow skill 约束写法。',
}

/**
 * Render `guild_publish_commission`.
 * @param {unknown} _args - tool arguments.
 * @param {unknown} value - tool result.
 * @returns {GuildContentBlock[]} the result JSON block.
 */
function render(_args, value) {
  return toolRender.resultBlocks(value)
}

/**
 * @param {GuildRuntime} runtime
 * @returns {GuildToolDefinition}
 */
function createPublishCommissionTool(runtime) {
  const { permissions, implementations } = /** @type {PublishRuntime} */ (runtime)
  const catalog = permissions.presetCatalog()
  const names = catalog.map(preset => preset.value)
  // The permission module owns the default; this file only embeds its wording.
  const defaultText = permissions.defaultPermissionText()
  const sandboxPermissionField = {
    type: 'string',
    description:
      `新会话的初始沙箱权限预设。选择与用户要求相符的值。`
      + `省略时，commissionSession 会以${defaultText}启动；只有委托需要写权限时才传入更高的预设。`
      + `在远端节点上，这只是需求而不是授权：该会话以节点的默认权限启动，由其用户自行提升权限。`
      + `可选值：${names.length > 0 ? names.join(', ') : '（无权限目录）'}`,
    ...(names.length > 0 ? { enum: names } : {}),
  }

  /**
   * Durable `guild.commission` blocks waiting to be appended to the result.
   * `projectContent` runs immediately after the value is validated and the
   * summary is rendered, then removes the entry.
   * @type {Map<string, GuildContentBlock>}
   */
  const pendingBlocks = new Map()

  return {
    name: 'guild_publish_commission',
    description: PARAMETER_DESCRIPTION.tool,
    parameters: {
      type: 'object',
      properties: {
        implementation: registry.publishImplementationField(implementations),
        workspace: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.workspace,
        },
        commission: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.commission,
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: PARAMETER_DESCRIPTION.files,
        },
        title: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.title,
        },
        sandboxPermission: sandboxPermissionField,
        provider: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.provider,
        },
        model: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.model,
        },
        reasoningEffort: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.reasoningEffort,
        },
        group: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.group,
        },
        access: {
          type: 'string',
          pattern: '^[0-7]{3}$',
          description: PARAMETER_DESCRIPTION.access,
        },
        routingReason: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.routingReason,
        },
        routingSource: {
          type: 'string',
          enum: ['user_selected', 'model_inferred'],
          description: PARAMETER_DESCRIPTION.routingSource,
        },
      },
      required: ['workspace', 'commission', 'title'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          commission: commissionView.commissionSchema,
        },
        required: ['commission'],
        additionalProperties: false,
      },
      render,
    },
    projectContent(_exec, result) {
      if (result.isError) return undefined
      const value = /** @type {PublishResult | undefined} */ (result.value)
      const commissionId = value?.commission?.commissionId
      if (typeof commissionId !== 'string') return undefined
      const pendingBlock = pendingBlocks.get(commissionId)
      if (pendingBlock === undefined) return undefined
      pendingBlocks.delete(commissionId)
      return [...result.content, pendingBlock]
    },
    async execute(args, exec) {
      const input = /** @type {Partial<PublishArgs>} */ (args ?? {})
      const commission = String(input.commission ?? '').trim()
      if (commission.length === 0) throw new Error('commission 不能为空')

      const label = input.implementation === undefined ? 'local' : String(input.implementation)
      const entry = implementations.byLabel(label)
      if (entry === undefined) {
        const available = implementations.entriesFor('publish').map(item => item.label)
        throw new Error(`未知的 implementation "${label}"；可选值：${available.join(', ') || '（无）'}`)
      }
      if (typeof entry.publish !== 'function') {
        throw new Error(`implementation "${label}" 不支持 publish`)
      }
      const value = await (/** @type {import('./render.js').ResolvedEntry<'publish'>} */ (entry))
        .publish({ args: /** @type {PublishArgs} */ (args), exec })
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`implementation "${label}" 的 publish 未返回结果对象`)
      }
      const pendingBlock = value.pendingBlock
      const result = value.result
      if (pendingBlock === null || typeof pendingBlock !== 'object' || Array.isArray(pendingBlock)
        || typeof pendingBlock.type !== 'string' || pendingBlock.type === '') {
        throw new Error(`implementation "${label}" 的 publish 未返回 pendingBlock 内容块`)
      }
      if (result === null || typeof result !== 'object' || Array.isArray(result)) {
        throw new Error(`implementation "${label}" 的 publish 未返回客户端结果对象`)
      }
      const commissionId = result.commission?.commissionId
      if (typeof commissionId !== 'string' || commissionId === '') {
        throw new Error(`implementation "${label}" 的 publish 未返回 commission.commissionId`)
      }
      pendingBlocks.set(commissionId, pendingBlock)
      return result
    },
  }
}

export const publishCommission = Object.freeze({
  render,
  createPublishCommissionTool,
})
