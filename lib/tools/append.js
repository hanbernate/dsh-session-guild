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

import { filesSummary } from '../shared/files.js'
import { extraFields, publicFiles } from '../shared/client-view.js'
import { publishCommissionBlock } from '../shared/publish-render.js'
import { createImplementationContext } from '../contracts/context.js'
import { requireImplementationOperation, implementationOfRecord } from '../contracts/record.js'

/** Model-facing copy; the schema below stays structural. */
const PARAMETER_DESCRIPTION = {
  tool: 'Append a follow-up instruction to a commission created by guild_publish_commission. Use it to ask for corrections, the next step, '
    + 'or a missing detail. Address the commission by `commissionId`; the message is delivered as a user message in its '
    + 'commissionSession and starts a new turn there. '
    + 'When the commission is in_progress the message is only delivered (steering): the open round stays open and no new report job '
    + 'is registered. When the commission is completed the append opens the next round: a new guild-commission job is registered for this '
    + 'session and the agent reports once more for that round. A cancelled or failed commission cannot be appended; publish a new '
    + 'commission instead.',
  commissionId: 'The commission id returned by guild_publish_commission.',
  message: 'The follow-up instruction.',
  files: 'Absolute paths of files to deliver with the follow-up, normally the saved paths from the file handle text. '
    + 'Omit to forward the files attached to the newest user message automatically; pass [] to forward none.',
}

/**
 * Project the fields a questClient can act on. Target-specific metadata is
 * grouped under `extra`; everything else in the internal append result stays
 * in the durable `guild.commission` block, not in the tool's declared output.
 * @param {object} value - internal append result.
 * @returns {object} questClient-facing append result.
 */
function clientResult(value) {
  const result = {
    delivered: value.delivered === true,
    running: value.running === true,
    commissionId: value.commissionId,
    ...(typeof value.sessionId === 'string' && value.sessionId !== ''
      ? { commissionSessionId: value.sessionId }
      : {}),
    workspace: String(value.workspace ?? ''),
    round: Number(value.round) || 1,
    ...(value.delivery === 'job' || value.delivery === 'prompt' || value.delivery === 'remote'
      ? { delivery: value.delivery }
      : {}),
    ...(value.jobId === undefined ? {} : { jobId: value.jobId }),
    ...(typeof value.note === 'string' && value.note !== '' ? { note: value.note } : {}),
  }
  const extra = extraFields(value)
  if (extra !== undefined) result.extra = extra
  if (value.files !== undefined) {
    const files = publicFiles(value.files)
    if (files !== undefined) result.files = files
  }
  return result
}

/**
 * Model-facing receipt. The durable `guild.commission` record is appended later by
 * `projectContent`, so this text only says what the questClient needs to know.
 * @param {object} value - questClient-facing append result.
 * @returns {{ type: 'text', text: string }} content block.
 */
function receipt(value) {
  return {
    type: 'text',
    text: [
      value.round > 1
        ? `追加指令已送达委托 ${value.commissionId}（第 ${value.round} 轮，commissionSession 将开始新一轮）。`
        : `追加指令已送达委托 ${value.commissionId}（第 ${value.round} 轮仍在进行，questAgent 收到的是 steering 指令，不会新开任务）。`,
      ...(value.files === undefined ? [] : [`随追加附带：${filesSummary(value.files)}。`]),
      ...(value.note === undefined ? [] : [`注意：${value.note}。`]),
    ].join('\n'),
  }
}

/**
 * @param {object} runtime
 */
export function createAppendTool(runtime) {
  const { cache, peers, implementations } = runtime

  /**
   * Internal append results waiting for their durable `guild.commission` block.
   * `projectContent` runs immediately after the value is validated and the
   * receipt is rendered, then removes the entry.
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
      render: (_args, value) => [receipt(value)],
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
      const internal = pendingRecords.get(commissionId)
      if (internal === undefined) return undefined
      pendingRecords.delete(commissionId)
      return [...result.content, publishCommissionBlock(internal)]
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('guild_append requires an Agent-backed session')
      const commissionId = String(args?.commissionId ?? '').trim()
      if (commissionId.length === 0) throw new Error('commissionId is required')
      const message = String(args?.message ?? '').trim()
      if (message.length === 0) throw new Error('message must not be empty')

      await cache.ensureClient(agent.session)
      const record = cache.get(commissionId)
      if (record === undefined) {
        throw new Error(`commission ${commissionId} is not a commission this session published`)
      }
      if (record.clientSessionId !== String(agent.session.id)) {
        throw new Error(`commission ${record.id} belongs to a commission from another client session`)
      }
      if (record.status === 'cancelled' || record.status === 'failed' || record.status === 'declined') {
        throw new Error(
          `commission ${record.id} is ${record.status}; it has no open round to continue — publish a new commission instead`,
        )
      }

      const kind = implementationOfRecord({ record })
      const entry = requireImplementationOperation(implementations, kind, 'append')
      const value = await entry.append({ record, args, exec }, createImplementationContext({ runtime, entry }))
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`implementation "${entry.label}" append returned no result object`)
      }
      const internal = { ...value, implementation: entry.kind }
      const result = clientResult(internal)
      pendingRecords.set(result.commissionId, internal)
      return result
    },
  }
}
