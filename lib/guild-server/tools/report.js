/**
 * guild-server implementation of `guild_report`, from the receiving side.
 *
 * A commission pushed by the Guild Server to this node is recorded with
 * `remote.role === "agent"`. The report is the uplink half of the
 * receiver: `POST /commissions/{commissionId}/report` carries the round, status, summary,
 * artifact locations and optional file descriptors. Bytes never ride the JSON:
 * every file is uploaded to `POST /blobs` first and the report references it by
 * `{digest, name, bytes}`; the initiating node pulls it back with
 * `GET /commissions/{commissionId}/blobs/{digest}`. There is no session id on the wire.
 * @module dsh-session-guild/lib/guild-server/tools/report
 */

import { normalizeArtifacts } from '../../shared/protocol.js'
import { fileLimitsOf, resolveSources } from '../../shared/files.js'
import { inspectArtifacts } from '../../shared/report-common.js'
import { turnSignal } from '../../shared/signals.js'
import { guildServerTarget } from '../client.js'
import { uploadSources } from '../upload.js'

/**
 * Find the configured guild-server implementation that forwarded this commission.
 * @param {object} peers - implementation registry.
 * @param {object} record - agent commission record.
 * @returns {object} the guild-server peer config.
 */
function serverPeerOf(peers, record) {
  // `server` is the configured target id; `guild.nodeId` is the Guild Server's wire
  // identity. Prefer the configured id so ids that differ still resolve.
  const guildId = String(record?.remote?.guild?.nodeId ?? '')
  const configured = String(record?.remote?.server ?? '')
  const candidates = configured === '' ? [guildId] : [configured, ...(guildId === '' ? [] : [guildId])]
  const peer = candidates.map(id => (id === '' ? undefined : peers.byId(id))).find(Boolean)
  if (peer === undefined) {
    throw new Error(`Guild Server "${configured || guildId || '?'}" is no longer in this node's guildServer[] config; add it back before reporting`)
  }
  if (peers.implementationOfPeer(peer) !== 'server') {
    throw new Error(`"${configured || guildId}" is a direct peer, not the Guild Server that forwarded this commission`)
  }
  return peer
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
export async function reportServerQuest({ runtime, record, args, exec }) {
  const { settings, cache, host, bus, peers } = runtime
  const agent = exec.agent
  const sessionId = agent?.session?.id
  if (sessionId === undefined) throw new Error('guild_report requires an Agent-backed session')
  if (record?.remote?.role !== 'agent') {
    throw new Error('this commission was not forwarded to this node by a Guild Server')
  }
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
        agent,
        host,
      )
  const notes = []
  if (outcome === 'declined' && Array.isArray(args?.artifacts) && args.artifacts.length > 0) {
    notes.push('declined 回报不记录 artifacts')
  }
  const peer = serverPeerOf(peers, record)
  // `files` is explicit here (no auto-forward): the agent names the files
  // it produced, not the files the commission arrived with. Bytes are uploaded
  // before the report that references them; a failed upload throws, so the
  // report never claims a file the Guild Server cannot relay.
  const fileSources = outcome === 'declined'
    ? []
    : (await resolveSources({
        host,
        session: agent.session,
        files: args?.files ?? [],
        limits: fileLimitsOf(settings.receiver),
        label: 'files',
      })).sources
  if (outcome === 'declined' && Array.isArray(args?.files) && args.files.length > 0) {
    notes.push('declined 回报不传输 files')
  }
  const uploadedFiles = outcome === 'declined'
    ? []
    : await uploadSources({ runtime, peer, sources: fileSources, signal: turnSignal(exec) })

  const body = {
    round,
    status: outcome,
    summary,
    ...(artifacts.length === 0 ? {} : { artifacts }),
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
  }
  // The Guild Server records the round and emits `commission.reported` to the initiator.
  // A failure must not mark the commission completed locally: the initiator would
  // never learn the result.
  await guildServerTarget.report(peer, record.id, body, peers.auth())

  await cache.patch(record.id, {
    status: outcome,
    outcome,
    round,
    summary,
    artifacts: artifacts.length === 0 ? undefined : artifacts,
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
    reportedAt: Date.now(),
    ...(outcome === 'declined'
      ? { note: `已拒绝：${summary}` }
      : notes.length === 0 ? { note: undefined } : { note: notes.join('；') }),
  })
  bus?.publish({
    type: 'commission.reported',
    commissionId: String(record.id),
    round,
    status: outcome,
    outcome,
    summary,
    ...(artifacts.length === 0 ? {} : { artifacts }),
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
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
    ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
    note: [
      outcome === 'declined'
        ? '拒绝已上报 Guild Server；questClient会收到 commission.reported'
        : '摘要与产物位置已上报 Guild Server；questClient会收到 commission.reported',
      ...notes,
    ].join('；'),
  }
}
