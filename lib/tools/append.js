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
  tool: 'Append a follow-up instruction to a commission created by guild_publish_commission. Use it to ask for corrections, the next step, '
    + 'or a missing detail. Address the commission by `commissionId`; the message is delivered as a user message in its '
    + 'commissionSession and starts a new turn there. '
    + 'When the commission is in_progress the message is only delivered (steering): the open round stays open and no new report job '
    + 'is registered. When the commission is completed the append opens the next round: a new guild-commission job is registered for this '
    + 'session and the agent reports once more for that round. A cancelled or failed commission cannot be appended; publish a new '
    + 'commission instead. '
    + 'The tool result is compact structured JSON describing the delivered follow-up; report the outcome to the user yourself '
    + 'in the user\'s language instead of pasting that JSON.',
  commissionId: 'The commission id returned by guild_publish_commission.',
  message: 'The follow-up instruction.',
  files: 'Absolute paths of files to deliver with the follow-up, normally the saved paths from the file handle text. '
    + 'Omit to forward the files attached to the newest user message automatically; pass [] to forward none.',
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
      const value = await entry.append({ record, args, exec })
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`implementation "${entry.label}" append returned no result object`)
      }
      const pendingRecord = value.pendingRecord
      const result = value.result
      if (pendingRecord === null || typeof pendingRecord !== 'object' || Array.isArray(pendingRecord)) {
        throw new Error(`implementation "${entry.label}" append returned no pendingRecord object`)
      }
      if (result === null || typeof result !== 'object' || Array.isArray(result)) {
        throw new Error(`implementation "${entry.label}" append returned no client result object`)
      }
      if (typeof pendingRecord.commissionId !== 'string' || pendingRecord.commissionId === '') {
        throw new Error(`implementation "${entry.label}" append returned no pendingRecord commissionId`)
      }
      if (typeof result.commissionId !== 'string' || result.commissionId === '') {
        throw new Error(`implementation "${entry.label}" append returned no commissionId`)
      }
      if (result.commissionId !== pendingRecord.commissionId) {
        throw new Error(`implementation "${entry.label}" append returned a client result for a different commissionId`)
      }
      pendingRecords.set(result.commissionId, pendingRecord)
      return result
    },
  }
}
