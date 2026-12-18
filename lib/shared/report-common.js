/**
 * Shared pieces of `guild_report` that do not depend on the target dialect:
 * artifact inspection, settlement notes and artifact render text.
 * @module dsh-session-guild/lib/shared/report-common
 */

import { stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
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

/** Public helpers and constants for this module. */
export const reportCommon = Object.freeze({
  inspectArtifacts,
  settlementNote,
  artifactsText,
})
