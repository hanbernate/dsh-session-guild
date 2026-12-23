/**
 * `guild_collect`: read one commission's report without waiting.
 *
 * A job-delivered report arrives through `job_output`, which is the client's
 * normal path. This tool exists for the states the job cannot cover: the job
 * is gone (restart, owner disposal), the report was recorded while the client
 * was not live, or the model simply wants the current state of one commission.
 * It never waits, never polls, and never opens a turn.
 *
 * A completed commission's report comes from three places, in order: the
 * in-memory cache patched by `guild_report`, a live agent Session rebuilt from
 * its derived messages, or a cold read of the agent's message-aligned history
 * (the `guild.report` block its own `guild_report` result carries).
 * @module dsh-session-guild/lib/tools/collect
 */

import { commissionView } from '../shared/commission-view.js'
import { fileSchema } from '../shared/files.js'
import { records } from '../shared/records.js'
import { render as toolRender } from './render.js'
import { common } from '../shared/common.js'

/** @typedef {import('../../types/domain.js').CollectArgs} CollectArgs */
/** @typedef {import('../../types/domain.js').CommissionRecord} CommissionRecord */
/** @typedef {import('../../types/domain.js').GuildRuntime} GuildRuntime */
/** @typedef {import('../../types/domain.js').GuildContentBlock} GuildContentBlock */
/** @typedef {import('../../types/domain.js').GuildToolDefinition} GuildToolDefinition */
/** @typedef {import('./render.js').ToolRuntime} ToolRuntime */

/**
 * Runtime as seen by `guild_collect`: the entry-tool runtime plus the host jobs
 * service it probes for a live report job.
 * @typedef {ToolRuntime & { jobs?: import('../../types/host.js').JobsService }} CollectRuntime
 */

/** Model-facing copy; the schema below stays structural. */
const PARAMETER_DESCRIPTION = {
  tool: '无需等待，读取本会话某个委托的回报：`completed` 返回 commissionAgent 的摘要和产物路径；`in_progress` 表示尚未收到回报——'
    + 'commissionAgent 可能正在执行，或在等待用户确认，这属于正常情况，不是失败。它从不阻塞、轮询或开启会话轮次：'
    + '可在收到后台任务通知后、会话重新加载后，或用户询问某条委托返回了什么时使用。'
    + '返回一条委托信息，汇报内容放在 `report` 字段里；`report` 不存在表示当前轮还没有回报。'
    + '远端节点的委托会按需与该节点对账一次：节点离线时会返回一条说明，而委托保持 in_progress——不会被自动判定为失败。',
  commissionId: '要读取的委托 id（guild_publish_commission 返回的 commissionId）。必填。',
}

const artifactSchema = {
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
}

const reportSchema = {
  type: 'object',
  properties: {
    commissionId: { type: 'string' },
    round: { type: 'integer' },
    outcome: { type: 'string' },
    summary: { type: 'string' },
    artifacts: { type: 'array', items: artifactSchema },
    files: fileSchema.fileRefsSchema,
  },
  required: ['commissionId', 'round', 'outcome'],
  additionalProperties: false,
}

/**
 * Render `guild_collect`.
 * @param {unknown} _args - tool arguments.
 * @param {unknown} value - tool result.
 * @returns {GuildContentBlock[]} the result JSON block.
 */
function render(_args, value) {
  return toolRender.resultBlocks(value)
}

/**
 * @param {GuildRuntime} runtime
 * @returns {GuildToolDefinition}
 */
function createCollectTool(runtime) {
  const { cache, jobs, implementations } = /** @type {CollectRuntime} */ (runtime)

  /**
   * Flag a completed commission whose report job never settled: the summary is
   * readable here, but the job still occupies one of the owner's background
   * slots until someone ends it. The registry is read as the owner (this
   * session — exactly the caller), which is the access the fence allows; any
   * refusal means there is no live job to flag. This is the client-visible
   * signal for a settlement handle an instance reload lost: without it a
   * zombie job is silent — the notice never fires because settlement never
   * happens.
   * @param {CommissionRecord} record - commission record from the client cache.
   * @param {string} ownerSessionId - the calling (owner) session id.
   * @returns {string | undefined} the cleanup note, when the job is still live.
   */
  function zombieNote(record, ownerSessionId) {
    if (record.status !== records.RECORD_STATUS.Completed || record.delivery !== 'job') return undefined
    const jobId = typeof record.jobId === 'string' && record.jobId !== '' ? record.jobId : undefined
    if (jobId === undefined) return undefined
    if (jobs === undefined || typeof jobs.get !== 'function') return undefined
    let status
    try {
      status = jobs.get(jobId, ownerSessionId)?.status
    } catch {
      return undefined
    }
    if (status !== 'running' && status !== 'stopping') return undefined
    return `回报已记录，但任务 ${jobId} 仍处 ${status}（未找到结算句柄，可能来自旧版本或不同应用根），名额仍被占用；`
      + '可用 job_kill 结束它释放名额（不会改动本条已完成的委托记录）'
  }

  return {
    name: 'guild_collect',
    description: PARAMETER_DESCRIPTION.tool,
    parameters: {
      type: 'object',
      properties: {
        commissionId: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.commissionId,
        },
      },
      required: ['commissionId'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          commission: commissionView.commissionSchema,
          report: reportSchema,
        },
        required: ['commission'],
        additionalProperties: false,
      },
      render,
    },
    async execute(args, exec) {
      const session = exec.agent?.session
      if (session === undefined) throw new Error('guild_collect 需要调用方 Session')
      await cache.ensureClient(session)
      const input = /** @type {Partial<CollectArgs>} */ (args ?? {})
      const commissionId = String(input.commissionId ?? '').trim()
      if (commissionId === '') throw new Error('必须提供 commissionId')
      const original = cache.get(commissionId)
      if (original === undefined || original.clientSessionId !== String(session.id)) {
        throw new Error(`本会话没有委托 ${commissionId}`)
      }

      let note
      try {
        if (original.status !== records.RECORD_STATUS.Completed && original.status !== records.RECORD_STATUS.Declined) {
          const resolved = implementations.resolve(original.implementation, 'refresh')
          note = resolved.entry === undefined
            ? resolved.error
            : await (/** @type {import('./render.js').ResolvedEntry<'refresh'>} */ (resolved.entry))
              .refresh({ record: original, exec })
        }
      } catch (error) {
        note = `读取委托状态失败：${common.errorText(error)}`
      }
      const record = cache.get(commissionId) ?? original
      /** @type {{ archived?: boolean, running?: boolean, notes?: string[] | string } | undefined} */
      let observed
      try {
        const resolved = implementations.resolve(record.implementation, 'observe')
        if (resolved.entry !== undefined) {
          observed = await (/** @type {import('./render.js').ResolvedEntry<'observe'>} */ (resolved.entry))
            .observe({ record, exec })
        }
      } catch {
        observed = undefined
      }
      const cleanup = note ?? zombieNote(record, String(session.id))
      const observedNotes = Array.isArray(observed?.notes)
        ? observed.notes
        : typeof observed?.notes === 'string'
          ? [observed.notes]
          : []
      /** @type {string[]} */
      const finalNotes = [...new Set([
        cleanup,
        typeof record.note === 'string' && record.note !== '' ? record.note : undefined,
        ...observedNotes,
      ].filter(value => typeof value === 'string' && value !== ''))]
      const report = record.status === records.RECORD_STATUS.Completed || record.status === records.RECORD_STATUS.Declined
        ? {
            commissionId: String(record.id),
            round: Number(record.round) || 1,
            outcome: record.outcome === 'declined' ? 'declined' : 'completed',
            ...(typeof record.summary === 'string' && record.summary !== '' ? { summary: record.summary } : {}),
            ...(Array.isArray(record.artifacts) && record.artifacts.length > 0 ? { artifacts: record.artifacts } : {}),
            ...(Array.isArray(record.files) && record.files.length > 0 ? { files: record.files } : {}),
          }
        : undefined

      return {
        commission: commissionView.commissionView({ ...record, note: undefined, notes: undefined }, {
          notes: finalNotes.length === 0 ? undefined : finalNotes,
        }),
        ...(report === undefined ? {} : { report }),
      }
    },
  }
}

export const collect = Object.freeze({
  render,
  createCollectTool,
})
