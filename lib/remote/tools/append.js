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
 * @module dsh-session-guild/lib/remote/tools/append
 */

import { extraFields, publicFiles } from '../../shared/client-view.js'
import { fileLimitsOf, resolveSources } from '../../shared/files.js'
import { publishCommissionBlock } from '../../shared/publish-render.js'
import { turnSignal } from '../../shared/signals.js'
import { directTarget } from '../routes.js'
import { uploadRemoteFiles } from './transfer.js'

/**
 * The commissionClient-facing projection owned by the direct-peer implementation.
 * @param {object} value - internal remote append result.
 * @returns {object} commissionClient-facing append result.
 */
function clientResult(value) {
  const result = {
    delivered: value.delivered === true,
    running: value.running === true,
    commissionId: value.commissionId,
    ...(typeof value.sessionId === 'string' && value.sessionId !== ''
      ? { commissionSessionId: value.sessionId }
      : {}),
    workspace: String(value.workspace ?? ''),
    round: Number(value.round) || 1,
    ...(value.delivery === 'job' || value.delivery === 'prompt' || value.delivery === 'remote'
      ? { delivery: value.delivery }
      : {}),
    ...(value.jobId === undefined ? {} : { jobId: value.jobId }),
    ...(typeof value.note === 'string' && value.note !== '' ? { note: value.note } : {}),
  }
  const extra = extraFields(value)
  if (extra !== undefined) result.extra = extra
  if (value.files !== undefined) {
    const files = publicFiles(value.files)
    if (files !== undefined) result.files = files
  }
  return result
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
export async function appendRemoteQuest({ runtime, record, args, exec }) {
  const { settings, peers, cache, host, commissionJobs } = runtime
  if (record?.remote?.role !== 'client') {
    throw new Error('appendRemoteQuest 需要 remote 契约客户端的委托记录')
  }
  const message = String(args?.message ?? '').trim()
  if (message.length === 0) throw new Error('message 不能为空')
  const sessionId = String(record.commissionSessionId ?? '').trim()
  if (sessionId === '') throw new Error('该委托记录没有指定 commissionSession；请用 guild_collect 重新读取')
  const peer = peers.peerOfRecord(record)
  if (peers.implementationOfPeer(peer) !== 'remote') {
    throw new Error(`「${peer.id}」是 guild-server implementation，不是直连节点`)
  }

  // Resolve before approval and before any upload: a missing file must not
  // leave a reopened round without a message.
  const { sources } = await resolveSources({
    host,
    session: exec.agent?.session,
    files: args?.files,
    limits: fileLimitsOf(settings.receiver),
  })
  const filePreview = sources.length === 0
    ? ''
    : `\n\n附件：\n${sources.map(file => `- ${file.name}${Number.isSafeInteger(file.bytes) ? `（${file.bytes} B）` : ''}`).join('\n')}`

  if (settings.approveAppend === true) {
    const approval = host.approvals()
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
      signal: turnSignal(exec),
    })
    if (outcome !== 'allowed-once') throw new Error(`追加未获批准（结果：${outcome}）`)
  }

  const reopening = record.status === 'completed'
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
        + `没有后台任务可以承载其回报（${String(error?.message ?? error)}）`,
      )
    }
    await cache.patch(record.id, {
      status: 'in_progress',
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
      : await uploadRemoteFiles({ runtime, peer, sources, signal: turnSignal(exec) })
    const files = uploadedFiles
    const delivered = await directTarget.append(peer, record.id, {
      commissionId: record.id,
      commissionSessionId: sessionId,
      message,
      round,
      ...(files.length === 0 ? {} : { files }),
    }, peers.auth())
    const deliveredRound = Number.isSafeInteger(delivered?.round) && delivered.round > 0
      ? delivered.round
      : round
    if (deliveredRound !== round) await cache.patch(record.id, { round: deliveredRound })
    const blockRecord = {
      delivered: true,
      running: record.remoteRuntime?.running === true,
      commissionId: record.id,
      clientSessionId: record.clientSessionId,
      sessionId,
      workspace: String(record.workspace ?? ''),
      workspacePath: String(record.workspacePath ?? ''),
      sandboxPermission: String(record.sandboxPermission ?? ''),
      ...(record.group === undefined ? {} : { group: record.group }),
      ...(record.access === undefined ? {} : { access: record.access }),
      round: deliveredRound,
      delivery,
      ...(jobId === undefined ? {} : { jobId }),
      ...(record.selection === undefined ? {} : { selection: record.selection }),
      ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles.map(file => ({ ...file, sha256: file.digest })) }),
      node: peer.id,
      nodeName: peer.name,
      ...(deliveredRound === round ? {} : { note: `服务端把本轮解析为第 ${deliveredRound} 轮` }),
      implementation: record.implementation ?? runtime.implementation ?? 'remote',
    }
    return { pendingBlock: publishCommissionBlock(blockRecord), result: clientResult(blockRecord) }
  } catch (error) {
    if (reopening) {
      // Undo the reopen: the new job will never be settled, and the commission keeps
      // the answer it already had. This is a wholesale restore, not a fold: the
      // round never durably opened (no tool result carries it).
      commissionJobs.fail(record.id, `第 ${round} 轮投递失败：${String(error?.message ?? error)}`, round)
      await cache.replace(record.id, record)
    }
    throw new Error(`节点「${peer.name}」未收到追加：${String(error?.message ?? error)}`)
  }
}
