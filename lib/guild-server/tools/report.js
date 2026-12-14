/**
 * guild-server implementation of `guild_report`, from the receiving side.
 *
 * A quest pushed by the hub to this node is recorded with
 * `remote.role === "contractor"`. The report is the uplink half of the
 * receiver: `POST /quests/{questId}/report` carries the round, status, summary
 * and artifact locations. There is no session id on the wire and the hub stores
 * no artifacts, so `files` is not transferred here — callers name locations in
 * `artifacts` and the initiator fetches them itself.
 * @module dsh-session-guild/lib/guild-server/tools/report
 */

import { normalizeArtifacts } from '../../shared/protocol.js'
import { inspectArtifacts } from '../../shared/report-common.js'
import { guildServerTarget } from '../client.js'

/**
 * Find the configured guild-server target that forwarded this quest.
 * @param {object} peers - target registry.
 * @param {object} record - contractor quest record.
 * @returns {object} the guild-server peer config.
 */
function serverPeerOf(peers, record) {
  // `server` is the configured target id; `guild.nodeId` is the hub's wire
  // identity. Prefer the configured id so ids that differ still resolve.
  const guildId = String(record?.remote?.guild?.nodeId ?? '')
  const configured = String(record?.remote?.server ?? '')
  const candidates = configured === '' ? [guildId] : [configured, ...(guildId === '' ? [] : [guildId])]
  const peer = candidates.map(id => (id === '' ? undefined : peers.byId(id))).find(Boolean)
  if (peer === undefined) {
    throw new Error(`guild server "${configured || guildId || '?'}" is no longer in this node's guildServer[] config; add it back before reporting`)
  }
  if (peers.targetKindOf(peer) !== 'server') {
    throw new Error(`"${configured || guildId}" is a direct peer, not the guild server that forwarded this quest`)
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
  if (outcome === 'completed' && Array.isArray(args?.files) && args.files.length > 0) {
    notes.push('guild-server 回报不传输文件字节；请把产物路径写进 artifacts，由发起方按位置自取')
  }

  const peer = serverPeerOf(peers, record)
  const body = {
    round,
    status: outcome,
    summary,
    ...(artifacts.length === 0 ? {} : { artifacts }),
  }
  // The hub records the round and emits `quest.reported` to the initiator.
  // A failure must not mark the quest completed locally: the initiator would
  // never learn the result.
  await guildServerTarget.report(peer, record.id, body, peers.auth())

  await cache.patch(record.id, {
    status: outcome,
    outcome,
    round,
    summary,
    artifacts: artifacts.length === 0 ? undefined : artifacts,
    reportedAt: Date.now(),
    ...(outcome === 'declined'
      ? { note: `已拒绝：${summary}` }
      : notes.length === 0 ? { note: undefined } : { note: notes.join('；') }),
  })
  bus?.publish({
    type: 'quest.reported',
    questId: String(record.id),
    round,
    status: outcome,
    outcome,
    summary,
    ...(artifacts.length === 0 ? {} : { artifacts }),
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
    note: [
      outcome === 'declined'
        ? '拒绝已上报 guild server；发起端会收到 quest.reported'
        : '摘要与产物位置已上报 guild server；发起端会收到 quest.reported',
      ...notes,
    ].join('；'),
  }
}
