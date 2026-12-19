/**
 * `guild_collect` refresh for a direct plugin↔plugin commission.
 *
 * A remote commission has no local agent Session to read. One batch query
 * (`POST /commissions/status` with one id) is applied through the same
 * `applyRemoteStatus` polling uses, so a report that arrived between polls
 * behaves exactly like one seen by the next poll: a completed report settles
 * the client's `guild-commission` job and a declined one fails it with the reason.
 * A transient failure is a note, never a hang and never an automatic commission
 * failure.
 *
 * The shared inbox's status dispatch is not trusted here; only its link state
 * is observable to the entry tool. This module talks to the direct route
 * itself.
 * @module dsh-session-guild/lib/p2p/tools/collect
 */

import { applyStatus } from '../../shared/apply-status.js'
import { files } from '../../shared/files.js'
import { RemoteNodeError } from '../../shared/protocol.js'
import { records } from '../../shared/records.js'
import { routes } from '../routes.js'
import { common } from '../../shared/common.js'

/**
 * @typedef {import('../../../types/domain.js').GuildRuntime} P2PCollectRuntime
 */

/** Local receive limits: never inferred from the peer. */
function localLimits(settings) {
  return {
    ...files.fileLimitsOf(settings.receiver),
    maxArtifacts: settings.receiver?.maxArtifacts ?? 50,
  }
}

/**
 * Read one remote commission's current state and fold it into the client cache.
 * @param {{ runtime: P2PCollectRuntime, record: import('../../../types/domain.js').CommissionRecord }} deps
 * @returns {Promise<string | undefined>} why the commission state is still unknown,
 *   when it is.
 */
async function refreshP2PCommission({ runtime, record }) {
  if (record?.status === records.RECORD_STATUS.Completed || record?.status === records.RECORD_STATUS.Declined) return undefined
  const {
    settings,
    fileProtocols,
  } = runtime
  const peers = /** @type {import('../peers.js').P2PPeers} */ (runtime.peers)
  const cache = /** @type {{
   *   get(id: string): import('../../../types/domain.js').CommissionRecord | undefined,
   *   patch(id: string, changes: Record<string, unknown>): unknown,
   * }} */ (runtime.cache)
  const commissionJobs = /** @type {{
   *   deliver(id: string, outcome: Record<string, unknown>, round?: number): unknown,
   * }} */ (runtime.commissionJobs)
  const sessionController = /** @type {import('../../../types/host.js').SessionControllerService | undefined} */ (
    runtime.sessionController
  )
  const fileUploads = /** @type {import('../../../types/host.js').FileUploadsService | undefined} */ (runtime.fileUploads)
  const attachments = /** @type {import('../../../types/host.js').AttachmentsService | undefined} */ (runtime.attachments)
  const fs = /** @type {import('../../../types/host.js').FsService | undefined} */ (runtime.fs)
  let peer
  try {
    peer = peers.peerOfRecord(record)
  } catch (error) {
    return error instanceof RemoteNodeError ? error.message : common.errorText(error)
  }
  let status
  try {
    const body = await routes.reconcile(peer, [{ commissionId: String(record.id) }], peers.auth())
    status = Array.isArray(body?.commissions) ? body.commissions[0] : undefined
    if (status === undefined) {
      return `远端节点「${peer.name}」没有返回委托 ${String(record.id)} 的查询结果；本地记录保持 in_progress`
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (error instanceof RemoteNodeError && error.code === 'not-found') {
      return `远端节点「${peer.name}」没有这条委托：${message}。本地记录保持 in_progress；如果它确实已不存在，请以远端台账为准。`
    }
    return `远端节点「${peer.name}」暂时不可达：${message}。委托仍保持 in_progress；链路恢复后会自动对账，也可以稍后再用 guild_collect 重试。`
  }
  if (status?.status === 'missing') {
    return `远端节点「${peer.name}」没有这条委托（${String(status.code ?? 'not-found')}）：${String(status.error ?? '')}。本地记录保持 in_progress；如果它确实已不存在，请以远端台账为准。`
  }
  const payload = /** @type {import('../../../types/domain.js').RemoteStatusPayload} */ (status)
  try {
    await applyStatus.applyRemoteStatus({
      cache,
      commissionJobs,
      node: peer,
      record,
      status: payload,
      controller: sessionController,
      fileUploads,
      attachments,
      fs,
      protocols: fileProtocols,
      limits: localLimits(settings),
      policy: peers.statusPolicy,
    })
    return undefined
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return `远端报告已取到，但文件投递失败：${message}。委托保持 in_progress，链路恢复/再次 collect 时会重试。`
  }
}

export const collect = Object.freeze({ refreshP2PCommission })
