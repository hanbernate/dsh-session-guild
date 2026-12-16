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
import { requireImplementationOperation, implementationOfRecord } from '../contracts/record.js'
import { reportRecord, recordBlock } from '../shared/records.js'

/** Model-facing copy; the schema below stays structural. */
const PARAMETER_DESCRIPTION = {
  tool: '按照所投递委托文本中的回报要求，把委托结果回报给 commissionClient 会话。只有收到委托的会话才能调用此工具。'
    + '如果该要求需要确认，请先在这里把摘要以及需要用户决定的事项呈现给用户，再用 question 工具询问是否发送，并等待明确的同意。'
    + '远端委托也在这里回报：工作完成时用 `completed`，本机无法承担或不愿承担时用 `declined`——'
    + '在 `summary` 中说明原因，并且不要开始工作。'
    + '`artifacts` 携带本机上的绝对路径以及存在性/大小信息；`files` 携带字节——本机 commissionClient 会收到只读附件，'
    + '直连的远端 commissionClient 会通过节点间传输路由收到文件，guild-server commissionClient 则凭描述符从 Guild Server 拉取（受双方限制约束）。'
    + '摘要会结算本轮及其后台任务；同一轮的第二次回报会被拒绝。'
    + '纯文本回报不会发送聊天消息，而带 `files` 的回报会发送一条携带附件的消息。'
    + '轮次、追加和恢复之间如何配合，请加载 `guild-workflow` skill。',
  summary: '简洁的结果：改动了什么、关键决策，以及 commissionClient 会话必须确认的事项。对于 declined 回报，这里写拒绝原因。',
  outcome: '`completed`（默认）或 `declined`。当本机无法承担或不愿承担该委托时使用 `declined`：'
    + '在 `summary` 中说明原因，并且不要开始工作。',
  files: '需要把字节传输给 commissionClient 的文件的绝对路径，作为产物路径之外的补充。'
    + '本机 commissionClient 会以附件形式收到；直连的远端 commissionClient 会通过节点间文件路由收到；guild-server commissionClient 则通过 Guild Server 上传/拉取。'
    + '如果只需要路径，可省略。',
  artifacts: '本委托生成的文件或目录，使用本机上的绝对路径。commissionClient 会收到路径以及存在性/大小信息；需要传输字节时请使用 `files`。',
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
            return `摘要已记录到本机委托账本（远端委托 ${value.commissionId}），commissionClient 会通过链路或对账读取。${value.note ?? ''}`
          }
          return `摘要已记录到委托账本（commissionAgent ${value.commissionId}），委托会话没有活跃的接收任务；`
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
      if (sessionId === undefined) throw new Error('guild_report 需要由 Agent 支撑的会话')
      const summary = String(args?.summary ?? '').trim()
      if (summary.length === 0) throw new Error('summary 不能为空')

      await cache.ensureCommissionSession(agent.session)
      const record = cache.byCommissionSession(String(sessionId))
      if (record === undefined) {
        throw new Error('本会话没有收到委托，因此没有可回报的内容')
      }
      if (record.status === 'completed' || record.status === 'declined') {
        throw new Error(
          '本委托的这一轮已经回报过；commissionClient 必须先调用 guild_append 开启下一轮，才能再次回报',
        )
      }

      const kind = implementationOfRecord({ record })
      const entry = requireImplementationOperation(implementations, kind, 'report')
      const value = await entry.report({ record, args, exec })
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`implementation "${entry.label}" 的 report 未返回结果对象`)
      }
      return value
    },
  }
}
