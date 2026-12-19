/**
 * `guild_report`: the agent returns a summary to the client session and
 * completes the commission. A job-delivered report settles the client's background
 * job, whose `result` the client reads with `job_output`; only a commission
 * published in the legacy prompt mode admits a user message.
 *
 * The same tool exists on every node. An agent working on a remote commission
 * (`remote.role === "agent"`) records the report in its own Session; the
 * initiating node reads it through status polling (p2p) or the Guild Server
 * event stream (server mode), or a later reconciliation. It never tries to
 * deliver to a local client session that does not exist.
 *
 * A report may also be `declined`: that is how a receiver says "this machine
 * cannot or will not take this commission" without a receiver-only tool. A declined
 * report closes the round with a reason instead of a summary.
 *
 * Reporting discipline belongs to the delivered commission text; this tool only
 * records and forwards the result the agent decided to send.
 * @module dsh-session-guild/lib/tools/report
 */

import { fileSchema } from '../shared/files.js'
import { records } from '../shared/records.js'
import { render as toolRender } from './render.js'

/** @typedef {import('../../types/domain.js').GuildContentBlock} GuildContentBlock */
/** @typedef {import('../../types/domain.js').GuildRuntime} GuildRuntime */
/** @typedef {import('../../types/domain.js').GuildToolDefinition} GuildToolDefinition */
/** @typedef {import('../../types/domain.js').ReportArgs} ReportArgs */
/** @typedef {import('../../types/domain.js').ReportReceipt} ReportReceipt */
/** @typedef {import('./render.js').ToolRuntime} ToolRuntime */

/** Model-facing copy; the schema below stays structural. */
const PARAMETER_DESCRIPTION = {
  tool: '按照所投递委托文本中的回报要求，把委托结果回报给 commissionClient 会话。只有收到委托的会话才能调用此工具。'
    + '如果该要求需要确认，请先在这里把摘要以及需要用户决定的事项呈现给用户，再用 question 工具询问是否发送，并等待明确的同意。'
    + '远端委托也在这里回报：工作完成时用 `completed`，本机无法承担或不愿承担时用 `declined`——'
    + '在 `summary` 中说明原因，并且不要开始工作。'
    + '`artifacts` 携带本机上的绝对路径以及存在性/大小信息；`files` 是本机绝对路径，插件会把它们导出成位置引用'
    + '（协议与协议实现自定义数据），commissionClient 收到位置后再拉取文件本体。'
    + '摘要会结算本轮及其后台任务；同一轮的第二次回报会被拒绝。'
    + '纯文本回报不会发送聊天消息，而带 `files` 的回报会发送一条携带附件的消息。'
    + '轮次、追加和恢复之间如何配合，请加载 `guild-workflow` skill。',
  summary: '简洁的结果：改动了什么、关键决策，以及 commissionClient 会话必须确认的事项。对于 declined 回报，这里写拒绝原因。',
  outcome: '`completed`（默认）或 `declined`。当本机无法承担或不愿承担该委托时使用 `declined`：'
    + '在 `summary` 中说明原因，并且不要开始工作。',
  files: '需要把文件本体交给 commissionClient 的文件绝对路径，作为产物路径之外的补充。'
    + '插件为每个文件生成一个位置引用（含协议）；接收方拿到位置后主动拉取字节。'
    + '不同协议由各自的实现处理，可能需要该协议自己的配置或凭据。如果只需要路径，可省略。',
  artifacts: '本委托生成的文件或目录，使用本机上的绝对路径。commissionClient 会收到路径以及存在性/大小信息；需要传输字节时请使用 `files`。',
}

/**
 * Render `guild_report`. The durable `guild.report` record block is appended by
 * the tool's `projectContent`, not here.
 * @param {unknown} _args - tool arguments.
 * @param {unknown} value - tool result.
 * @returns {GuildContentBlock[]} optional remote-artifact prompt followed by result JSON.
 */
function render(_args, value) {
  const receipt = /** @type {ReportReceipt} */ (value)
  return toolRender.resultBlocks(value, toolRender.remoteArtifactsHint(receipt.artifacts, receipt.delivery === 'remote'))
}

/**
 * @param {GuildRuntime} runtime
 * @returns {GuildToolDefinition}
 */
function createReportTool(runtime) {
  const { cache, implementations } = /** @type {ToolRuntime} */ (runtime)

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
          files: fileSchema.fileRefsSchema,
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
                artifactLine: { type: 'string' },
              },
              required: ['path'],
              additionalProperties: false,
            },
          },
        },
        required: ['delivered', 'delivery', 'settled', 'to', 'commissionId', 'round', 'outcome'],
        additionalProperties: false,
      },
      render,
    },
    projectContent(exec, result) {
      if (result.isError) return undefined
      const value = /** @type {ReportReceipt} */ (result.value)
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
      const record = cache?.get?.(String(value.commissionId))
      const execArgs = /** @type {Partial<ReportArgs>} */ (exec.arguments ?? {})
      return [...result.content, records.recordBlock(records.recordOf({
        kind: records.RECORD_KIND.Report,
        commissionId: value.commissionId,
        round: value.round,
        outcome: value.outcome,
        summary: String(execArgs.summary ?? '').trim(),
        ...(value.artifacts === undefined ? {} : { artifacts: value.artifacts }),
        ...(value.files === undefined ? {} : { files: value.files }),
        ...(record?.implementation === undefined ? {} : { implementation: record.implementation }),
        ...(record?.extra === undefined ? {} : { extra: record.extra }),
      }))]
    },
    async execute(args, exec) {
      const input = /** @type {Partial<ReportArgs>} */ (args ?? {})
      const requestedOutcome = input.outcome
      if (requestedOutcome !== undefined && requestedOutcome !== 'completed' && requestedOutcome !== 'declined') {
        throw new Error(
          `guild_report 的 outcome 只能是 "completed" 或 "declined"（收到 ${
            typeof requestedOutcome === 'string' ? JSON.stringify(requestedOutcome) : String(requestedOutcome)
          }）`,
        )
      }
      const session = exec.agent?.session
      if (session === undefined) throw new Error('guild_report 需要调用方 Session')
      await cache.ensureAgent(session)
      const record = cache.byAgent(String(session.id))
      const summary = String(input.summary ?? '').trim()
      if (summary.length === 0) throw new Error('summary 不能为空')

      if (record === undefined) {
        throw new Error('本会话没有收到委托，因此没有可回报的内容')
      }
      if (record.status === records.RECORD_STATUS.Completed || record.status === records.RECORD_STATUS.Declined) {
        throw new Error(
          '本委托的这一轮已经回报过；commissionClient 必须先调用 guild_append 开启下一轮，才能再次回报',
        )
      }

      const entry = /** @type {import('./render.js').ResolvedEntry<'report'>} */ (
        implementations.require(record.implementation, 'report')
      )
      const value = await entry.report({ record, args: /** @type {ReportArgs} */ (args), exec })
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`implementation "${entry.label}" 的 report 未返回结果对象`)
      }
      return value
    },
  }
}

export const report = Object.freeze({
  render,
  createReportTool,
})
