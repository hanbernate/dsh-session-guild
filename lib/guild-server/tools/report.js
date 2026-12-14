/**
 * guild-server implementation of `guild_report`.
 *
 * A quest forwarded by a guild server is recorded on this node with
 * `remote.role === "contractor"`: there is no local client session to deliver
 * to, so the report is written to this Session's cache and published on the
 * event bus for the guild server to read. Report files are stored under the
 * guild server's blob namespace (`remote.guild.nodeId`), which is the peer
 * allowed to fetch them.
 * @module dsh-session-guild/lib/guild-server/tools/report
 */

import { fileLimitsOf, resolveSources } from '../../shared/files.js'
import { normalizeArtifacts } from '../../shared/protocol.js'
import { inspectArtifacts } from '../../shared/report-common.js'
import { commitSignal } from '../../shared/signals.js'

/**
 * @param {{
 *   runtime: object,
 *   record: object,
 *   args: object,
 *   exec: object,
 * }} deps
 * @returns {Promise<object>} the tool result value.
 */
export async function reportServerQuest({ runtime, record, args, exec }) {
  const { settings, cache, host, blobs, bus } = runtime
  const agent = exec.agent
  const sessionId = agent?.session?.id
  if (sessionId === undefined) throw new Error('guild_report requires an Agent-backed session')
  if (record?.remote?.role !== 'contractor') {
    throw new Error('this quest was not forwarded to this node by a guild server')
  }
  const summary = String(args?.summary ?? '').trim()
  if (summary.length === 0) throw new Error('summary must not be empty')
  if (record.status === 'completed' || record.status === 'declined') {
    throw new Error(
      'this quest round was already reported; the client must call guild_append to open the next round before another report',
    )
  }
  const outcome = args?.outcome === 'declined' ? 'declined' : 'completed'
  const round = Number(record.round) || 1
  const artifacts = outcome === 'declined'
    ? []
    : await inspectArtifacts(
        normalizeArtifacts(args?.artifacts, settings.receiver?.maxArtifacts ?? 50),
        agent,
        host,
      )
  const notes = []
  if (outcome === 'declined' && Array.isArray(args?.artifacts) && args.artifacts.length > 0) {
    notes.push('declined 回报不记录 artifacts')
  }
  if (outcome === 'declined' && Array.isArray(args?.files) && args.files.length > 0) {
    notes.push('declined 回报不传输 files')
  }
  // `files` is explicit here (no auto-forward): the contractor names the files
  // it produced, not the files the quest arrived with.
  const fileSources = outcome === 'declined'
    ? []
    : (await resolveSources({
        host,
        session: agent.session,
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
        // Report files live in the guild server's namespace: that is the peer
        // allowed to fetch them. A direct peer falls back to its own id.
        const peerId = String(record.remote.guild?.nodeId ?? record.remote.namespace ?? record.remote.peer ?? '')
        if (peerId === '') throw new Error('the quest record does not name the guild peer that fetches report files')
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
    type: 'quest.reported',
    questId: String(record.id),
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
    to: record.remote.client?.nodeName ?? record.remote.peerName ?? record.remote.peer ?? '发起端',
    questId: String(record.id),
    round,
    outcome,
    ...(artifacts.length === 0 ? {} : { artifacts }),
    ...(fileMetadata === undefined ? {} : { files: fileMetadata }),
    note: [
      outcome === 'declined'
        ? '拒绝已记录；发起端会通过链路或对账读取'
        : '摘要已记录；发起端会通过链路或对账读取',
      ...notes,
    ].join('；'),
  }
}
