/**
 * `guild_resume` on a direct plugin↔plugin implementation.
 *
 * A remote agent is woken by its own DSH instance: the peer unarchives and
 * prompts it, and this machine has no session to touch. The peer's answer says
 * whether it restored an archived session and whether it delivered the wake
 * message; a failure becomes the per-commission `note` instead of failing the whole
 * resume list (the caller still gets one row per commission).
 * @module dsh-session-guild/lib/p2p/tools/resume
 */

import { routes } from '../routes.js'
import { common } from '../../shared/common.js'

/**
 * @typedef {import('../../../types/domain.js').GuildRuntime} P2PResumeRuntime
 */

/**
 * @param {{
 *   runtime: P2PResumeRuntime,
 *   record: import('../../../types/domain.js').CommissionRecord,
 *   exec: import('../../../types/host.js').ToolExec,
 * }} deps
 * @returns {Promise<import('../../../types/domain.js').ResumeOutcome>}
 */
async function resumeP2PCommission({ runtime, record, exec }) {
  const peers = /** @type {import('../peers.js').P2PPeers} */ (runtime.peers)
  const agentId = String(record.commissionSessionId)
  /** @type {import('../../../types/domain.js').ResumeOutcome} */
  const outcome = { commissionId: String(record.id), sessionId: agentId, restored: false, delivered: false }
  try {
    const peer = peers.peerOfRecord(record)
    const result = await routes.resume(peer, record.id, {
      commissionId: String(record.id),
    }, peers.auth())
    outcome.restored = result?.restored === true
    outcome.delivered = result?.delivered === true
    outcome.note = `远端节点「${peer.name}」`
  } catch (error) {
    outcome.note = `远端继续失败：${common.errorText(error)}`
  }
  return outcome
}

export const resume = Object.freeze({ resumeP2PCommission })
