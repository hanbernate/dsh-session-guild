/**
 * `guild_resume`: resume open contractor sessions after the user explicitly
 * asks. Nothing resumes automatically on restart. An archived contractor is
 * restored with the original Session (never a new one) and woken in place.
 *
 * A `completed` quest joins only when its id is named explicitly: restoring it
 * is the first half of `guild_append`'s path to an archived contractor
 * (append refuses archived sessions, and a plain resume only looks for open
 * rounds — without this the two tools deadlock). The restore never reopens the
 * round, never changes status, and never registers a report job; the wake
 * message says what the session is waiting for.
 * @module dsh-session-guild/lib/tools/resume
 */

import { resumeLocalQuest } from '../local/tools/resume.js'
import { resumeRemoteQuest } from '../remote/tools/resume.js'
import { resumeServerQuest } from '../guild-server/tools/resume.js'

/** Model-facing copy; the schema below stays structural. */
const PARAMETER_DESCRIPTION = {
  tool: 'Resume contractor sessions after the user explicitly asks to continue them (for example after a Harness restart). '
    + 'Nothing resumes automatically. For every open quest this restores an archived contractor with unarchive (never creates a '
    + 'new session), wakes it with a resume message, and leaves the quest in_progress until that contractor reports. Pass questIds '
    + 'to resume only some of them; a completed quest named explicitly is restored and woken the same way — as the step before '
    + 'guild_append opens the next round on an archived contractor — without changing its status, round, or report job. Omitting '
    + 'questIds never touches completed quests.',
  questIds: 'Optional quest ids from guild_list_quests; omit to continue every open quest.',
}

/**
 * @param {object} runtime
 */
export function createResumeTool(runtime) {
  const { cache, peers } = runtime

  return {
    name: 'guild_resume',
    description: PARAMETER_DESCRIPTION.tool,
    parameters: {
      type: 'object',
      properties: {
        questIds: {
          type: 'array',
          items: { type: 'string' },
          description: PARAMETER_DESCRIPTION.questIds,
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
                questId: { type: 'string' },
                sessionId: { type: 'string' },
                restored: { type: 'boolean' },
                delivered: { type: 'boolean' },
                note: { type: 'string' },
              },
              required: ['questId', 'restored', 'delivered'],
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
            const target = item.sessionId === undefined || item.sessionId === '' ? '' : ` → ${item.sessionId}`
            return `${item.questId}${target}（${action}${item.delivered ? '，已发送继续指令' : '，未发送继续指令'}${item.note === undefined ? '' : `，${item.note}`}）`
          }).join('\n'),
      }],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('guild_resume requires an Agent-backed session')
      const explicit = Array.isArray(args?.questIds)
        ? new Set(args.questIds.filter(value => typeof value === 'string'))
        : undefined
      await cache.ensureClient(agent.session)
      const records = cache.byClient(String(agent.session.id))
      const targets = records.filter(record =>
        (record.status === 'in_progress' || (explicit !== undefined && record.status === 'completed'))
        && (explicit === undefined || explicit.has(String(record.id))))
      if (targets.length === 0) return { resumed: [] }

      const resumed = []
      for (const record of targets) {
        const contractorId = typeof record.contractorSessionId === 'string' ? record.contractorSessionId : ''
        let outcome
        try {
          const kind = peers.targetKindOfRecord(record)
          if (kind === 'local') outcome = await resumeLocalQuest({ runtime, record, exec })
          else if (kind === 'server') outcome = await resumeServerQuest({ runtime, record, exec })
          else outcome = await resumeRemoteQuest({ runtime, record, exec })
        } catch (error) {
          outcome = {
            questId: String(record.id),
            sessionId: contractorId,
            restored: false,
            delivered: false,
            note: `继续失败：${String(error?.message ?? error)}`,
          }
        }
        const sessionId = String(outcome?.sessionId ?? contractorId ?? '')
        resumed.push({
          questId: String(outcome?.questId ?? record.id),
          ...(sessionId === '' ? {} : { sessionId }),
          restored: outcome?.restored === true,
          delivered: outcome?.delivered === true,
          ...(outcome?.note === undefined ? {} : { note: outcome.note }),
        })
      }
      return { resumed }
    },
  }
}
