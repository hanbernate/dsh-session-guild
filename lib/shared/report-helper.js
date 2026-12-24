/**
 * Shared report helpers: the parts of `guild_report` that do not depend on the
 * target dialect, plus the implementation-owned report result extension
 * (`extra.report = { round, result }`).
 * @module dsh-session-guild/lib/shared/report-helper
 */

import { isAbsolute, resolve } from 'node:path'
import { recordExtra } from './records.js'
import { paths } from './paths.js'
import { protocol } from './protocol.js'
import { common } from './common.js'

/** @typedef {import('../../types/domain.js').GuildArtifact} GuildArtifact */
/** @typedef {import('../../types/domain.js').CommissionRecord} CommissionRecord */
/** @typedef {import('../../types/domain.js').RemoteReportExtension} RemoteReportExtension */
/** @typedef {import('../../types/host.js').AgentLike} AgentLike */
/** @typedef {import('../../types/host.js').WorkingDirectoryService} WorkingDirectoryService */
/** @typedef {import('../../types/host.js').JobsService} JobsService */

/**
 * Resolve the security-relevant identity of an artifact request: the absolute
 * path on the producing machine that will become its file reference.
 * @param {Array<{ path: string, description?: string }>} requested - normalized artifact requests.
 * @param {AgentLike} agent - reporting agent.
 * @param {WorkingDirectoryService | undefined} workingDirectory - the workingDirectory service.
 * @returns {Array<{ path: string, description?: string }>} requests with absolute paths.
 */
function resolveArtifactRequests(requested, agent, workingDirectory) {
  if (requested.length === 0) return []
  const base = paths.directoryOf(workingDirectory, agent)
  const seen = new Set()
  /** @type {Array<{ path: string, description?: string }>} */
  const result = []
  for (const artifact of requested) {
    const target = isAbsolute(artifact.path) || base === undefined
      ? artifact.path
      : resolve(base, artifact.path)
    if (seen.has(target)) continue
    seen.add(target)
    result.push({ ...artifact, path: target })
  }
  return result
}

/**
 * Turn artifact requests into pointers at the report's exported file set.
 * An artifact is only recorded when its file reference exists.
 * @param {Array<{ path: string, description?: string }>} requested - absolute artifact requests.
 * @param {import('../../types/domain.js').FileSource[]} sources - exported sources, in `files` order.
 * @returns {GuildArtifact[]} artifacts pointing into `files`.
 */
function linkArtifacts(requested, sources) {
  if (requested.length === 0) return []
  const indexOfPath = new Map()
  for (const [index, source] of sources.entries()) {
    if (source.kind === 'path') indexOfPath.set(source.path, index)
  }
  /** @type {GuildArtifact[]} */
  const result = []
  const seen = new Set()
  for (const artifact of requested) {
    const file = indexOfPath.get(artifact.path)
    if (file === undefined || seen.has(file)) continue
    seen.add(file)
    /** @type {GuildArtifact} */
    const linked = { file }
    if (artifact.description !== undefined) linked.description = artifact.description
    result.push(linked)
  }
  return result
}

/**
 * Explain why `deliver` found no receiver, using the durable job id.
 * @param {JobsService | undefined} jobs - the jobs service.
 * @param {CommissionRecord} record - commission record (`jobId`, `clientSessionId`).
 * @returns {string | undefined} the tool-result note, when a job id exists.
 */
function settlementNote(jobs, record) {
  const jobId = typeof record.jobId === 'string' && record.jobId !== '' ? record.jobId : undefined
  if (jobId === undefined) return undefined
  if (jobs === undefined || typeof jobs.get !== 'function') {
    return `后台任务 ${jobId} 已不可查询（宿主 jobs 服务不在），摘要不会作为任务结果交出；`
  }
  let status
  try {
    status = jobs.get(jobId, record.clientSessionId)?.status
  } catch {
    status = undefined
  }
  if (status === 'running') {
    return `后台任务 ${jobId} 仍在运行，但未找到结算句柄（可能来自旧版本或不同应用根）；`
      + '该任务名额仍被占用，commissionClient 可 job_kill 释放；'
  }
  return `后台任务 ${jobId} 已${status === undefined
    ? '不存在（宿主重启、会话释放或已被终止）'
    : `处于终态 ${status}`}，摘要不会作为任务结果交出；`
}

/**
 * Text paragraph for one artifact list.
 * @param {GuildArtifact[]} artifacts - normalized artifact pointers.
 * @param {import('../../types/domain.js').FileRef[] | undefined} files - the report's file references.
 * @returns {string[]}
 */
function artifactsText(artifacts, files) {
  if (artifacts.length === 0) return []
  return [
    '交付产物：',
    ...artifacts.map(artifact => `- ${protocol.artifactLine(artifact, files?.[artifact.file])}`),
  ]
}

/**
 * The report result extension (`extra.report`), normalized.
 *
 * The report text and its round live in implementation-owned data so the
 * shared layers never invent wording for a peer report. Only the two fields
 * below are interpreted; anything else in `extra` stays opaque.
 * @param {{ extra?: unknown } | undefined} value - record or wire status carrying `extra`.
 * @returns {RemoteReportExtension | undefined}
 */
function reportOf(value) {
  const report = recordExtra.extraOf(value).report
  if (!common.isObject(report)) return undefined
  const result = report.result
  if (typeof result !== 'string' || result.trim() === '') return undefined
  const rawRound = report.round
  const round = typeof rawRound === 'number' && Number.isSafeInteger(rawRound) && rawRound > 0
    ? rawRound
    : undefined
  return round === undefined ? { result } : { round, result }
}

/**
 * Read the report result for one round, ignoring a stale round's text.
 * @param {{ extra?: unknown } | undefined} value - record or wire status carrying `extra`.
 * @param {number} [round] - expected round; omitted accepts any round.
 * @returns {string | undefined}
 */
function reportResultFor(value, round) {
  const report = reportOf(value)
  if (report === undefined) return undefined
  if (round !== undefined && report.round !== undefined && report.round !== round) return undefined
  return report.result
}

/**
 * Merge one report extension into a record's `extra`.
 * @param {{ extra?: unknown } | undefined} record - record carrying the current `extra`.
 * @param {RemoteReportExtension} report - normalized extension.
 * @returns {Record<string, unknown>}
 */
function withReport(record, report) {
  return recordExtra.merge(record, { report })
}

/**
 * Parse one `guild_report` outcome. Omitted defaults to `completed`; every
 * other value must be `ask`, `accepted`, `declined` or `completed`.
 * @param {unknown} value - raw outcome argument.
 * @returns {'ask' | 'accepted' | 'declined' | 'completed'}
 */
function parseOutcome(value) {
  if (value === undefined) return 'completed'
  const outcome = protocol.normalizeReportOutcome(value)
  if (outcome !== undefined) return outcome
  throw new Error(
    `guild_report 的 outcome 只能是 "ask"、"accepted"、"declined" 或 "completed"（收到 ${
      typeof value === 'string' ? JSON.stringify(value) : String(value)
    }）`,
  )
}

/**
 * Whether an outcome closes the round.
 * @param {string} outcome - normalized report outcome.
 * @returns {boolean}
 */
function isTerminalOutcome(outcome) {
  return outcome === 'completed' || outcome === 'declined'
}

/**
 * Allocate the next per-round report sequence number for one record.
 * @param {{ reportSeq?: unknown } | undefined} record - commission record.
 * @returns {number} monotonic 1-based sequence.
 */
function nextReportSeq(record) {
  const current = Number(record?.reportSeq)
  return (Number.isSafeInteger(current) && current > 0 ? current : 0) + 1
}

/**
 * Build the pending question object set by `outcome: "ask"`.
 * @param {string} text - question text (the report summary).
 * @param {number} [askedAt] - epoch milliseconds.
 * @returns {{ text: string, askedAt: number }}
 */
function questionFor(text, askedAt = Date.now()) {
  return { text, askedAt }
}

/**
 * Normalize the optional `declined`-only feedback fields from `guild_report`.
 * `suggestedWorkspace` uses the same workspace-ref vocabulary as publish;
 * `workspaceDescriptionUpdatedAt` is a UTC ISO-8601 timestamp.
 * @param {unknown} args - raw report args.
 * @returns {{ suggestedWorkspace?: string, workspaceDescriptionUpdatedAt?: string }}
 */
function declinedExtras(args) {
  const input = args !== null && typeof args === 'object' ? /** @type {Record<string, unknown>} */ (args) : {}
  /** @type {{ suggestedWorkspace?: string, workspaceDescriptionUpdatedAt?: string }} */
  const result = {}
  if (input.suggestedWorkspace !== undefined && input.suggestedWorkspace !== null) {
    if (typeof input.suggestedWorkspace !== 'string') {
      throw new Error('suggestedWorkspace 必须是字符串（与 guild_publish_commission 的 workspace 兼容的 workspace ref）')
    }
    const suggested = input.suggestedWorkspace.trim()
    if (suggested !== '') result.suggestedWorkspace = suggested
  }
  if (input.workspaceDescriptionUpdatedAt !== undefined && input.workspaceDescriptionUpdatedAt !== null) {
    if (typeof input.workspaceDescriptionUpdatedAt !== 'string') {
      throw new Error('workspaceDescriptionUpdatedAt 必须是 UTC ISO-8601 时间戳字符串')
    }
    const timestamp = input.workspaceDescriptionUpdatedAt.trim()
    if (!protocol.isUtcTimestamp(timestamp)) {
      throw new Error(
        `workspaceDescriptionUpdatedAt 必须是 UTC ISO-8601 时间戳（例如 ${new Date().toISOString()}）；收到 ${
          JSON.stringify(input.workspaceDescriptionUpdatedAt)
        }`,
      )
    }
    result.workspaceDescriptionUpdatedAt = timestamp
  }
  return result
}

/** Public helpers and constants for this module. */
export const reportHelper = Object.freeze({
  resolveArtifactRequests,
  linkArtifacts,
  settlementNote,
  artifactsText,
  reportOf,
  reportResultFor,
  withReport,
  parseOutcome,
  isTerminalOutcome,
  nextReportSeq,
  questionFor,
  declinedExtras,
})
