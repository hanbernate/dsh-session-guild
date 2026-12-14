/**
 * guild-server implementation of `guild_append`.
 *
 * The round semantics are the same as a direct target: an `in_progress` quest
 * only steers the open round, while a `completed` quest registers the next
 * round's report job before the server reopens it. The message and any files
 * travel through the guild-server append route.
 * @module dsh-session-guild/lib/guild-server/tools/append
 */

import { fileLimitsOf, resolveSources } from '../../shared/files.js'
import { guildServerTarget } from '../client.js'
import { uploadSources } from '../upload.js'

/**
 * @param {{
 *   runtime: object,
 *   record: object,
 *   args: object,
 *   exec: object,
 * }} deps
 * @returns {Promise<object>} the tool result value.
 */
export async function appendServerQuest({ runtime, record, args, exec }) {
  const { settings, cache, host, questJobs, peers } = runtime
  const agent = exec.agent
  if (agent === undefined) throw new Error('guild_append requires an Agent-backed session')
  if (record?.remote?.role !== 'client') {
    throw new Error('appendServerQuest requires a remote client quest record')
  }
  const message = String(args?.message ?? '').trim()
  if (message.length === 0) throw new Error('message must not be empty')
  const target = String(record.contractorSessionId ?? args?.sessionId ?? '').trim()
  if (target.length === 0) throw new Error('the quest record names no contractor session; use guild_collect to re-read it')
  const peer = peers.peerOfRecord(record)
  if (peers.targetKindOf(peer) !== 'server') {
    throw new Error(`"${peer.id}" is a direct peer, not a guild-server target`)
  }

  // Resolve before approval and before any upload: a missing file must not
  // leave a reopened round without a message.
  const { sources } = await resolveSources({
    host,
    session: agent.session,
    files: args?.files,
    limits: fileLimitsOf(settings.receiver),
  })
  const filePreview = sources.length === 0
    ? ''
    : `\n\n附件：\n${sources.map(file => `- ${file.name}${Number.isSafeInteger(file.bytes) ? `（${file.bytes} B）` : ''}`).join('\n')}`

  if (settings.approveAppend === true) {
    const approval = host.approvals()
    if (approval === undefined) throw new Error('approval service is unavailable while approveAppend is enabled')
    const outcome = await approval.request({
      agent,
      toolName: 'guild_append',
      callId: exec.callId,
      reason: `Send a follow-up to the contractor session ${target}`,
      displayReason: {
        en: `Send this follow-up instruction to the contractor session?\n\n${message.slice(0, 400)}${filePreview}`,
        zh: `是否把这条追加指令发送给受托会话？\n\n${message.slice(0, 400)}${filePreview}`,
      },
      signal: exec.signal,
    })
    if (outcome !== 'allowed-once') throw new Error(`the follow-up was not approved (outcome: ${outcome})`)
  }

  const reopening = record.status === 'completed'
  const round = reopening ? (Number(record.round) || 1) + 1 : (Number(record.round) || 1)
  let delivery = record.delivery === 'job' ? 'job' : 'remote'
  let jobId
  if (reopening) {
    // Register the next round's receiver before the quest is reopened: a host
    // that cannot carry the report fails here, with the record still completed,
    // instead of leaving an open round that nothing can settle.
    try {
      const started = questJobs.start(
        { ...record, round },
        exec.callId === undefined ? undefined : { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId },
      )
      delivery = started.delivery === 'job' ? 'job' : 'remote'
      if (started.jobId !== undefined) jobId = started.jobId
    } catch (error) {
      throw new Error(
        `quest ${record.id} could not open round ${round} on peer "${peer.name}": `
        + `no background job could carry its report (${String(error?.message ?? error)})`,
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

  let uploadedFiles = []
  try {
    uploadedFiles = await uploadSources({ runtime, peer, sources, signal: exec.signal })
    const files = uploadedFiles
    const delivered = await guildServerTarget.append(peer, record.id, {
      questId: record.id,
      sessionId: target,
      message,
      round,
      ...(files.length === 0 ? {} : { files }),
    }, peers.auth())
    const deliveredRound = Number.isSafeInteger(delivered?.round) && delivered.round > 0
      ? delivered.round
      : round
    if (deliveredRound !== round) await cache.patch(record.id, { round: deliveredRound })
    return {
      delivered: true,
      running: record.remoteRuntime?.running === true,
      questId: record.id,
      clientSessionId: record.clientSessionId,
      sessionId: target,
      workspace: String(record.workspace ?? ''),
      workspacePath: String(record.workspacePath ?? ''),
      permission: String(record.permission ?? ''),
      ...(record.group === undefined ? {} : { group: record.group }),
      ...(record.access === undefined ? {} : { access: record.access }),
      round: deliveredRound,
      delivery,
      ...(jobId === undefined ? {} : { jobId }),
      ...(record.selection === undefined ? {} : { selection: record.selection }),
      ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles.map(file => ({ ...file, sha256: file.digest })) }),
      peer: peer.id,
      peerName: peer.name,
      ...(deliveredRound === round ? {} : { note: `服务端把本轮解析为第 ${deliveredRound} 轮` }),
    }
  } catch (error) {
    if (reopening) {
      // Undo the reopen: the new job will never be settled, and the quest keeps
      // the answer it already had.
      questJobs.fail(record.id, `round ${round} delivery failed: ${String(error?.message ?? error)}`, round)
      await cache.replace(record.id, record)
    }
    throw new Error(`peer "${peer.name}" did not receive the follow-up: ${String(error?.message ?? error)}`)
  }
}
