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

import { createImplementationContext } from '../contracts/context.js'
import { requireImplementationOperation, implementationOfRecord } from '../contracts/record.js'

/** Model-facing copy; the schema below stays structural. */
const PARAMETER_DESCRIPTION = {
  tool: 'Resume commission sessions after the user explicitly asks to continue them (for example after a Harness restart). '
    + 'Nothing resumes automatically. For every open commission this restores an archived agent with unarchive (never creates a '
    + 'new session), wakes it with a resume message, and leaves the commission in_progress until that agent reports. Pass commissionIds '
    + 'to resume only some of them; a completed commission named explicitly is restored and woken the same way — as the step before '
    + 'guild_append opens the next round on an archived agent — without changing its status, round, or report job. Omitting '
    + 'commissionIds never touches completed commissions.',
  commissionIds: 'Optional commission ids from guild_list_commissions; omit to continue every open commission.',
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
      if (agent === undefined) throw new Error('guild_resume requires an Agent-backed session')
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
          outcome = await entry.resume({ record, exec }, createImplementationContext({ runtime, entry }))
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
