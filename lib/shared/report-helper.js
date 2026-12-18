/**
 * Shared report helpers: the parts of `guild_report` that do not depend on the
 * target dialect, plus the implementation-owned report result extension
 * (`extra.report = { round, result }`).
 * @module dsh-session-guild/lib/shared/report-helper
 */

import { stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { recordExtra } from './records.js'
import { paths } from './paths.js'
import { protocol } from './protocol.js'

/**
 * Stat every artifact on the machine that produced it, so the client can tell
 * a real delivery from a path the model merely typed.
 * @param {object[]} requested - normalized artifact requests.
 * @param {object} agent - reporting agent.
 * @param {object | undefined} workingDirectory - the workingDirectory service.
 * @returns {Promise<object[]>} artifacts with existence facts.
 */
async function inspectArtifacts(requested, agent, workingDirectory) {
  if (requested.length === 0) return []
  const base = paths.directoryOf(workingDirectory, agent)
  const result = []
  for (const artifact of requested) {
    const target = isAbsolute(artifact.path) || base === undefined
      ? artifact.path
      : resolve(base, artifact.path)
    const inspected = { ...artifact, path: target }
    try {
      const info = await stat(target)
      inspected.exists = true
      inspected.isDirectory = info.isDirectory()
      if (info.isFile()) inspected.bytes = info.size
    } catch {
      inspected.exists = false
    }
    result.push(protocol.normalizeArtifact(inspected))
  }
  return result
}

/**
 * Explain why `deliver` found no receiver, using the durable job id.
 * @param {object | undefined} jobs - the jobs service.
 * @param {object} record - commission record (`jobId`, `clientSessionId`).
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
    return `后台任务 ${jobId} 仍在运行，但结算句柄已丢失（插件热重载会重建实例）；`
      + '该任务名额仍被占用，commissionClient 可 job_kill 释放；'
  }
  return `后台任务 ${jobId} 已${status === undefined
    ? '不存在（宿主重启、会话释放或已被终止）'
    : `处于终态 ${status}`}，摘要不会作为任务结果交出；`
}

/** Text paragraph for one artifact list. */
function artifactsText(artifacts, remote) {
  if (artifacts.length === 0) return []
  return [
    remote ? '交付产物（远端机器上的路径，文件未跨机传输）：' : '交付产物（本机路径）：',
    ...artifacts.map(artifact => `- ${artifact.artifactLine}`),
  ]
}

/** Plain object check for the extension payload. */
function isExtensionObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * The report result extension (`extra.report`), normalized.
 *
 * The report text and its round live in implementation-owned data so the
 * shared layers never invent wording for a peer report. Only the two fields
 * below are interpreted; anything else in `extra` stays opaque.
 * @param {object} value - record or wire status carrying `extra`.
 * @returns {{ round?: number, result: string } | undefined}
 */
function reportOf(value) {
  const report = recordExtra.extraOf(value).report
  if (!isExtensionObject(report)) return undefined
  if (typeof report.result !== 'string' || report.result.trim() === '') return undefined
  const round = Number.isSafeInteger(report.round) && report.round > 0 ? report.round : undefined
  return round === undefined ? { result: report.result } : { round, result: report.result }
}

/**
 * Read the report result for one round, ignoring a stale round's text.
 * @param {object} value - record or wire status carrying `extra`.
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
 * @param {object} record - record carrying the current `extra`.
 * @param {{ round?: number, result: string }} report - normalized extension.
 * @returns {object}
 */
function withReport(record, report) {
  return recordExtra.merge(record, { report })
}

/** Public helpers and constants for this module. */
export const reportHelper = Object.freeze({
  inspectArtifacts,
  settlementNote,
  artifactsText,
  reportOf,
  reportResultFor,
  withReport,
})
