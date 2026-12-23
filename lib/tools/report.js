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
 * The default reporting discipline is to get the local user's explicit consent
 * before calling this tool; only explicit authorization in the delivered
 * commission text (for example `无需确认，直接回报`) skips that step. This tool only
 * records and forwards the result the agent decided to send.
 * @module dsh-session-guild/lib/tools/report
 */

import { fileSchema } from '../shared/files.js'
import { records } from '../shared/records.js'
import { reportHelper } from '../shared/report-helper.js'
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
    + '工作完成不等于可以自动发送终态回报：默认先在本会话把摘要、改动和待确认事项呈现给本会话的用户，'
    + '再用提问工具询问是否发送，并等待明确的同意；只有委托正文明确授权跳过确认（例如写「无需确认，直接回报」）时才可跳过。'
    + '`ask`/`accepted` 等轮内事件按接收流程使用，不代替终态确认。'
    + '`outcome` 有四种：`ask`（把需要 commissionClient 或用户拍板的问题写进 `summary`，只设置一个待回答问题，不改变委托状态；'
    + '对方用 `guild_append` 回答，不新开轮次）、`accepted`（确认接收这一轮，每轮最多一次；之后仍可 `ask`）、'
    + '`declined`（本机无法承担或不愿承担，在 `summary` 写原因并且不要开始工作；可附 `suggestedWorkspace` 与 '
    + '`workspaceDescriptionUpdatedAt`）和 `completed`（工作完成时回报结果）。'
    + '远端委托评估后必须先 `ask` 或 `accepted`/`declined`，不能直接 `completed`；'
    + '本地委托不需要先 `accepted`，但回报前仍遵守上面的默认确认规则。'
    + '`artifacts` 携带本机上的绝对路径以及存在性/大小信息；`files` 是本机绝对路径，插件会把它们导出成位置引用'
    + '（协议与协议实现自定义数据），commissionClient 收到位置后再拉取文件本体。'
    + '`completed`/`declined` 是终态：摘要会结算本轮及其后台任务；同一轮内 `reportSeq` 单调递增并用于幂等，'
    + '终态只能成功一次，同一轮重复回报会被拒绝。`ask`/`accepted` 及 `declined` 不支持 `artifacts`/`files`。'
    + '纯文本回报不会发送聊天消息，而带 `files` 的回报会发送一条携带附件的消息。'
    + '轮次、追加和恢复之间如何配合，请加载 `guild-workflow` skill。',
  summary: '简洁的结果：改动了什么、关键决策，以及 commissionClient 会话必须确认的事项。'
    + '对于 `ask`，这里写要问的问题；对于 `declined`，这里写拒绝原因。',
  outcome: '`ask`、`accepted`、`declined` 或 `completed`（默认）。'
    + '`ask` 只提出问题、不改变委托状态或接受状态；`accepted` 确认接受当前轮（每轮最多一次，可在 `ask` 之前或之后）；'
    + '`declined`/`completed` 结束当前轮。远端委托在评估后必须先 `ask` 或 `accepted`/`declined`，不能直接 `completed`。'
    + '`ask` 的回答由 commissionClient 用 `guild_append` 投递，不新开轮次。',
  files: '需要把文件本体交给 commissionClient 的文件绝对路径，作为产物路径之外的补充。'
    + '插件为每个文件生成一个位置引用（含协议）；接收方拿到位置后主动拉取字节。'
    + '不同协议由各自的实现处理，可能需要该协议自己的配置或凭据。如果只需要路径，可省略。'
    + '只有 `completed` 支持 `files`；`ask`/`accepted`/`declined` 不支持。',
  artifacts: '本委托生成的文件或目录，使用本机上的绝对路径。commissionClient 会收到路径以及存在性/大小信息；需要传输字节时请使用 `files`。'
    + '只有 `completed` 支持 `artifacts`；`ask`/`accepted`/`declined` 不支持。',
  suggestedWorkspace: '仅 `declined` 可选：建议改投的 workspace，使用与 guild_publish_commission 的 `workspace` 兼容的 ref 格式。',
  workspaceDescriptionUpdatedAt: '仅 `declined` 可选：当接收端确实更新了本机工作区描述时，填入新的 UTC ISO-8601 描述更新时间'
    + '（descriptionUpdatedAt），提示发起方重新调用 guild_list_workspaces。',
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
          enum: ['ask', 'accepted', 'declined', 'completed'],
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
        suggestedWorkspace: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.suggestedWorkspace,
        },
        workspaceDescriptionUpdatedAt: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.workspaceDescriptionUpdatedAt,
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
          reportSeq: { type: 'integer' },
          outcome: { type: 'string' },
          jobId: { type: 'string' },
          note: { type: 'string' },
          suggestedWorkspace: { type: 'string' },
          workspaceDescriptionUpdatedAt: { type: 'string' },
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
      const outcome = reportHelper.parseOutcome(value.outcome ?? execArgs.outcome)
      const reportSeq = Number.isSafeInteger(value.reportSeq) && value.reportSeq > 0
        ? value.reportSeq
        : (Number.isSafeInteger(record?.reportSeq) && record.reportSeq > 0 ? record.reportSeq : undefined)
      const askedAt = outcome === 'ask' && typeof record?.question?.askedAt === 'number'
        ? record.question.askedAt
        : undefined
      const suggestedWorkspace = outcome === 'declined'
        ? (typeof execArgs.suggestedWorkspace === 'string' && execArgs.suggestedWorkspace.trim() !== ''
          ? execArgs.suggestedWorkspace.trim()
          : typeof record?.suggestedWorkspace === 'string' ? record.suggestedWorkspace : undefined)
        : undefined
      const workspaceDescriptionUpdatedAt = outcome === 'declined'
        ? (typeof execArgs.workspaceDescriptionUpdatedAt === 'string' && execArgs.workspaceDescriptionUpdatedAt.trim() !== ''
          ? execArgs.workspaceDescriptionUpdatedAt.trim()
          : typeof record?.workspaceDescriptionUpdatedAt === 'string' ? record.workspaceDescriptionUpdatedAt : undefined)
        : undefined
      return [...result.content, records.recordBlock(records.recordOf({
        kind: records.RECORD_KIND.Report,
        commissionId: value.commissionId,
        round: value.round,
        outcome,
        ...(reportSeq === undefined ? {} : { reportSeq }),
        ...(askedAt === undefined ? {} : { askedAt }),
        summary: String(execArgs.summary ?? '').trim(),
        ...(outcome === 'completed' && value.artifacts !== undefined ? { artifacts: value.artifacts } : {}),
        ...(outcome === 'completed' && value.files !== undefined ? { files: value.files } : {}),
        ...(suggestedWorkspace === undefined ? {} : { suggestedWorkspace }),
        ...(workspaceDescriptionUpdatedAt === undefined ? {} : { workspaceDescriptionUpdatedAt }),
        ...(record?.implementation === undefined ? {} : { implementation: record.implementation }),
        ...(record?.extra === undefined ? {} : { extra: record.extra }),
      }))]
    },
    async execute(args, exec) {
      const input = /** @type {Partial<ReportArgs>} */ (args ?? {})
      reportHelper.parseOutcome(input.outcome)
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
