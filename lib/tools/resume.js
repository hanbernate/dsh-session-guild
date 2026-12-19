/**
 * `guild_resume`: resume open commission sessions after the user explicitly
 * asks. Nothing resumes automatically on restart. An archived agent is
 * restored with the original Session (never a new one) and woken in place.
 *
 * A `completed` commission joins only when its id is named explicitly: restoring it
 * is the first half of `guild_append`'s path to an archived agent
 * (append refuses archived sessions, and a plain resume only looks for open
 * rounds — without this the two tools deadlock). The restore never reopens the
 * round, never changes status, and never registers a report job; the wake
 * message says what the session is waiting for.
 * @module dsh-session-guild/lib/tools/resume
 */

import { commissionView } from '../shared/commission-view.js'
import { records as sharedRecords } from '../shared/records.js'
import { render as toolRender } from './render.js'
import { common } from '../shared/common.js'

/** @typedef {import('../../types/domain.js').GuildContentBlock} GuildContentBlock */
/** @typedef {import('../../types/domain.js').GuildRuntime} GuildRuntime */
/** @typedef {import('../../types/domain.js').GuildToolDefinition} GuildToolDefinition */
/** @typedef {import('../../types/domain.js').ResumeArgs} ResumeArgs */
/** @typedef {import('../../types/domain.js').ResumeOutcome} ResumeOutcome */
/** @typedef {import('./render.js').ToolRuntime} ToolRuntime */

/** Model-facing copy; the schema below stays structural. */
const PARAMETER_DESCRIPTION = {
  tool: '在用户明确要求继续委托会话后恢复它们（例如 Harness 重启之后）。不会自动恢复任何委托。'
    + '对于每条未完成的委托，本工具会用 unarchive 恢复已归档的 commissionAgent（绝不会新建会话），发送恢复消息将其唤醒，'
    + '并在该 commissionAgent 回报前保持委托为 in_progress。传入 commissionIds 可以只恢复其中一部分；'
    + '显式指定的已完成委托也会以同样的方式恢复并唤醒——作为 guild_append 在已归档 commissionAgent 上开启下一轮之前的一步——'
    + '且不会改变其状态、轮次或回报任务。省略 commissionIds 时绝不会触及已完成的委托。',
  commissionIds: '可选的委托 id，来自 guild_list_commissions；省略则继续所有未完成的委托。',
}

/**
 * Render `guild_resume`.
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
function createResumeTool(runtime) {
  const { cache, implementations } = /** @type {ToolRuntime} */ (runtime)

  return {
    name: 'guild_resume',
    description: PARAMETER_DESCRIPTION.tool,
    parameters: {
      type: 'object',
      properties: {
        commissionIds: {
          type: 'array',
          items: { type: 'string' },
          description: PARAMETER_DESCRIPTION.commissionIds,
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          resumed: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                commission: commissionView.commissionSchema,
                restored: { type: 'boolean' },
                delivered: { type: 'boolean' },
              },
              required: ['commission', 'restored', 'delivered'],
              additionalProperties: false,
            },
          },
        },
        required: ['resumed'],
        additionalProperties: false,
      },
      render,
    },
    async execute(args, exec) {
      const session = exec.agent?.session
      if (session === undefined) throw new Error('guild_resume 需要调用方 Session')
      await cache.ensureClient(session)
      const input = /** @type {Partial<ResumeArgs>} */ (args ?? {})
      const explicit = Array.isArray(input.commissionIds)
        ? new Set(input.commissionIds.filter(value => typeof value === 'string'))
        : undefined
      const records = cache.byClient(String(session.id))
      const selected = records.filter(record =>
        (record.status === sharedRecords.RECORD_STATUS.InProgress || (explicit !== undefined && record.status === sharedRecords.RECORD_STATUS.Completed))
        && (explicit === undefined || explicit.has(String(record.id))))
      if (selected.length === 0) return { resumed: [] }

      const resumed = []
      for (const record of selected) {
        const agentId = typeof record.commissionSessionId === 'string' ? record.commissionSessionId : ''
        /** @type {ResumeOutcome | undefined} */
        let outcome
        try {
          const entry = /** @type {import('./render.js').ResolvedEntry<'resume'>} */ (
            implementations.require(record.implementation, 'resume')
          )
          outcome = await entry.resume({ record, exec })
        } catch (error) {
          outcome = {
            commissionId: String(record.id),
            sessionId: agentId,
            restored: false,
            delivered: false,
            note: `继续失败：${common.errorText(error)}`,
          }
        }
        const commissionId = String(outcome?.commissionId ?? record.id)
        const current = cache.get(commissionId) ?? (commissionId === String(record.id) ? record : { ...record, id: commissionId })
        resumed.push({
          commission: commissionView.commissionView({ ...current, note: undefined, notes: undefined }, {
            notes: outcome?.note === undefined ? undefined : [String(outcome.note)],
          }),
          restored: outcome?.restored === true,
          delivered: outcome?.delivered === true,
        })
      }
      return { resumed }
    },
  }
}

export const resume = Object.freeze({
  render,
  createResumeTool,
})
