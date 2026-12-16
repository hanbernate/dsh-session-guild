/**
 * guild-server implementation of `guild_append`.
 *
 * The round semantics are the same as a direct implementation: an `in_progress` commission
 * only steers the open round, while a `completed` commission registers the next
 * round's report job before the server reopens it. The message and any files
 * travel through the guild-server append route.
 * @module dsh-session-guild/lib/guild-server/tools/append
 */

import { extraFields, publicFiles } from '../../shared/client-view.js'
import { fileLimitsOf, resolveSources } from '../../shared/files.js'
import { turnSignal } from '../../shared/signals.js'
import { guildServerTarget } from '../client.js'
import { uploadSources } from '../upload.js'

/**
 * The questClient-facing projection owned by the guild-server implementation.
 * `sandboxPermission` is only the request hint here, never a granted preset.
 * @param {object} value - internal guild-server append result.
 * @returns {object} questClient-facing append result.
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
  const extra = extraFields(value, { sandboxPermission: false })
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
export async function appendServerQuest({ runtime, record, args, exec }) {
  const { settings, cache, host, commissionJobs, peers } = runtime
  const agent = exec.agent
  if (agent === undefined) throw new Error('guild_append requires an Agent-backed session')
  if (record?.remote?.role !== 'client') {
    throw new Error('appendServerQuest requires a remote client commission record')
  }
  const message = String(args?.message ?? '').trim()
  if (message.length === 0) throw new Error('message must not be empty')
  // A guild-server commission is addressed by `commissionId`; there is no agent
  // session id on the wire and the receiver owns its own mapping.
  const commissionId = String(record.id ?? '').trim()
  if (commissionId === '') throw new Error('the commission record has no commissionId; use guild_collect to re-read it')
  const peer = peers.peerOfRecord(record)
  if (peers.implementationOfPeer(peer) !== 'server') {
    throw new Error(`"${peer.id}" is a direct peer, not a guild-server implementation`)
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
      reason: `Send a follow-up to the commission session for commission ${commissionId}`,
      displayReason: {
        en: `Send this follow-up instruction to the commission session?\n\n${message.slice(0, 400)}${filePreview}`,
        zh: `是否把这条追加指令发送给 commissionSession？\n\n${message.slice(0, 400)}${filePreview}`,
      },
      signal: turnSignal(exec),
    })
    if (outcome !== 'allowed-once') throw new Error(`the follow-up was not approved (outcome: ${outcome})`)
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
        `commission ${record.id} could not open round ${round} on peer "${peer.name}": `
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
    uploadedFiles = await uploadSources({ runtime, peer, sources, signal: turnSignal(exec) })
    const files = uploadedFiles
    await guildServerTarget.append(peer, commissionId, {
      commissionId,
      message,
      round,
      ...(files.length === 0 ? {} : { files }),
    }, peers.auth())
    const pendingRecord = {
      delivered: true,
      running: record.remoteRuntime?.running === true,
      commissionId,
      clientSessionId: record.clientSessionId,
      workspace: String(record.workspace ?? ''),
      workspacePath: String(record.workspacePath ?? ''),
      sandboxPermission: String(record.sandboxPermission ?? ''),
      ...(record.group === undefined ? {} : { group: record.group }),
      ...(record.access === undefined ? {} : { access: record.access }),
      round,
      delivery,
      ...(jobId === undefined ? {} : { jobId }),
      ...(record.selection === undefined ? {} : { selection: record.selection }),
      ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles.map(file => ({ ...file, sha256: file.digest })) }),
      peer: peer.id,
      peerName: peer.name,
    }
    return { pendingRecord, result: clientResult(pendingRecord) }
  } catch (error) {
    if (reopening) {
      // Undo the reopen: the new job will never be settled, and the commission keeps
      // the answer it already had.
      commissionJobs.fail(record.id, `round ${round} delivery failed: ${String(error?.message ?? error)}`, round)
      await cache.replace(record.id, record)
    }
    throw new Error(`peer "${peer.name}" did not receive the follow-up: ${String(error?.message ?? error)}`)
  }
}
