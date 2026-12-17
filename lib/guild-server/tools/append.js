/**
 * guild-server implementation of `guild_append`.
 *
 * The round semantics are the same as a direct implementation: an `in_progress` commission
 * only steers the open round, while a `completed` commission registers the next
 * round's report job before the server reopens it. The message and any files
 * travel through the guild-server append route.
 * @module dsh-session-guild/lib/guild-server/tools/append
 */

import { commissionView } from '../../shared/commission-view.js'
import { files } from '../../shared/files.js'
import { publishRender } from '../../shared/publish-render.js'
import { records } from '../../shared/records.js'
import { signals } from '../../shared/signals.js'
import { guildServerClient } from '../client.js'
import { upload } from '../upload.js'

/**
 * The commissionClient-facing append result: one public Commission snapshot plus
 * the delivery fact. `sandboxPermission` is never reported: the guild-server has
 * no outlet for the granted preset.
 * @param {object} value - internal guild-server append result.
 * @returns {{ commission: object, delivered: boolean }} append result.
 */
function clientResult(value) {
  return {
    commission: commissionView.commissionView(value),
    delivered: value.delivered === true,
  }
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
async function appendServerQuest({ runtime, record, args, exec }) {
  const { settings, cache, host, commissionJobs, peers } = runtime
  const agent = exec.agent
  if (agent === undefined) throw new Error('guild_append 需要由 Agent 支撑的会话')
  if (record?.remote?.role !== 'client') {
    throw new Error('appendServerQuest 需要 remote.role 为 client 的远端委托记录')
  }
  const message = String(args?.message ?? '').trim()
  if (message.length === 0) throw new Error('message 不能为空')
  // A guild-server commission is addressed by `commissionId`; there is no agent
  // session id on the wire and the receiver owns its own mapping.
  const commissionId = String(record.id ?? '').trim()
  if (commissionId === '') throw new Error('委托记录里没有 commissionId；请用 guild_collect 重新读取')
  const peer = peers.peerOfRecord(record)
  if (peers.implementationOfPeer(peer) !== 'server') {
    throw new Error(`"${peer.id}" 是直连节点，不是 guild-server 实现`)
  }

  // Resolve before approval and before any upload: a missing file must not
  // leave a reopened round without a message.
  const { sources } = await files.resolveSources({
    host,
    session: agent.session,
    files: args?.files,
    limits: files.fileLimitsOf(settings.receiver),
  })
  const filePreview = sources.length === 0
    ? ''
    : `\n\n附件：\n${sources.map(file => `- ${file.name}${Number.isSafeInteger(file.bytes) ? `（${file.bytes} B）` : ''}`).join('\n')}`

  if (settings.approveAppend === true) {
    const approval = host.approvals()
    if (approval === undefined) throw new Error('已开启 approveAppend，但审批服务不可用')
    const outcome = await approval.request({
      agent,
      toolName: 'guild_append',
      callId: exec.callId,
      reason: `向委托 ${commissionId} 的 commissionSession 发送追加指令`,
      displayReason: {
        en: `Send this follow-up instruction to the commission session?\n\n${message.slice(0, 400)}${filePreview}`,
        zh: `是否把这条追加指令发送给 commissionSession？\n\n${message.slice(0, 400)}${filePreview}`,
      },
      signal: signals.turnSignal(exec),
    })
    if (outcome !== 'allowed-once') throw new Error(`追加指令未获批准（outcome：${outcome}）`)
  }

  const reopening = record.status === records.RECORD_STATUS.Completed
  const round = reopening ? (Number(record.round) || 1) + 1 : (Number(record.round) || 1)
  const title = typeof record.label === 'string' && record.label !== ''
    ? record.label
    : typeof record.title === 'string' && record.title !== ''
      ? record.title
      : commissionId
  const extra = record.extra ?? { node: peer.id, nodeName: peer.name }
  let delivery = record.delivery === 'job' ? 'job' : 'remote'
  let jobId
  if (reopening) {
    // Register the next round's receiver before the commission is reopened: a host
    // that cannot carry the report fails here, with the record still completed,
    // instead of leaving an open round that nothing can settle.
    try {
      const started = commissionJobs.start(
        { ...record, round },
        exec.callId === undefined ? undefined : { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId },
      )
      delivery = started.delivery === 'job' ? 'job' : 'remote'
      if (started.jobId !== undefined) jobId = started.jobId
    } catch (error) {
      throw new Error(
        `委托 ${record.id} 无法在远端节点「${peer.name}」开启第 ${round} 轮：`
        + `没有后台任务能承接它的回报（${String(error?.message ?? error)}）`,
      )
    }
    await cache.patch(record.id, {
      status: records.RECORD_STATUS.InProgress,
      round,
      delivery,
      ...(jobId === undefined ? { jobId: undefined } : { jobId }),
      outcome: undefined,
      summary: undefined,
      artifacts: undefined,
      reportedAt: undefined,
      note: undefined,
    })
  }

  let uploadedFiles = []
  try {
    uploadedFiles = await upload.uploadSources({ runtime, peer, sources, signal: signals.turnSignal(exec) })
    const files = uploadedFiles
    await guildServerClient.append(peer, commissionId, {
      commissionId,
      message,
      round,
      ...(files.length === 0 ? {} : { files }),
    }, peers.auth())
    // Older cached records may carry the request hint in the granted-value
    // field, and may lack the target identity in `extra`. Normalize both so the
    // later list/collect projections stay truthful.
    const cleanup = {}
    if (record.sandboxPermission !== '') cleanup.sandboxPermission = ''
    if (record.extra === undefined || record.extra === null) cleanup.extra = extra
    if (Object.keys(cleanup).length > 0) await cache.patch(commissionId, cleanup)
    const blockRecord = {
      delivered: true,
      running: record.remoteRuntime?.running === true,
      commissionId,
      clientSessionId: record.clientSessionId,
      workspace: String(record.workspace ?? ''),
      path: String(record.workspacePath ?? ''),
      workspacePath: String(record.workspacePath ?? ''),
      title,
      status: records.RECORD_STATUS.InProgress,
      sandboxPermission: '',
      ...(record.group === undefined ? {} : { group: record.group }),
      ...(record.access === undefined ? {} : { access: record.access }),
      round,
      delivery,
      ...(jobId === undefined ? {} : { jobId }),
      ...(record.selection === undefined ? {} : { selection: record.selection }),
      ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
      node: peer.id,
      nodeName: peer.name,
      extra,
      implementation: record.implementation ?? runtime.implementation ?? 'server',
    }
    return { pendingBlock: publishRender.publishCommissionBlock(blockRecord), result: clientResult(blockRecord) }
  } catch (error) {
    if (reopening) {
      // Undo the reopen: the new job will never be settled, and the commission keeps
      // the answer it already had.
      commissionJobs.fail(record.id, `第 ${round} 轮投递失败：${String(error?.message ?? error)}`, round)
      await cache.replace(record.id, record)
    }
    throw new Error(`远端节点「${peer.name}」没有收到追加指令：${String(error?.message ?? error)}`)
  }
}

export const append = Object.freeze({ appendServerQuest })
