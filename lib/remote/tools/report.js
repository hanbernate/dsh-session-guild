/**
 * `guild_report` on a direct plugin↔plugin implementation, from the agent side.
 *
 * A agent working on a remote commission (`remote.role === "agent"`)
 * records the report in its own Session and publishes it on the in-process
 * event bus; the initiating node reads it from its peer link or a later
 * reconciliation. It never tries to deliver to a local client session that does
 * not exist.
 *
 * Report files are written to the shared blob store under the namespace of the
 * peer allowed to fetch them (the direct questClient, or the Guild Server that
 * forwarded the commission), so the publisher can download them by digest.
 * @module dsh-session-guild/lib/remote/tools/report
 */

import { stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { fileLimitsOf, resolveSources } from '../../shared/files.js'
import { directoryOf } from '../../shared/paths.js'
import { normalizeArtifacts } from '../../shared/protocol.js'
import { commitSignal } from '../../shared/signals.js'

/**
 * Stat every artifact on the machine that produced it, so the client can tell
 * a real delivery from a path the model merely typed. A missing path is still
 * recorded (with `exists: false`) instead of blocking the report.
 * @param {object[]} requested - normalized artifact requests.
 * @param {object} agent - reporting agent.
 * @param {object} host - host facade.
 * @returns {Promise<object[]>} artifacts with existence facts.
 */
async function inspectArtifacts(requested, agent, host) {
  if (requested.length === 0) return []
  const base = directoryOf(host, agent)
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
    result.push(inspected)
  }
  return result
}

/**
 * @param {{
 *   runtime: object,
 *   record: object,
 *   args: object,
 *   exec: object,
 * }} deps
 * @returns {Promise<object>} the tool result value.
 */
export async function reportRemoteQuest({ runtime, record, args, exec }) {
  const { settings, cache, host, bus, blobs } = runtime
  if (record?.remote?.role !== 'agent') {
    throw new Error('reportRemoteQuest requires a remote agent commission record')
  }
  const sessionId = String(exec.agent?.session?.id ?? '')
  if (sessionId === '') throw new Error('guild_report requires an Agent-backed session')
  const summary = String(args?.summary ?? '').trim()
  if (summary.length === 0) throw new Error('summary must not be empty')
  if (record.status === 'completed' || record.status === 'declined') {
    throw new Error(
      'this commission round was already reported; the client must call guild_append to open the next round before another report',
    )
  }
  const outcome = args?.outcome === 'declined' ? 'declined' : 'completed'
  const round = Number(record.round) || 1
  const artifacts = outcome === 'declined'
    ? []
    : await inspectArtifacts(
        normalizeArtifacts(args?.artifacts, settings.receiver?.maxArtifacts ?? 50),
        exec.agent,
        host,
      )
  const notes = []
  if (outcome === 'declined' && Array.isArray(args?.artifacts) && args.artifacts.length > 0) {
    notes.push('declined 回报不记录 artifacts')
  }
  if (outcome === 'declined' && Array.isArray(args?.files) && args.files.length > 0) {
    notes.push('declined 回报不传输 files')
  }
  // `files` is explicit here (no auto-forward): the agent names the files
  // it produced, not the files the commission arrived with.
  const fileSources = outcome === 'declined'
    ? []
    : (await resolveSources({
        host,
        session: exec.agent.session,
        files: args?.files ?? [],
        limits: fileLimitsOf(settings.receiver),
        label: 'files',
      })).sources
  let fileMetadata
  let fileNote

  if (fileSources.length > 0 && outcome === 'completed') {
    if (blobs === undefined) {
      fileNote = '本机没有 blob 存储，文件未跨机传输'
      notes.push(fileNote)
    } else {
      try {
        // Report files live in the Guild Server's namespace: that is the peer
        // allowed to fetch them (the direct questClient, or a Guild Server that forwarded
        // the commission).
        const peerId = String(record.remote.guild?.nodeId ?? record.remote.namespace ?? record.remote.peer ?? '')
        if (peerId === '') throw new Error('the commission record does not name the guild peer that fetches report files')
        const written = []
        for (const source of fileSources) {
          const stored = await blobs.putSource(peerId, source, { host, signal: commitSignal() })
          written.push({ digest: stored.digest, name: source.name, bytes: stored.bytes, sha256: stored.digest })
        }
        fileMetadata = written
      } catch (error) {
        fileNote = `文件回传失败：${String(error?.message ?? error)}`
        notes.push(fileNote)
      }
    }
  }

  await cache.patch(record.id, {
    status: outcome,
    outcome,
    round,
    summary,
    artifacts: artifacts.length === 0 ? undefined : artifacts,
    ...(fileMetadata === undefined ? {} : { files: fileMetadata }),
    reportedAt: Date.now(),
    ...(outcome === 'declined'
      ? { note: `已拒绝：${summary}` }
      : notes.length === 0 ? { note: undefined } : { note: notes.join('；') }),
  })
  bus?.publish({
    type: 'commission.reported',
    commissionId: String(record.id),
    sessionId: String(sessionId),
    round,
    status: outcome,
    outcome,
    summary,
    ...(artifacts.length === 0 ? {} : { artifacts }),
    ...(fileMetadata === undefined ? {} : { files: fileMetadata }),
    reportedAt: Date.now(),
  })
  return {
    delivered: true,
    delivery: 'remote',
    settled: false,
    to: record.remote.client?.nodeName ?? record.remote.peerName ?? record.remote.peer ?? 'questClient',
    commissionId: String(record.id),
    round,
    outcome,
    ...(artifacts.length === 0 ? {} : { artifacts }),
    ...(fileMetadata === undefined ? {} : { files: fileMetadata }),
    note: [
      outcome === 'declined'
        ? '拒绝已记录；questClient会通过链路或对账读取'
        : '摘要已记录；questClient会通过链路或对账读取',
      ...notes,
    ].join('；'),
  }
}
