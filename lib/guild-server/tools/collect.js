/**
 * guild-server implementation of the `guild_collect` refresh step.
 *
 * A guild-server commission has no local agent Session to read, so the state
 * is read from the server's `POST /commissions` status route and applied with the
 * same `applyRemoteStatus` the event stream uses. A failure is returned as a
 * note, never a hang: not-found and transient unreachability both keep the
 * local record `in_progress`.
 * @module dsh-session-guild/lib/guild-server/tools/collect
 */

import { applyStatus } from '../../shared/apply-status.js'
import { files } from '../../shared/files.js'
import { RemoteNodeError } from '../../shared/protocol.js'
import { records } from '../../shared/records.js'
import { guildServerClient } from '../client.js'
import { common } from '../../shared/common.js'

/**
 * @typedef {import('../../../types/domain.js').CommissionRecord} CommissionRecord
 * @typedef {import('../../../types/domain.js').GuildRuntime} GuildRuntime
 * @typedef {import('../../../types/domain.js').NormalizedTarget} GuildServerTarget
 * @typedef {import('../../../types/domain.js').FileProtocolRegistry} FileProtocolRegistry
 * @typedef {GuildRuntime & {
 *   cache: import('../../runtime/cache.js').CommissionCache,
 *   commissionJobs: object,
 *   nodes: {
 *     nodeOfRecord(record: CommissionRecord): GuildServerTarget,
 *     auth(): { nodeId?: string, privateKey?: object, fingerprint?: string },
 *     statusPolicy: import('../../shared/status-policy.js').StatusPolicy,
 *   },
 *   sessionController?: object,
 *   fileUploads?: object,
 *   attachments?: object,
 *   fs?: object,
 *   fileProtocols: FileProtocolRegistry,
 * }} LocalRuntime
 */

/**
 * @param {{
 *   runtime: GuildRuntime,
 *   record: CommissionRecord,
 * }} deps
 * @returns {Promise<string | undefined>} why the commission state is still unknown, when it is.
 */
async function refreshServerCommission({ runtime, record }) {
  const {
    cache,
    commissionJobs,
    nodes,
    sessionController,
    fileUploads,
    attachments,
    fs,
    settings,
    fileProtocols,
  } = /** @type {LocalRuntime} */ (runtime)
  if (record.status === records.RECORD_STATUS.Completed || record.status === records.RECORD_STATUS.Declined) return undefined

  let node
  try {
    node = nodes.nodeOfRecord(record)
  } catch (error) {
    return error instanceof RemoteNodeError ? error.message : String(error)
  }

  let status
  try {
    const body = await guildServerClient.reconcile(node, [{ commissionId: String(record.id) }], nodes.auth())
    status = Array.isArray(body?.commissions) ? body.commissions[0] : undefined
    if (status === undefined) {
      return `远端节点「${node.name}」没有返回委托 ${String(record.id)} 的查询结果；本地记录保持 in_progress`
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (error instanceof RemoteNodeError && error.code === 'not-found') {
      return `远端节点「${node.name}」没有这条委托：${message}。本地记录保持 in_progress；如果它确实已不存在，请以远端台账为准。`
    }
    return `远端节点「${node.name}」暂时不可达：${message}。委托仍保持 in_progress；链路恢复后会自动对账，也可以稍后再用 guild_collect 重试。`
  }

  // `POST /commissions` stays successful even when one item cannot be read: that
  // item is the same `Commission` shape with `status: "missing"` plus its own
  // code/error. It is not a terminal commission state, so surface it as a note and
  // keep the local record in_progress.
  if (status?.status === 'missing') {
    const wireCode = typeof status.code === 'string' && status.code !== '' ? status.code : 'not-found'
    const detail = typeof status.error === 'string' && status.error !== ''
      ? status.error
      : '服务端没有返回这条委托'
    return `远端节点「${node.name}」没有这条委托（${wireCode}）：${detail}。本地记录保持 in_progress；如果它确实已不存在，请以远端台账为准。`
  }

  try {
    const limits = {
      ...files.fileLimitsOf(settings.receiver),
      maxArtifacts: settings.receiver?.maxArtifacts ?? 50,
    }
    await applyStatus.applyRemoteStatus({
      cache,
      commissionJobs,
      node: /** @type {import('../../shared/status-policy.js').StatusPolicyNode} */ (/** @type {unknown} */ (node)),
      record,
      status,
      controller: sessionController,
      fileUploads,
      attachments,
      fs,
      protocols: fileProtocols,
      limits,
      policy: nodes.statusPolicy,
    })
    return undefined
  } catch (error) {
    return `远端报告已取到，但文件投递失败：${common.errorText(error)}。委托保持 in_progress，链路恢复/再次 collect 时会重试。`
  }
}

export const collect = Object.freeze({ refreshServerCommission })
