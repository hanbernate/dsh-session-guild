/**
 * `guild_append` on a direct plugin↔plugin implementation.
 *
 * The same round semantics as a local append apply, but the message goes
 * through the peer receiver route and the report receiver is the local job
 * (when the host has one) fed by the peer link:
 *
 * - `in_progress`: the message is only delivered (steering). The open round
 *   stays open and no new report job is registered.
 * - `completed`: the follow-up opens round N+1. The new `guild-commission` job is
 *   registered **first**, the record is reopened, and only then is the message
 *   uploaded and delivered. A host that cannot register the job fails before
 *   the commission is reopened.
 *
 * Files are uploaded before the append request references them; the receiver
 * stages them into the existing commission session.
 * @module dsh-session-guild/lib/p2p/tools/append
 */

import { commissionView } from '../../shared/commission-view.js'
import { files as sharedFiles } from '../../shared/files.js'
import { publishRender } from '../../shared/publish-render.js'
import { records, recordExtra } from '../../shared/records.js'
import { p2pExtra } from '../extra.js'
import { remoteHelper } from '../../shared/remote-helper.js'
import { signals } from '../../shared/signals.js'
import { routes } from '../routes.js'
import { transfer } from './transfer.js'
import { common } from '../../shared/common.js'

/**
 * @typedef {import('../../../types/domain.js').GuildRuntime & {
 *   implementation?: string,
 * }} P2PAppendRuntime
 */

/**
 * The commissionClient-facing projection owned by the direct-peer implementation.
 * @param {object} value - internal remote append result.
 * @returns {import('../../../types/domain.js').AppendResult} commissionClient-facing append result.
 */
function clientResult(value) {
  return {
    commission: /** @type {import('../../../types/domain.js').CommissionView} */ (commissionView.commissionView(value)),
    delivered: value.delivered === true,
  }
}

/**
 * @param {{
 *   runtime: P2PAppendRuntime,
 *   record: import('../../../types/domain.js').CommissionRecord,
 *   args: import('../../../types/domain.js').AppendArgs,
 *   exec: import('../../../types/host.js').ToolExec,
 * }} deps
 * @returns {Promise<import('../../../types/domain.js').AppendToolResult>} the tool result value.
 */
async function appendP2PCommission({ runtime, record, args, exec }) {
  const { settings } = runtime
  const peers = /** @type {import('../peers.js').P2PPeers} */ (runtime.peers)
  const cache = /** @type {object} */ (runtime.cache)
  const approval = /** @type {object | undefined} */ (runtime.approval)
  const attachments = /** @type {object | undefined} */ (runtime.attachments)
  const fs = /** @type {object | undefined} */ (runtime.fs)
  const commissionJobs = /** @type {object} */ (runtime.commissionJobs)
  if (!remoteHelper.isClient(record)) {
    throw new Error('appendP2PCommission 需要 p2p 契约客户端的委托记录')
  }
  const message = String(args?.message ?? '').trim()
  if (message.length === 0) throw new Error('message 不能为空')
  const sessionId = String(record.commissionSessionId ?? '').trim()
  if (sessionId === '') throw new Error('该委托记录没有指定 commissionSession；请用 guild_collect 重新读取')
  const peer = peers.peerOfRecord(record)

  // Resolve before approval and before any upload: a missing file must not
  // leave a reopened round without a message.
  const { sources } = await sharedFiles.resolveSources({
    attachments,
    fs,
    session: exec.agent?.session,
    files: args?.files,
    limits: sharedFiles.fileLimitsOf(settings.receiver),
  })
  const filePreview = sources.length === 0
    ? ''
    : `\n\n附件：\n${sources.map(file => `- ${file.name}${Number.isSafeInteger(file.bytes) ? `（${file.bytes} B）` : ''}`).join('\n')}`

  if (settings.approveAppend === true) {
    if (approval === undefined) throw new Error('已启用 approveAppend，但审批服务不可用')
    const outcome = await approval.request({
      agent: exec.agent,
      toolName: 'guild_append',
      callId: exec.callId,
      reason: `向节点「${peer.name}」上的 commissionSession ${sessionId} 发送追加消息`,
      displayReason: {
        en: `Send this follow-up instruction to the commission session on node "${peer.name}"?\n\n${message.slice(0, 400)}${filePreview}`,
        zh: `是否把这条追加指令发送给远端节点「${peer.name}」的 commissionSession？\n\n${message.slice(0, 400)}${filePreview}`,
      },
      signal: signals.turnSignal(exec),
    })
    if (outcome !== 'allowed-once') throw new Error(`追加未获批准（结果：${outcome}）`)
  }

  const reopening = record.status === records.RECORD_STATUS.Completed
  const round = reopening ? (Number(record.round) || 1) + 1 : (Number(record.round) || 1)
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
        `委托 ${record.id} 无法在节点「${peer.name}」上开启第 ${round} 轮：`
        + `没有后台任务可以承载其回报（${common.errorText(error)}）`,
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

  try {
    const uploadedFiles = sources.length === 0
      ? []
      : await transfer.exportP2PFiles({
          runtime,
          peer,
          commissionId: record.id,
          sources,
          signal: signals.turnSignal(exec),
        })
    const files = uploadedFiles
    const delivered = await routes.append(peer, record.id, {
      commissionId: record.id,
      message,
      round,
      ...(files.length === 0 ? {} : { files }),
    }, peers.auth())
    if (!reopening && record.question !== undefined) {
      await cache.patch(record.id, { question: undefined })
    }
    const deliveredRound = Number.isSafeInteger(delivered?.round) && delivered.round > 0
      ? delivered.round
      : round
    if (deliveredRound !== round) await cache.patch(record.id, { round: deliveredRound })
    const extra = remoteHelper.remoteOf(record) === undefined
      ? p2pExtra.compose({
          remote: { role: 'client', node: peer.id, nodeName: peer.name, url: peer.url, commissionId: record.id },
        })
      : recordExtra.extraOf(record)
    if (remoteHelper.remoteOf(record) === undefined) {
      await cache.patch(record.id, { extra })
    }
    const currentState = cache.get(record.id) ?? record
    const blockRecord = {
      delivered: true,
      running: remoteHelper.runtimeOf(record).running === true,
      commissionId: record.id,
      title: String(record.label ?? record.id),
      status: records.RECORD_STATUS.InProgress,
      clientSessionId: record.clientSessionId,
      sessionId,
      workspace: String(record.workspace ?? ''),
      workspacePath: String(record.workspacePath ?? ''),
      sandboxPermission: String(record.sandboxPermission ?? ''),
      round: deliveredRound,
      acceptance: currentState.acceptance === 'accepted' ? 'accepted' : 'pending',
      ...(currentState.question === undefined ? {} : { question: currentState.question }),
      delivery,
      ...(jobId === undefined ? {} : { jobId }),
      ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
      extra,
      ...(deliveredRound === round ? {} : { note: `服务端把本轮解析为第 ${deliveredRound} 轮` }),
      implementation: record.implementation ?? runtime.implementation ?? 'p2p',
    }
    return { pendingBlock: publishRender.publishCommissionBlock(blockRecord), result: clientResult(blockRecord) }
  } catch (error) {
    if (reopening) {
      // Undo the reopen: the new job will never be settled, and the commission keeps
      // the answer it already had. This is a wholesale restore, not a fold: the
      // round never durably opened (no tool result carries it).
      commissionJobs.fail(record.id, `第 ${round} 轮投递失败：${common.errorText(error)}`, round)
      await cache.replace(record.id, record)
    }
    throw new Error(`节点「${peer.name}」未收到追加：${common.errorText(error)}`)
  }
}

export const append = Object.freeze({ appendP2PCommission })
