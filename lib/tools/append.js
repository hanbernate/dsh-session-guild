/**
 * `guild_append`: deliver a follow-up instruction to an existing agent.
 *
 * Two cases, and the difference is what the client can wait for:
 *
 * - `in_progress`: the current round is still open, so the message is only
 *   delivered (steering). No receiver is registered and the round does not
 *   change; the agent's report settles the round that is already open.
 * - `completed`: the follow-up needs a new answer, so it opens round N+1. The
 *   new `guild-commission` job is registered **first** (owner: the client session),
 *   the record is reopened with the new round and job id, and only then is the
 *   message delivered. A host that cannot register the job therefore fails
 *   before the commission is reopened.
 *
 * `cancelled`/`failed`/`declined` commissions refuse an append: there is no receiver
 * to settle and no open round to continue (`declined` is terminal and `guild_resume`
 * does not select it either), so the caller must publish a new commission. An
 * archived agent also refuses, with the executable path spelled out:
 * `guild_resume` (naming the commission id — completed commissions restore too), then
 * append again.
 * @module dsh-session-guild/lib/tools/append
 */

import { commissionView } from '../shared/commission-view.js'
import { records } from '../shared/records.js'
import { render as toolRender } from './render.js'

/** @typedef {import('../../types/domain.js').AppendArgs} AppendArgs */
/** @typedef {import('../../types/domain.js').AppendResult} AppendResult */
/** @typedef {import('../../types/domain.js').GuildContentBlock} GuildContentBlock */
/** @typedef {import('../../types/domain.js').GuildRuntime} GuildRuntime */
/** @typedef {import('../../types/domain.js').GuildToolDefinition} GuildToolDefinition */
/** @typedef {import('./render.js').ToolRuntime} ToolRuntime */

/** Model-facing copy; the schema below stays structural. */
const PARAMETER_DESCRIPTION = {
  tool: '向 guild_publish_commission 创建的委托追加一条后续指令。可用它要求修正、推进下一步或补充缺失的细节。'
    + '用 `commissionId` 定位委托；消息会作为用户消息投递到该委托的 commissionSession，并在其中开启新一轮。'
    + '委托处于 in_progress 时，消息只会被投递（引导）：当前轮保持打开，不会注册新的回报任务。'
    + '委托处于 completed 时，追加会开启下一轮：为当前会话注册一个新的 guild-commission 任务，commissionAgent 会针对该轮再回报一次。'
    + '处于 cancelled、failed 或 declined 状态的委托不能追加（没有可继续的开放轮次，guild_resume 也不会选中它们）；请改为发布新的委托。'
    + '工具结果是描述本次追加的紧凑结构化 JSON；请自行用用户的语言向用户说明结果，不要直接粘贴该 JSON。',
  commissionId: 'guild_publish_commission 返回的委托 id。',
  message: '后续指令。',
  files: '随后续指令投递的文件绝对路径，通常是文件句柄文本中保存的路径。'
    + '省略时会自动转发最新一条用户消息携带的文件；传 [] 表示不转发任何文件。',
}

/**
 * Render `guild_append`.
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
function createAppendTool(runtime) {
  const { cache, implementations } = /** @type {ToolRuntime} */ (runtime)

  /**
   * Durable `guild.commission` blocks waiting to be appended to the result.
   * `projectContent` runs immediately after the value is validated and the
   * summary is rendered, then removes the entry.
   * @type {Map<string, GuildContentBlock>}
   */
  const pendingBlocks = new Map()

  return {
    name: 'guild_append',
    description: PARAMETER_DESCRIPTION.tool,
    parameters: {
      type: 'object',
      properties: {
        commissionId: { type: 'string', description: PARAMETER_DESCRIPTION.commissionId },
        message: { type: 'string', description: PARAMETER_DESCRIPTION.message },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: PARAMETER_DESCRIPTION.files,
        },
      },
      required: ['commissionId', 'message'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          commission: commissionView.commissionSchema,
          delivered: { type: 'boolean' },
        },
        required: ['commission', 'delivered'],
        additionalProperties: false,
      },
      render,
    },
    /**
     * The durable side of the append is this `guild.commission` block: a cold
     * client cache folds it in message order and reopens the round. It rides
     * `projectContent` so it never widens the commissionClient-facing output.
     */
    projectContent(_exec, result) {
      if (result.isError) return undefined
      const value = /** @type {AppendResult | undefined} */ (result.value)
      const commissionId = value?.commission?.commissionId
      if (typeof commissionId !== 'string') return undefined
      const pendingBlock = pendingBlocks.get(commissionId)
      if (pendingBlock === undefined) return undefined
      pendingBlocks.delete(commissionId)
      return [...result.content, pendingBlock]
    },
    async execute(args, exec) {
      const session = exec.agent?.session
      if (session === undefined) throw new Error('guild_append 需要调用方 Session')
      await cache.ensureClient(session)
      const input = /** @type {Partial<AppendArgs>} */ (args ?? {})
      const commissionId = String(input.commissionId ?? '').trim()
      if (commissionId.length === 0) throw new Error('必须提供 commissionId')
      const message = String(input.message ?? '').trim()
      if (message.length === 0) throw new Error('message 不能为空')

      const record = cache.get(commissionId)
      if (record === undefined) {
        throw new Error(`委托 ${commissionId} 不是本会话发布的委托`)
      }
      if (record.clientSessionId !== String(session.id)) {
        throw new Error(`委托 ${record.id} 属于另一个 commissionClient 会话的委托`)
      }
      if (record.status === records.RECORD_STATUS.Cancelled || record.status === records.RECORD_STATUS.Failed || record.status === records.RECORD_STATUS.Declined) {
        throw new Error(
          `委托 ${record.id} 状态为 ${record.status}，没有可继续的开放轮次——请改为发布新的委托`,
        )
      }

      const entry = /** @type {import('./render.js').ResolvedEntry<'append'>} */ (
        implementations.require(record.implementation, 'append')
      )
      const value = await entry.append({ record, args: /** @type {AppendArgs} */ (args), exec })
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`implementation "${entry.label}" 的 append 未返回结果对象`)
      }
      const pendingBlock = value.pendingBlock
      const result = value.result
      if (pendingBlock === null || typeof pendingBlock !== 'object' || Array.isArray(pendingBlock)
        || typeof pendingBlock.type !== 'string' || pendingBlock.type === '') {
        throw new Error(`implementation "${entry.label}" 的 append 未返回 pendingBlock 内容块`)
      }
      if (result === null || typeof result !== 'object' || Array.isArray(result)) {
        throw new Error(`implementation "${entry.label}" 的 append 未返回客户端结果对象`)
      }
      const returnedCommissionId = result.commission?.commissionId
      if (typeof returnedCommissionId !== 'string' || returnedCommissionId === '') {
        throw new Error(`implementation "${entry.label}" 的 append 未返回 commission.commissionId`)
      }
      pendingBlocks.set(returnedCommissionId, pendingBlock)
      return result
    },
  }
}

export const append = Object.freeze({
  render,
  createAppendTool,
})
