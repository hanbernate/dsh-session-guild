/**
 * guild-server implementation of `guild_resume`.
 *
 * The contractor lives on the node the guild server forwarded the quest to, so
 * this side only asks the server to restore and wake it. The local runtime has
 * no session with the contractor's id to touch.
 * @module dsh-session-guild/lib/guild-server/tools/resume
 */

import { guildServerTarget } from '../client.js'

/**
 * @param {{
 *   runtime: object,
 *   record: object,
 *   exec: object,
 * }} deps
 * @returns {Promise<{ questId: string, sessionId: string, restored: boolean, delivered: boolean, note?: string }>}
 */
export async function resumeServerQuest({ runtime, record, exec }) {
  if (record?.remote?.role !== 'client') {
    throw new Error('resumeServerQuest requires a remote client quest record')
  }
  const { peers } = runtime
  const contractorId = String(record.contractorSessionId ?? '')
  const outcome = {
    questId: String(record.id),
    sessionId: contractorId,
    restored: false,
    delivered: false,
  }
  try {
    const peer = peers.peerOfRecord(record)
    const result = await guildServerTarget.resume(peer, record.id, {
      questId: record.id,
      sessionId: contractorId,
    }, peers.auth())
    outcome.restored = result?.restored === true
    outcome.delivered = result?.delivered === true
    outcome.note = `远端节点「${peer.name}」`
  } catch (error) {
    outcome.note = `远端继续失败：${String(error?.message ?? error)}`
  }
  return outcome
}
