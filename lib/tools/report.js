/**
 * `guild_report`: the agent returns a summary to the client session and
 * completes the commission. A job-delivered report settles the client's background
 * job, whose `result` the client reads with `job_output`; only a commission
 * published in the legacy prompt mode admits a user message.
 *
 * The same tool exists on every node. A agent working on a remote commission
 * (`remote.role === "agent"`) records the report in its own Session and
 * publishes it on the in-process event bus; the initiating node reads it from
 * its peer link or a later reconciliation. It never tries to deliver to a local
 * client session that does not exist.
 *
 * A report may also be `declined`: that is how a receiver says "this machine
 * cannot or will not take this commission" without a receiver-only tool. A declined
 * report closes the round with a reason instead of a summary.
 *
 * Reporting discipline belongs to the delivered commission text; this tool only
 * records and forwards the result the agent decided to send.
 * @module dsh-session-guild/lib/tools/report
 */

import { artifactsText } from '../shared/report-common.js'
import { createImplementationContext } from '../contracts/context.js'
import { requireImplementationOperation, implementationOfRecord } from '../contracts/record.js'
import { reportRecord, recordBlock } from '../shared/records.js'

/** Model-facing copy; the schema below stays structural. */
const PARAMETER_DESCRIPTION = {
  tool: 'Report a commission result back to the client session, following the reporting instruction in the delivered commission text. '
    + 'Only a session that received a commission may call this. '
    + 'When that instruction asks for confirmation, put the summary and anything the user must decide in front of the '
    + 'user here, ask with the question tool whether to send it, and wait for a clear yes. '
    + 'A remote commission also reports here: `completed` when the work is done, `declined` when this machine cannot or will '
    + 'not take it — explain why in `summary` and do not start the work. '
    + '`artifacts` carries absolute paths on this machine plus existence/size facts; `files` carries bytes — a local '
    + 'client gets read-only attachments, a direct remote client gets them over the peer transfer route, and a '
    + 'guild-server client pulls them from the Guild Server by descriptor (subject to both sides\' limits). '
    + 'The summary settles this round and its background job; a second report for the same round is refused. A text-only '
    + 'report posts no chat message, while a report with `files` posts one message carrying the attachments. '
    + 'Load the `guild-workflow` skill for how rounds, appends, and resume fit together.',
  summary: 'Concise result: what changed, key decisions, and anything the client session must confirm. For a declined report this is the reason.',
  outcome: '`completed` (default) or `declined`. Use `declined` when this machine cannot or will not take the commission: '
    + 'explain why in `summary` and do not start the work.',
  files: 'Absolute paths of files whose bytes should be transferred to the client, in addition to the artifact paths. '
    + 'A local client receives them as attachments; a direct remote client receives them through the peer file '
    + 'route; a guild-server client uploads/pulls them through the Guild Server. Omit when only paths are enough.',
  artifacts: 'Files or directories the commission produced, with absolute paths on this machine. The client receives the paths '
    + 'and existence/size facts; use `files` to transfer bytes.',
}

/**
 * @param {object} runtime
 */
export function createReportTool(runtime) {
  const { cache, peers, implementations } = runtime

  return {
    name: 'guild_report',
    description: PARAMETER_DESCRIPTION.tool,
    parameters: {
      type: 'object',
      properties: {
        summary: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.summary,
        },
        outcome: {
          type: 'string',
          enum: ['completed', 'declined'],
          description: PARAMETER_DESCRIPTION.outcome,
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: PARAMETER_DESCRIPTION.files,
        },
        artifacts: {
          type: 'array',
          description: PARAMETER_DESCRIPTION.artifacts,
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              description: { type: 'string' },
            },
            required: ['path'],
            additionalProperties: false,
          },
        },
      },
      required: ['summary'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          delivered: { type: 'boolean' },
          delivery: { type: 'string' },
          settled: { type: 'boolean' },
          to: { type: 'string' },
          commissionId: { type: 'string' },
          round: { type: 'integer' },
          outcome: { type: 'string' },
          jobId: { type: 'string' },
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
          artifacts: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                description: { type: 'string' },
                exists: { type: 'boolean' },
                bytes: { type: 'integer' },
                isDirectory: { type: 'boolean' },
              },
              required: ['path'],
              additionalProperties: false,
            },
          },
        },
        required: ['delivered', 'delivery', 'settled', 'to', 'commissionId', 'round', 'outcome'],
        additionalProperties: false,
      },
      render: (args, value) => {
        const round = value.round > 1 ? `第 ${value.round} 轮` : '本轮'
        const artifacts = artifactsText(value.artifacts ?? [], value.delivery === 'remote')
        const head = (() => {
          if (value.outcome === 'declined') {
            return `已把拒绝结果（${round}）交给 ${value.to}：${String(args?.summary ?? '').trim()}`
          }
          if (value.settled) {
            return `摘要已交给委托会话 ${value.to} 的后台任务 ${String(value.jobId)}，${round}委托已标记为 completed。`
          }
          if (value.delivery === 'prompt') {
            return `摘要已作为消息投递给委托会话 ${value.to}，${round}委托已标记为 completed。`
          }
          if (value.delivery === 'remote') {
            return `摘要已记录到本机委托账本（远端委托 ${value.commissionId}），questClient会通过链路或对账读取。${value.note ?? ''}`
          }
          return `摘要已记录到委托账本（questAgent ${value.commissionId}），委托会话没有活跃的接收任务；`
            + `${value.note ?? ''}它下次用 guild_collect 即可读到。`
        })()
        return [
          { type: 'text', text: [head, ...artifacts].join('\n') },
          recordBlock(reportRecord({
            commissionId: value.commissionId,
            round: value.round,
            outcome: value.outcome,
            summary: String(args?.summary ?? '').trim(),
            ...(value.artifacts === undefined ? {} : { artifacts: value.artifacts }),
          })),
        ]
      },
    },
    async execute(args, exec) {
      const agent = exec.agent
      const sessionId = agent?.session?.id
      if (sessionId === undefined) throw new Error('guild_report requires an Agent-backed session')
      const summary = String(args?.summary ?? '').trim()
      if (summary.length === 0) throw new Error('summary must not be empty')

      await cache.ensureCommissionSession(agent.session)
      const record = cache.byCommissionSession(String(sessionId))
      if (record === undefined) {
        throw new Error('this session did not receive a commission, so there is nothing to report back')
      }
      if (record.status === 'completed' || record.status === 'declined') {
        throw new Error(
          'this commission round was already reported; the client must call guild_append to open the next round before another report',
        )
      }

      const kind = implementationOfRecord({ record })
      const entry = requireImplementationOperation(implementations, kind, 'report')
      const value = await entry.report({ record, args, exec }, createImplementationContext({ runtime, entry }))
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`implementation "${entry.label}" report returned no result object`)
      }
      return value
    },
  }
}
