/**
 * Local implementation of `guild_append`: deliver a follow-up to a contractor
 * Session on this node.
 *
 * The entry tool resolves the record and validates the shared arguments. The
 * local path owns the lifecycle checks that only make sense here (archive,
 * controller, approval, staged files) and the round semantics: an open round is
 * only steered, a completed round is reopened with a new report job registered
 * before the message is delivered.
 * @module dsh-session-guild/lib/local/tools/append
 */

import { randomUUID } from 'node:crypto'
import { fallbackFileLines, fileLimitsOf, filesSummary, resolveSources, stageSources } from '../../shared/files.js'
import { questRecord, recordBlock } from '../../shared/records.js'

/**
 * @param {{
 *   runtime: object,
 *   record: object,
 *   args: object,
 *   exec: { agent?: object, callId?: string, rootCallId?: string, signal?: AbortSignal },
 * }} deps
 */
export async function appendLocalQuest({ runtime, record, args, exec }) {
  const { settings, workspaces, cache, observeContractor, host, questJobs } = runtime
  const agent = exec.agent
  if (agent === undefined) throw new Error('guild_append requires an Agent-backed session')
  const target = String(record.contractorSessionId)
  const message = String(args?.message ?? '').trim()

  if (workspaces.archivedIds().includes(target)) {
    // The executable path out of this refusal: `guild_resume` accepts a
    // completed quest when its id is named, so restore-then-append always
    // works (an open round alone could not be reached from here).
    const restore = `call guild_resume with questIds ["${record.id}"] to restore it, then append again`
    throw new Error(host.adapter().canUnarchive
      ? `session ${target} is archived; ${restore}`
      : `session ${target} is archived and this DSH version has no unarchiveSession; guild_resume can only wake it in place `
        + '(it stays archived in the sidebar), so this append cannot proceed on this DSH version; '
        + `on versions with unarchiveSession the path is: ${restore}`)
  }

  const service = host.controller()
  if (service === undefined) throw new Error('sessionController is not mounted, so the follow-up cannot be delivered')

  // Resolve before approval: a missing file must not leave a reopened round
  // without a message.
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
  let delivery = record.delivery === 'job' ? 'job' : 'prompt'
  let jobId

  if (reopening) {
    // Register the next round's receiver before the quest is reopened: a
    // host that cannot carry the report fails here, with the record still
    // completed, instead of leaving an open round that nothing can settle.
    try {
      const started = questJobs.start(
        { ...record, round },
        exec.callId === undefined ? undefined : { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId },
      )
      delivery = started.delivery
      if (started.jobId !== undefined) jobId = started.jobId
    } catch (error) {
      throw new Error(
        `quest ${record.id} could not open round ${round} in session ${target}: `
        + `no background job could carry its report (${String(error?.message ?? error)})`,
      )
    }
    await cache.patch(record.id, {
      status: 'in_progress',
      round,
      delivery,
      ...(jobId === undefined ? { jobId: undefined } : { jobId }),
    })
  }

  let fileParts = []
  let fileRecords
  const fileNote = []

  const textLines = [
    reopening
      ? `[guild append #${record.id} round=${round}]\n受托会话已进入第 ${round} 轮。\n${message}`
      : `[guild append #${record.id} round=${round}]\n${message}`,
  ]
  try {
    if (sources.length > 0) {
      const staged = await stageSources({ host, sessionId: target, sources, signal: exec.signal })
      if (staged === undefined) {
        fileNote.push(`宿主没有 fileUploads 服务，文件按本机只读路径随追加投递（${filesSummary(sources)}）`)
        textLines.push(...fallbackFileLines({ host, sources, reason: '宿主没有 fileUploads 服务' }))
      } else {
        fileParts = staged.parts
        fileRecords = staged.files
        textLines.push('', `随本次追加附带 ${filesSummary(fileRecords)}（只读副本）。`)
      }
    }
    const block = questRecord({
      questId: record.id,
      clientSessionId: record.clientSessionId,
      contractorSessionId: target,
      workspace: record.workspace,
      workspacePath: record.workspacePath,
      permission: record.permission,
      ...(record.group === undefined ? {} : { group: record.group }),
      ...(record.access === undefined ? {} : { access: record.access }),
      delivery,
      round,
      ...(record.selection === undefined ? {} : { selection: record.selection }),
      ...(jobId === undefined ? {} : { jobId }),
      ...(fileRecords === undefined ? {} : { files: fileRecords }),
    })
    await service.prompt({
      sessionId: target,
      requestId: `append-${randomUUID()}`,
      mode: 'queue',
      content: [
        { type: 'text', text: textLines.join('\n') },
        ...fileParts,
        recordBlock(block),
      ],
    }, exec.signal)
  } catch (error) {
    if (reopening) {
      // Undo the reopen: the new job will never be settled, and the quest
      // keeps the answer it already had. This is a wholesale restore, not a
      // fold: the round never durably opened (no tool result carries it).
      questJobs.fail(record.id, `round ${round} delivery failed: ${String(error?.message ?? error)}`, round)
      await cache.replace(record.id, record)
    }
    throw new Error(`session ${target} did not receive the follow-up: ${String(error?.message ?? error)}`)
  }

  const observed = await observeContractor(target)
  return {
    delivered: true,
    running: observed.running,
    questId: record.id,
    clientSessionId: record.clientSessionId,
    sessionId: target,
    workspace: String(record.workspace ?? ''),
    workspacePath: String(record.workspacePath ?? ''),
    permission: String(record.permission ?? ''),
    ...(record.group === undefined ? {} : { group: record.group }),
    ...(record.access === undefined ? {} : { access: record.access }),
    round,
    delivery,
    ...(jobId === undefined ? {} : { jobId }),
    ...(record.selection === undefined ? {} : { selection: record.selection }),
    ...(fileRecords === undefined ? {} : { files: fileRecords }),
    ...(fileNote.length === 0 ? {} : { note: fileNote.join('；') }),
  }
}
