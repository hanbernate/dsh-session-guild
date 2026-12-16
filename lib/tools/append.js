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
 * `cancelled`/`failed` commissions refuse an append: there is no receiver to settle
 * and no open round to continue, so the caller must publish a new commission. An
 * archived agent also refuses, with the executable path spelled out:
 * `guild_resume` (naming the commission id — completed commissions restore too), then
 * append again.
 * @module dsh-session-guild/lib/tools/append
 */

import { publishCommissionBlock } from '../shared/publish-render.js'
import { requireImplementationOperation, implementationOfRecord } from '../contracts/record.js'

/** Model-facing copy; the schema below stays structural. */
const PARAMETER_DESCRIPTION = {
  tool: '向 guild_publish_commission 创建的委托追加一条后续指令。可用它要求修正、推进下一步或补充缺失的细节。'
    + '用 `commissionId` 定位委托；消息会作为用户消息投递到该委托的 commissionSession，并在其中开启新一轮。'
    + '委托处于 in_progress 时，消息只会被投递（引导）：当前轮保持打开，不会注册新的回报任务。'
    + '委托处于 completed 时，追加会开启下一轮：为当前会话注册一个新的 guild-commission 任务，处理方会针对该轮再回报一次。'
    + '处于 cancelled 或 failed 状态的委托不能追加；请改为发布新的委托。'
    + '工具结果是描述本次追加的紧凑结构化 JSON；请自行用用户的语言向用户说明结果，不要直接粘贴该 JSON。',
  commissionId: 'guild_publish_commission 返回的委托 id。',
  message: '后续指令。',
  files: '随后续指令投递的文件绝对路径，通常是文件句柄文本中保存的路径。'
    + '省略时会自动转发最新一条用户消息携带的文件；传 [] 表示不转发任何文件。',
}

/**
 * @param {object} runtime
 */
export function createAppendTool(runtime) {
  const { cache, peers, implementations } = runtime

  /**
   * Internal append results waiting for their durable `guild.commission` block.
   * `projectContent` runs immediately after the value is validated and the
   * summary is rendered, then removes the entry.
   * @type {Map<string, object>}
   */
  const pendingRecords = new Map()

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
          delivered: { type: 'boolean' },
          running: { type: 'boolean' },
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
          round: { type: 'integer' },
          delivery: { type: 'string' },
          jobId: { type: 'string' },
          note: { type: 'string' },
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
        },
        required: ['delivered', 'running', 'commissionId', 'workspace', 'round'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    /**
     * The durable side of the append is this `guild.commission` block: a cold
     * client cache folds it in message order and reopens the round. It rides
     * `projectContent` so it never widens the questClient-facing output.
     */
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
      if (agent === undefined) throw new Error('guild_append 需要由 Agent 支撑的会话')
      const commissionId = String(args?.commissionId ?? '').trim()
      if (commissionId.length === 0) throw new Error('必须提供 commissionId')
      const message = String(args?.message ?? '').trim()
      if (message.length === 0) throw new Error('message 不能为空')

      await cache.ensureClient(agent.session)
      const record = cache.get(commissionId)
      if (record === undefined) {
        throw new Error(`委托 ${commissionId} 不是本会话发布的委托`)
      }
      if (record.clientSessionId !== String(agent.session.id)) {
        throw new Error(`委托 ${record.id} 属于另一个委托方会话的委托`)
      }
      if (record.status === 'cancelled' || record.status === 'failed' || record.status === 'declined') {
        throw new Error(
          `委托 ${record.id} 状态为 ${record.status}，没有可继续的开放轮次——请改为发布新的委托`,
        )
      }

      const kind = implementationOfRecord({ record })
      const entry = requireImplementationOperation(implementations, kind, 'append')
      const value = await entry.append({ record, args, exec })
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`契约实现 "${entry.label}" 的 append 未返回结果对象`)
      }
      const pendingRecord = value.pendingRecord
      const result = value.result
      if (pendingRecord === null || typeof pendingRecord !== 'object' || Array.isArray(pendingRecord)) {
        throw new Error(`契约实现 "${entry.label}" 的 append 未返回 pendingRecord 对象`)
      }
      if (result === null || typeof result !== 'object' || Array.isArray(result)) {
        throw new Error(`契约实现 "${entry.label}" 的 append 未返回客户端结果对象`)
      }
      if (typeof pendingRecord.commissionId !== 'string' || pendingRecord.commissionId === '') {
        throw new Error(`契约实现 "${entry.label}" 的 append 返回的 pendingRecord 缺少 commissionId`)
      }
      if (typeof result.commissionId !== 'string' || result.commissionId === '') {
        throw new Error(`契约实现 "${entry.label}" 的 append 未返回 commissionId`)
      }
      if (result.commissionId !== pendingRecord.commissionId) {
        throw new Error(`契约实现 "${entry.label}" 的 append 返回的客户端结果对应了不同的 commissionId`)
      }
      pendingRecords.set(result.commissionId, pendingRecord)
      return result
    },
  }
}
