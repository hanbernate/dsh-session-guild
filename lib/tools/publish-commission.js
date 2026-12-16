/**
 * `guild_publish_commission`: create a fresh ordinary Session in another
 * workspace, seed its permission, cache the commission, and deliver its requirement.
 * @module dsh-session-guild/lib/tools/publish-commission
 */

import { publishImplementationField } from '../contracts/registry.js'

/**
 * Model-facing copy. Static text lives here so the schema below stays
 * structural; runtime-dependent text stays a computed field.
 */
const PARAMETER_DESCRIPTION = {
  tool: '发布委托：在目标工作区创建一个全新的普通 commissionSession（会显示在该工作区的侧边栏中），'
    + '设置其初始权限，并把 commission 作为第一条用户消息投递过去，由 commissionAgent 在 commissionSession 中执行并回报给 commissionClient。'
    + '适用于把工作交给另一个工作区、远端节点，或需要用户可见并能对话的子会话；'
    + '聚焦、自包含、不需要监督或侧边栏会话的任务应使用 subagent。',
  workspace: '目标工作区：id、标题、绝对路径或目录 basename。允许使用当前工作区，会在其中创建一个与本会话并列的子会话（共享同一 checkout，避免同时修改同一批文件）。'
    + '其他 implementation 可能接受其特有的工作区 ref，例如 `peerId/workspaceId`。',
  commission: '委托内容：目标与验收标准，需自成一体。commissionSession 看不到当前对话。不要放入执行计划或思路；如何完成由 commissionAgent 决定。'
    + '任何回报要求（例如是否在回报前先与用户确认）都应写在这段文本里；插件不会额外添加。',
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
    + '直连节点没有组，因此组权限位为空。'
    + '组仅用于选择 ACL 受众；`workspace` 仍然指定执行目标。',
  access: '委托的 ACL 权限位，与 `sandboxPermission` 无关：owner/group/other × read/write/complete。'
    + '默认为 750（owner rwx、生效组 r-x、other ---）。',
}

/**
 * @param {object} runtime
 */
export function createPublishCommissionTool(runtime) {
  const { permissions, implementations } = runtime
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
   * @type {Map<string, object>}
   */
  const pendingBlocks = new Map()

  return {
    name: 'guild_publish_commission',
    description: PARAMETER_DESCRIPTION.tool,
    parameters: {
      type: 'object',
      properties: {
        implementation: publishImplementationField(implementations),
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
          type: 'object',
          description: PARAMETER_DESCRIPTION.access,
          properties: {
            owner: { type: 'string', pattern: '^[r-][w-][x-]$' },
            group: { type: 'string', pattern: '^[r-][w-][x-]$' },
            other: { type: 'string', pattern: '^[r-][w-][x-]$' },
          },
          additionalProperties: false,
        },
      },
      required: ['workspace', 'commission', 'title'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          commissionId: { type: 'string' },
          commissionSessionId: { type: 'string' },
          workspace: { type: 'string' },
          extra: {
            description: '由所选 implementation 自行定义和消费的附加结果字段；工具不校验其内部结构。',
          },
          files: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                bytes: { type: 'integer' },
              },
              required: ['name'],
              additionalProperties: false,
            },
          },
          jobId: { type: 'string' },
          notes: { type: 'array', items: { type: 'string' } },
        },
        required: ['commissionId', 'workspace', 'notes'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    projectContent(_exec, result) {
      if (result.isError) return undefined
      const commissionId = result.value?.commissionId
      if (typeof commissionId !== 'string') return undefined
      const pendingBlock = pendingBlocks.get(commissionId)
      if (pendingBlock === undefined) return undefined
      pendingBlocks.delete(commissionId)
      return [...result.content, pendingBlock]
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('guild_publish_commission 需要由 Agent 支撑的会话')
      const commission = String(args?.commission ?? '').trim()
      if (commission.length === 0) throw new Error('commission 不能为空')

      const label = args?.implementation === undefined ? 'local' : String(args.implementation)
      const entry = implementations.byLabel(label)
      if (entry === undefined) {
        const available = implementations.entriesFor('publish').map(item => item.label)
        throw new Error(`未知的 implementation "${label}"；可选值：${available.join(', ') || '（无）'}`)
      }
      if (typeof entry.publish !== 'function') {
        throw new Error(`implementation "${label}" 不支持 publish`)
      }
      const value = await entry.publish({ args, exec })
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
      if (typeof result.commissionId !== 'string' || result.commissionId === '') {
        throw new Error(`implementation "${label}" 的 publish 未返回 commissionId`)
      }
      pendingBlocks.set(result.commissionId, pendingBlock)
      return result
    },
  }
}
