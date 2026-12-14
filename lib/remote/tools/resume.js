/**
 * `guild_resume` on a direct plugin↔plugin target.
 *
 * A remote contractor is woken by its own DSH instance: the peer unarchives and
 * prompts it, and this machine has no session to touch. The peer's answer says
 * whether it restored an archived session and whether it delivered the wake
 * message; a failure becomes the per-quest `note` instead of failing the whole
 * resume list (the caller still gets one row per quest).
 * @module dsh-session-guild/lib/remote/tools/resume
 */

import { directTarget } from '../routes.js'

/**
 * @param {{
 *   runtime: object,
 *   record: object,
 *   exec: object,
 * }} deps
 * @returns {Promise<{ questId: string, sessionId: string, restored: boolean, delivered: boolean, note?: string }>}
 */
export async function resumeRemoteQuest({ runtime, record, exec }) {
  const { peers } = runtime
  const contractorId = String(record.contractorSessionId)
  const outcome = { questId: String(record.id), sessionId: contractorId, restored: false, delivered: false }
  try {
    const peer = peers.peerOfRecord(record)
    const result = await directTarget.resume(peer, record.id, {
      questId: String(record.id),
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
