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

import { fileRefsSchema } from './file-schema.js'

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
    files: fileRefsSchema,
  },
  required: ['commissionId', 'round', 'outcome'],
  additionalProperties: false,
}

/**
 * @param {object} runtime
 */
export function createCollectTool(runtime) {
  const { cache, host, implementations } = runtime

  /**
   * Flag a completed commission whose report job never settled: the summary is
   * readable here, but the job still occupies one of the owner's background
   * slots until someone ends it. The registry is read as the owner (this
   * session — exactly the caller), which is the access the fence allows; any
   * refusal means there is no live job to flag. This is the client-visible
   * signal for a settlement handle an instance reload lost: without it a
   * zombie job is silent — the notice never fires because settlement never
   * happens.
   * @param {object} record - commission record from the client cache.
   * @param {string} ownerSessionId - the calling (owner) session id.
   * @returns {string | undefined} the cleanup note, when the job is still live.
   */
  function zombieNote(record, ownerSessionId) {
    if (record.status !== 'completed' || record.delivery !== 'job') return undefined
    const jobId = typeof record.jobId === 'string' && record.jobId !== '' ? record.jobId : undefined
    if (jobId === undefined) return undefined
    const jobs = host.jobs()
    if (jobs === undefined || typeof jobs.get !== 'function') return undefined
    let status
    try {
      status = jobs.get(jobId, ownerSessionId)?.status
    } catch {
      return undefined
    }
    if (status !== 'running' && status !== 'stopping') return undefined
    return `回报已记录，但任务 ${jobId} 仍处 ${status}（结算句柄可能因插件热重载丢失），名额仍被占用；`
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
          commissionId: { type: 'string' },
          commissionSessionId: { type: 'string' },
          workspace: { type: 'string' },
          title: { type: 'string' },
          status: { type: 'string' },
          round: { type: 'integer' },
          jobId: { type: 'string' },
          node: { type: 'string' },
          nodeName: { type: 'string' },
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
          report: reportSchema,
          note: { type: 'string' },
        },
        required: ['commissionId', 'workspace', 'title', 'status', 'round'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        const round = value.round > 1 ? `，第 ${value.round} 轮` : ''
        const mark = value.status === 'completed' ? '✔' : value.status === 'declined' ? '✕' : '◌'
        const node = value.nodeName === undefined ? '' : `[${value.nodeName}] `
        const head = `${mark} ${value.title} → ${node}${value.workspace}（${value.status}${round}）`
        const report = value.report
        const lines = [
          head,
          value.jobId === undefined ? '' : `job: ${value.jobId}`,
          ...(report?.files === undefined
            ? []
            : [`回传文件：${report.files.map(file => `${file.name} [${file.location.protocol}]${Number.isSafeInteger(file.bytes) ? `（${file.bytes} B）` : ''}`).join('，')}`]),
          report?.summary === undefined ? '' : report.summary,
          ...(report?.artifacts === undefined
            ? []
            : [
                value.nodeName === undefined
                  ? '交付产物（本机路径）：'
                  : `交付产物（远端节点「${value.nodeName}」上的路径，文件未跨机传输）：`,
                ...report.artifacts.map(artifact => `- ${artifact.artifactLine}`),
              ]),
          value.note === undefined ? '' : `注意：${value.note}`,
        ]
        return [{ type: 'text', text: lines.filter(line => line !== '').join('\n') }]
      },
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('guild_collect 需要由 Agent 支撑的会话')
      const commissionId = String(args?.commissionId ?? '').trim()
      if (commissionId === '') throw new Error('必须提供 commissionId')
      await cache.ensureClient(agent.session)
      const original = cache.get(commissionId)
      if (original === undefined || original.clientSessionId !== String(agent.session.id)) {
        throw new Error(`本会话没有委托 ${commissionId}`)
      }

      let note
      try {
        if (original.status !== 'completed' && original.status !== 'declined') {
          const resolved = implementations.resolve(original.implementation, 'refresh')
          note = resolved.entry === undefined
            ? resolved.error
            : await resolved.entry.refresh({ record: original, exec })
        }
      } catch (error) {
        note = `读取委托状态失败：${String(error?.message ?? error)}`
      }
      const record = cache.get(commissionId) ?? original
      const cleanup = note ?? zombieNote(record, String(agent.session.id))
      const finalNote = cleanup ?? (typeof record.note === 'string' && record.note !== '' ? record.note : undefined)
      const report = record.status === 'completed' || record.status === 'declined'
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
        commissionId: String(record.id),
        ...(record.commissionSessionId === undefined || record.commissionSessionId === ''
          ? {}
          : { commissionSessionId: String(record.commissionSessionId) }),
        workspace: String(record.workspace ?? ''),
        title: String(record.label ?? record.id),
        status: String(record.status ?? 'in_progress'),
        round: Number(record.round) || 1,
        ...(typeof record.jobId === 'string' && record.jobId !== '' ? { jobId: record.jobId } : {}),
        ...(typeof record.remote?.node === 'string' ? { node: record.remote.node } : {}),
        ...(typeof record.remote?.nodeName === 'string' ? { nodeName: record.remote.nodeName } : {}),
        ...(typeof record.group === 'string' && record.group !== '' ? { group: record.group } : {}),
        ...(record.access !== undefined ? { access: record.access } : {}),
        ...(report === undefined ? {} : { report }),
        ...(finalNote === undefined ? {} : { note: finalNote }),
      }
    },
  }
}
