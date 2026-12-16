/**
 * `guild_publish_commission`: create a fresh ordinary Session in another
 * workspace, seed its permission, cache the commission, and deliver its requirement.
 * @module dsh-session-guild/lib/tools/publish-commission
 */

import { publishCommissionBlock } from '../shared/publish-render.js'
import { publishImplementationField } from '../contracts/registry.js'

/**
 * Model-facing copy. Static text lives here so the schema below stays
 * structural; runtime-dependent text stays a computed field.
 */
const PARAMETER_DESCRIPTION = {
  tool: '发布委托：在目标工作区启动一个新的普通 commissionSession（会出现在该工作区的侧边栏中），设置其初始权限，'
    + '并把需求作为第一条用户消息投递过去。'
    + '术语：发布委托的会话是 questClient（client）；处理该委托的 agent 是 questAgent（agent），它在 commissionSession 中工作。'
    + '与子 agent 不同，承接会话只会收到目标和验收标准，并自行设计方案；'
    + '该工作区中的人可以亲自完成工作、指挥处理方或与其协作，也可以在委托运行期间提升权限。'
    + '当工作属于与当前工作区不同的工作区时（不要用 shell、read、edit 或 write 工具访问那个工作区），'
    + '当用户需要一个能看见、能对话的子会话时，或当本会话已经很长而工作应转到别处继续时，使用它。'
    + '聚焦且自成一体、既不需要监督也不需要侧边栏会话的任务，仍应使用标准子 agent。'
    + '`files` 把附件字节作为只读附件携带，绝不会作为模型上下文；远端契约实现会通过节点间传输路由接收这些文件，并受双方节点的文件大小限制。'
    + '委托之间相互独立——另一个工作区中的委托不会与本工作区共享文件或状态——因此可以同时发起多个委托，之后再收集它们的回报；'
    + '同工作区的子会话共享这个 checkout，所以不要发布一个会编辑你正在编辑的文件的子会话。'
    + '安装了额外的契约实现（例如 remote/guild-server）后，`workspace` 可以是契约实现特有的 ref，例如 `peerId/workspaceId`：'
    + '会话会在该契约实现上创建，出现在它的侧边栏中，并通过该实现的链路回报。'
    + '选中的契约实现会按自身的默认权限启动会话，并决定是否接受该委托；`sandboxPermission` 只是说明这项工作需要什么权限。'
    + '对于 `local` 之外的任何已安装契约实现，请求都必须指定 `implementation`，因为 `implementation` 默认是 `local`。'
    + '需求会原样投递；如果这次委派需要特定的回报要求，请写在 `commission` 里。'
    + '发布 → 回报 → 收集 → 追加这一循环请加载 `guild-workflow` skill；首次发起远端委托前请加载 `guild-remote`。'
    + '工具结果是描述已发布委托的紧凑结构化 JSON；请自行用用户的语言向用户说明结果，不要直接粘贴该 JSON。',
  workspace: '目标工作区：id、标题、绝对路径或目录 basename。允许使用当前工作区，会在其中开启一个子会话。可用 guild_list_workspaces 查找。',
  commission: '委托内容：目标与验收标准，需自成一体。承接会话看不到当前对话。不要放入你的执行计划或思路；如何完成工作由处理方决定。'
    + '任何回报要求（例如是否在回报前先与用户确认）都应写在这段文本里；插件不会额外添加。',
  files: '随委托投递的文件绝对路径，通常是文件句柄文本中保存的路径。'
    + '省略时会自动转发最新一条用户消息携带的文件；传 [] 表示不转发任何文件。'
    + '文件会以只读方式附加到承接会话，绝不会进入模型上下文。',
  title: '承接会话的标题：这条委托的简短名称，会显示在该会话的侧边栏条目和委托列表中。'
    + '写一个点明交付物或结果的标题——几个词，中文不超过约 12 个字——'
    + '不要写成句子，不要重复委托内容，也不要带结尾标点。',
  provider: '可选的模型 provider 路由，用于承接会话（例如 "opencode-go"）。'
    + '需与 model 一起提供，或两者都省略以沿用部署的默认模型。'
    + '该选择只影响这一个会话，不会改变部署的默认模型。'
    + '只有本机委托支持它：远端契约实现始终使用其自身部署的默认模型。',
  model: '可选的 provider 下的模型 id。必须存在于宿主的模型目录中；不可用的路由会在需求投递前使发布失败。',
  reasoningEffort: '可选的推理强度，用于显式指定的 provider/model。需要同时提供 provider 和 model，且必须是该模型声明支持的取值。',
  group: '可选的接收方 ACL 组 id。在 guild-server 契约实现上省略时，服务器会解析委托方的主组并返回生效的组；'
    + '如果委托方没有主组或主组不明确，请显式传入。'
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
      + `省略时，处理方会以 ${defaultText} 启动；只有委托需要写权限时才传入更高的预设。`
      + `在远端节点上，这只是需求而不是授权：该会话以节点的默认权限启动，由其用户自行提升权限。`
      + `可选值：${names.length > 0 ? names.join(', ') : '（无权限目录）'}`,
    ...(names.length > 0 ? { enum: names } : {}),
  }

  /**
   * Internal publish results waiting for their durable `guild.commission` block.
   * `projectContent` runs immediately after the value is validated and the
   * summary is rendered, then removes the entry.
   * @type {Map<string, object>}
   */
  const pendingRecords = new Map()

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
            type: 'object',
            properties: {
              sandboxPermission: { type: 'string' },
              group: { type: 'string' },
              access: {
                type: 'object',
                properties: {
                  owner: { type: 'string' },
                  group: { type: 'string' },
                  other: { type: 'string' },
                },
                required: ['owner', 'group', 'other'],
                additionalProperties: false,
              },
              selection: {
                type: 'object',
                properties: {
                  provider: { type: 'string' },
                  model: { type: 'string' },
                  reasoningEffort: { type: 'string' },
                },
                required: ['provider', 'model'],
                additionalProperties: false,
              },
            },
            additionalProperties: false,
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
      const pendingRecord = pendingRecords.get(commissionId)
      if (pendingRecord === undefined) return undefined
      pendingRecords.delete(commissionId)
      return [...result.content, publishCommissionBlock(pendingRecord)]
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
        throw new Error(`未知的契约实现 "${label}"；可选值：${available.join(', ') || '（无）'}`)
      }
      if (typeof entry.publish !== 'function') {
        throw new Error(`契约实现 "${label}" 不支持 publish`)
      }
      const value = await entry.publish({ args, exec })
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`契约实现 "${label}" 的 publish 未返回结果对象`)
      }
      const pendingRecord = value.pendingRecord
      const result = value.result
      if (pendingRecord === null || typeof pendingRecord !== 'object' || Array.isArray(pendingRecord)) {
        throw new Error(`契约实现 "${label}" 的 publish 未返回 pendingRecord 对象`)
      }
      if (result === null || typeof result !== 'object' || Array.isArray(result)) {
        throw new Error(`契约实现 "${label}" 的 publish 未返回客户端结果对象`)
      }
      if (typeof pendingRecord.commissionId !== 'string' || pendingRecord.commissionId === '') {
        throw new Error(`契约实现 "${label}" 的 publish 返回的 pendingRecord 缺少 commissionId`)
      }
      if (typeof result.commissionId !== 'string' || result.commissionId === '') {
        throw new Error(`契约实现 "${label}" 的 publish 未返回 commissionId`)
      }
      if (result.commissionId !== pendingRecord.commissionId) {
        throw new Error(`契约实现 "${label}" 的 publish 返回的客户端结果对应了不同的 commissionId`)
      }
      pendingRecords.set(result.commissionId, pendingRecord)
      return result
    },
  }
}
