/**
 * guild-server implementation of `guild_resume`.
 *
 * The agent lives on the node the Guild Server forwarded the commission to, so
 * this side only asks the server to restore and wake it. The local runtime has
 * no session with the agent's id to touch.
 * @module dsh-session-guild/lib/guild-server/tools/resume
 */

import { guildServerClient } from '../client.js'
import { remoteHelper } from '../../shared/remote-helper.js'
import { common } from '../../shared/common.js'

/**
 * @typedef {import('../../../types/domain.js').CommissionRecord} CommissionRecord
 * @typedef {import('../../../types/domain.js').GuildRuntime} GuildRuntime
 * @typedef {import('../../../types/domain.js').NormalizedTarget} GuildServerTarget
 * @typedef {import('../../../types/host.js').ToolExec} ToolExec
 * @typedef {GuildRuntime & {
 *   nodes: {
 *     nodeOfRecord(record: CommissionRecord): GuildServerTarget,
 *     auth(): { nodeId?: string, privateKey?: object, fingerprint?: string },
 *   },
 * }} LocalRuntime
 */

/**
 * @param {{
 *   runtime: GuildRuntime,
 *   record: CommissionRecord,
 *   exec: ToolExec,
 * }} deps
 * @returns {Promise<{ commissionId: string, restored: boolean, delivered: boolean, note?: string }>}
 */
async function resumeServerCommission({ runtime, record, exec }) {
  if (!remoteHelper.isClient(record)) {
    throw new Error('resumeServerCommission 需要客户端侧的远端委托记录')
  }
  const { nodes } = /** @type {LocalRuntime} */ (runtime)
  const commissionId = String(record.id)
  /** @type {{ commissionId: string, restored: boolean, delivered: boolean, note?: string }} */
  const outcome = {
    commissionId,
    restored: false,
    delivered: false,
  }
  try {
    const peer = nodes.nodeOfRecord(record)
    // The body may be `{}`: the path parameter is authoritative and the
    // receiver resolves its own commission session from the commission id.
    const result = await guildServerClient.resume(peer, commissionId, {}, nodes.auth())
    outcome.restored = result?.restored === true
    outcome.delivered = result?.delivered === true
    outcome.note = `远端节点「${peer.name}」`
  } catch (error) {
    outcome.note = `远端继续失败：${common.errorText(error)}`
  }
  return outcome
}

export const resume = Object.freeze({ resumeServerCommission })
