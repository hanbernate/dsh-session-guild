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

import { requireImplementationOperation, implementationOfRecord } from '../contracts/record.js'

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
 * @param {object} runtime
 */
export function createResumeTool(runtime) {
  const { cache, peers, implementations } = runtime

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
                commissionId: { type: 'string' },
                commissionSessionId: { type: 'string' },
                restored: { type: 'boolean' },
                delivered: { type: 'boolean' },
                note: { type: 'string' },
              },
              required: ['commissionId', 'restored', 'delivered'],
              additionalProperties: false,
            },
          },
        },
        required: ['resumed'],
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.resumed.length === 0
          ? '没有需要继续的委托。'
          : value.resumed.map(item => {
            const action = item.restored ? '已从归档恢复' : '保持原会话'
            const target = item.commissionSessionId === undefined || item.commissionSessionId === '' ? '' : ` → ${item.commissionSessionId}`
            return `${item.commissionId}${target}（${action}${item.delivered ? '，已发送继续指令' : '，未发送继续指令'}${item.note === undefined ? '' : `，${item.note}`}）`
          }).join('\n'),
      }],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('guild_resume 需要由 Agent 支撑的会话')
      const explicit = Array.isArray(args?.commissionIds)
        ? new Set(args.commissionIds.filter(value => typeof value === 'string'))
        : undefined
      await cache.ensureClient(agent.session)
      const records = cache.byClient(String(agent.session.id))
      const selected = records.filter(record =>
        (record.status === 'in_progress' || (explicit !== undefined && record.status === 'completed'))
        && (explicit === undefined || explicit.has(String(record.id))))
      if (selected.length === 0) return { resumed: [] }

      const resumed = []
      for (const record of selected) {
        const agentId = typeof record.commissionSessionId === 'string' ? record.commissionSessionId : ''
        let outcome
        try {
          const kind = implementationOfRecord({ record })
          const entry = requireImplementationOperation(implementations, kind, 'resume')
          outcome = await entry.resume({ record, exec })
        } catch (error) {
          outcome = {
            commissionId: String(record.id),
            sessionId: agentId,
            restored: false,
            delivered: false,
            note: `继续失败：${String(error?.message ?? error)}`,
          }
        }
        const sessionId = String(outcome?.sessionId ?? agentId ?? '')
        resumed.push({
          commissionId: String(outcome?.commissionId ?? record.id),
          ...(sessionId === '' ? {} : { commissionSessionId: sessionId }),
          restored: outcome?.restored === true,
          delivered: outcome?.delivered === true,
          ...(outcome?.note === undefined ? {} : { note: outcome.note }),
        })
      }
      return { resumed }
    },
  }
}
