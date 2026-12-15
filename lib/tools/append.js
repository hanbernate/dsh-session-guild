/**
 * `guild_append`: deliver a follow-up instruction to an existing contractor.
 *
 * Two cases, and the difference is what the client can wait for:
 *
 * - `in_progress`: the current round is still open, so the message is only
 *   delivered (steering). No receiver is registered and the round does not
 *   change; the contractor's report settles the round that is already open.
 * - `completed`: the follow-up needs a new answer, so it opens round N+1. The
 *   new `guild-quest` job is registered **first** (owner: the client session),
 *   the record is reopened with the new round and job id, and only then is the
 *   message delivered. A host that cannot register the job therefore fails
 *   before the quest is reopened.
 *
 * `cancelled`/`failed` quests refuse an append: there is no receiver to settle
 * and no open round to continue, so the caller must publish a new quest. An
 * archived contractor also refuses, with the executable path spelled out:
 * `guild_resume` (naming the quest id — completed quests restore too), then
 * append again.
 * @module dsh-session-guild/lib/tools/append
 */

import { filesSummary } from '../shared/files.js'
import { createTargetContext } from '../targets/context.js'
import { requireTargetOperation, targetKindOfRecord } from '../targets/record.js'
import { questRecord, recordBlock } from '../shared/records.js'

/** Model-facing copy; the schema below stays structural. */
const PARAMETER_DESCRIPTION = {
  tool: 'Append a follow-up instruction to a session created by guild_publish_quest. Use it to ask for corrections, the next step, '
    + 'or a missing detail. The message is delivered as a user message in that session and starts a new turn there. '
    + 'Address the quest by `sessionId` for a local/direct quest, or by `questId` for a guild-server quest. '
    + 'When the quest is in_progress the message is only delivered (steering): the open round stays open and no new report job '
    + 'is registered. When the quest is completed the append opens the next round: a new guild-quest job is registered for this '
    + 'session and the contractor reports once more for that round. A cancelled or failed quest cannot be appended; publish a new '
    + 'quest instead.',
  sessionId: 'The contractor session id returned by guild_publish_quest (direct/local targets). Omit and pass questId for a guild-server quest.',
  questId: 'The quest id returned by guild_publish_quest. Use this instead of sessionId for a guild-server quest, where the wire has no contractor session id.',
  message: 'The follow-up instruction.',
  files: 'Absolute paths of files to deliver with the follow-up, normally the saved paths from the file handle text. '
    + 'Omit to forward the files attached to the newest user message automatically; pass [] to forward none.',
}

/**
 * @param {object} runtime
 */
export function createAppendTool(runtime) {
  const { cache, peers, targets } = runtime

  return {
    name: 'guild_append',
    description: PARAMETER_DESCRIPTION.tool,
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: PARAMETER_DESCRIPTION.sessionId },
        questId: { type: 'string', description: PARAMETER_DESCRIPTION.questId },
        message: { type: 'string', description: PARAMETER_DESCRIPTION.message },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: PARAMETER_DESCRIPTION.files,
        },
      },
      required: ['message'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          delivered: { type: 'boolean' },
          running: { type: 'boolean' },
          questId: { type: 'string' },
          targetKind: { type: 'string' },
          clientSessionId: { type: 'string' },
          sessionId: { type: 'string' },
          sandboxPermissionKnown: { type: 'boolean' },
          workspace: { type: 'string' },
          workspacePath: { type: 'string' },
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
          round: { type: 'integer' },
          delivery: { type: 'string' },
          jobId: { type: 'string' },
          peer: { type: 'string' },
          peerName: { type: 'string' },
          note: { type: 'string' },
          files: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                bytes: { type: 'integer' },
                digest: { type: 'string' },
                sha256: { type: 'string' },
              },
              required: ['name', 'bytes'],
              additionalProperties: false,
            },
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
        required: ['delivered', 'running', 'questId', 'clientSessionId', 'workspace', 'workspacePath', 'sandboxPermission', 'round', 'delivery'],
        additionalProperties: false,
      },
      /**
       * The durable side of the append is this `guild.quest` block: a cold
       * client cache folds it in message order and reopens the round.
       */
      render: (_args, value) => [
        {
          type: 'text',
          text: [
            value.round > 1
              ? `追加指令已送达（第 ${value.round} 轮，受托会话将开始新一轮）。`
              : `追加指令已送达（第 ${value.round} 轮仍在进行，受托会话收到的是 steering 指令，不会新开任务）。`,
            ...(value.files === undefined ? [] : [`随追加附带：${filesSummary(value.files)}。`]),
            ...(value.note === undefined ? [] : [`注意：${value.note}。`]),
          ].join('\n'),
        },
        recordBlock(questRecord({
          questId: value.questId,
          clientSessionId: value.clientSessionId,
          ...(value.sessionId === undefined ? {} : { contractorSessionId: value.sessionId }),
          workspace: value.workspace,
          workspacePath: value.workspacePath,
          sandboxPermission: value.sandboxPermission,
          ...(value.group === undefined ? {} : { group: value.group }),
          ...(value.access === undefined ? {} : { access: value.access }),
          delivery: value.delivery,
          round: value.round,
          ...(value.targetKind === undefined ? {} : { targetKind: value.targetKind }),
          ...(value.selection === undefined ? {} : { selection: value.selection }),
          ...(value.jobId === undefined ? {} : { jobId: value.jobId }),
          ...(value.files === undefined ? {} : { files: value.files }),
        })),
      ],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('guild_append requires an Agent-backed session')
      const target = String(args?.sessionId ?? '').trim()
      const questId = String(args?.questId ?? '').trim()
      if (target.length === 0 && questId.length === 0) {
        throw new Error('sessionId or questId is required')
      }
      const message = String(args?.message ?? '').trim()
      if (message.length === 0) throw new Error('message must not be empty')

      await cache.ensureClient(agent.session)
      const record = questId !== ''
        ? cache.get(questId)
        : cache.byContractor(target)
      if (record === undefined) {
        throw new Error(questId !== ''
          ? `quest ${questId} is not a quest this session published`
          : `session ${target} is not a session that received a quest`)
      }
      if (record.clientSessionId !== String(agent.session.id)) {
        throw new Error(`quest ${record.id} belongs to a quest from another client session`)
      }
      if (record.status === 'cancelled' || record.status === 'failed' || record.status === 'declined') {
        throw new Error(
          `quest ${record.id} is ${record.status}; it has no open round to continue — publish a new quest instead`,
        )
      }

      const kind = targetKindOfRecord({ record, role: 'client', peers })
      const entry = requireTargetOperation(targets, kind, 'append')
      const value = await entry.append({ record, args, exec }, createTargetContext({ runtime, entry }))
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`target "${entry.label}" append returned no result object`)
      }
      return { ...value, targetKind: entry.kind }
    },
  }
}
