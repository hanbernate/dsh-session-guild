/**
 * `guild_list_commissions`: the client session's cross-workspace commission list.
 * Status is commission state; archived/running are only live observations.
 * A commission shows its current round and the model it was told to use (when the
 * publish named one), so a delegated review can be checked at a glance.
 * @module dsh-session-guild/lib/tools/list-commissions
 */

import { commissionView } from '../shared/commission-view.js'
import { render as toolRender } from './render.js'

/** Model-facing copy; the schema below stays structural. */
const PARAMETER_DESCRIPTION = {
  tool: '列出本会话跨工作区的委托。`in_progress` 表示 commissionSession 尚未回报，即使它处于空闲、等待授权、被中断或已归档状态。'
    + '只有在 commissionAgent 调用 guild_report 之后才会出现 `completed`。结果会显示当前轮次：commissionAgent 回报后，guild_append 会开启下一轮。'
    + '可用它回答“其他工作区还有什么在运行”，并找出应由 guild_resume 恢复的已归档 commissionSession。',
}

/**
 * Render `guild_list_commissions`.
 * @param {object} _args - tool arguments.
 * @param {object} value - tool result.
 * @returns {object[]} the result JSON block.
 */
function render(_args, value) {
  return toolRender.resultBlocks(value)
}

/**
 * @param {object} runtime
 */
function createListCommissionsTool(runtime) {
  const { cache, inbox, implementations } = runtime

  return {
    name: 'guild_list_commissions',
    description: PARAMETER_DESCRIPTION.tool,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          commissions: {
            type: 'array',
            items: commissionView.commissionSchema,
          },
        },
        required: ['commissions'],
        additionalProperties: false,
      },
      render,
    },
    async execute(args, exec) {
      const session = exec.agent?.session
      if (session === undefined) throw new Error('guild_list_commissions 需要调用方 Session')
      await cache.ensureClient(session)
      const records = cache.byClient(String(session.id))
      const commissions = []
      for (const original of records) {
        const isRemote = original.remote?.role === 'client'
        let observed
        let implementationNote
        try {
          const resolved = implementations.resolve(original.implementation, 'observe')
          if (resolved.entry === undefined) {
            implementationNote = resolved.error
          } else {
            observed = await resolved.entry.observe({ record: original, exec })
          }
        } catch {
          observed = undefined
        }
        const record = cache.get(original.id) ?? original
        const link = isRemote ? inbox.stateOf(record.remote.node) : undefined
        const linkNote = link !== undefined && (link.state === 'offline' || link.state === 'unauthorized' || link.state === 'stopped')
          ? `远端节点「${record.remote.nodeName ?? record.remote.node}」链路 ${link.state}${link.error === undefined ? '' : `：${link.error}`}`
          : undefined
        const notes = [linkNote, implementationNote, typeof record.note === 'string' && record.note !== '' ? record.note : undefined]
          .filter(value => value !== undefined).join('；')
        commissions.push(commissionView.commissionView({ ...record, note: undefined, notes: undefined }, {
          ...(observed === undefined ? {} : {
            observed: {
              ...(typeof observed.archived === 'boolean' ? { archived: observed.archived } : {}),
              ...(typeof observed.running === 'boolean' ? { running: observed.running } : {}),
            },
          }),
          notes: notes === '' ? undefined : [notes],
        }))
      }
      return { commissions }
    },
  }
}

export const listCommissions = Object.freeze({
  render,
  createListCommissionsTool,
})
