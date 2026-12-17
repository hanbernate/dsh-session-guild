/**
 * Local implementation of `guild_append`: deliver a follow-up to a agent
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
import { extraFields, publicFiles } from '../../shared/client-view.js'
import { fallbackFileLines, fileLimitsOf, filesSummary, resolveSources } from '../../shared/files.js'
import { exportFilesWithProtocol, stageFileRefs } from '../../shared/file-flow.js'
import { FILE_PROTOCOL } from '../../shared/file-refs.js'
import { publishCommissionBlock } from '../../shared/publish-render.js'
import { commissionRecord, recordBlock } from '../../shared/records.js'
import { turnSignal } from '../../shared/signals.js'

/**
 * The commissionClient-facing projection owned by the local implementation.
 * @param {object} value - internal local append result.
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
 *   exec: { agent?: object, callId?: string, rootCallId?: string, signal?: AbortSignal },
 * }} deps
 */
export async function appendLocalQuest({ runtime, record, args, exec }) {
  const { settings, workspaces, cache, observeCommissionSession, host, commissionJobs, fileProtocols } = runtime
  const agent = exec.agent
  if (agent === undefined) throw new Error('guild_append 需要 Agent 支持的会话')
  const target = String(record.commissionSessionId)
  const message = String(args?.message ?? '').trim()

  if (workspaces.archivedIds().includes(target)) {
    // The executable path out of this refusal: `guild_resume` accepts a
    // completed commission when its id is named, so restore-then-append always
    // works (an open round alone could not be reached from here).
    throw new Error(
      `会话 ${target} 已归档；请调用 guild_resume 并传入 commissionIds ["${record.id}"] 恢复后再追加`,
    )
  }

  const service = host.controller()
  if (service === undefined) throw new Error('sessionController 未挂载，无法投递本次追加')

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
    if (approval === undefined) throw new Error('已启用 approveAppend，但审批服务不可用')
    const outcome = await approval.request({
      agent,
      toolName: 'guild_append',
      callId: exec.callId,
      reason: `向 commissionSession ${target} 发送追加指令`,
      displayReason: {
        en: `Send this follow-up instruction to the commission session?\n\n${message.slice(0, 400)}${filePreview}`,
        zh: `是否把这条追加指令发送给 commissionSession？\n\n${message.slice(0, 400)}${filePreview}`,
      },
      signal: turnSignal(exec),
    })
    if (outcome !== 'allowed-once') throw new Error(`追加未获批准（结果：${outcome}）`)
  }

  const reopening = record.status === 'completed'
  const round = reopening ? (Number(record.round) || 1) + 1 : (Number(record.round) || 1)
  let delivery = record.delivery === 'job' ? 'job' : 'prompt'
  let jobId

  if (reopening) {
    // Register the next round's receiver before the commission is reopened: a
    // host that cannot carry the report fails here, with the record still
    // completed, instead of leaving an open round that nothing can settle.
    try {
      const started = commissionJobs.start(
        { ...record, round },
        exec.callId === undefined ? undefined : { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId },
      )
      delivery = started.delivery
      if (started.jobId !== undefined) jobId = started.jobId
    } catch (error) {
      throw new Error(
        `委托 ${record.id} 无法在会话 ${target} 中开启第 ${round} 轮：`
        + `没有后台任务可以承载其回报（${String(error?.message ?? error)}）`,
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
      ? `[guild append #${record.id} round=${round}]\ncommissionSession 已进入第 ${round} 轮。\n${message}`
      : `[guild append #${record.id} round=${round}]\n${message}`,
  ]
  try {
    if (sources.length > 0) {
      const refs = await exportFilesWithProtocol({
        protocols: fileProtocols,
        protocol: FILE_PROTOCOL.local,
        sources,
        signal: turnSignal(exec),
      })
      const staged = await stageFileRefs({
        protocols: fileProtocols,
        host,
        sessionId: target,
        files: refs,
        request: { sameNode: true },
        signal: turnSignal(exec),
        limits: fileLimitsOf(settings.receiver),
      })
      if (staged === undefined) {
        fileRecords = refs
        fileNote.push(`宿主没有 fileUploads 服务，文件按本机只读路径随追加投递（${filesSummary(sources)}）`)
        textLines.push(...fallbackFileLines({ host, sources, reason: '宿主没有 fileUploads 服务' }))
      } else {
        fileParts = staged.parts
        fileRecords = staged.files
        textLines.push('', `随本次追加附带 ${filesSummary(fileRecords)}（只读副本）。`)
      }
    }
    const block = commissionRecord({
      commissionId: record.id,
      clientSessionId: record.clientSessionId,
      commissionSessionId: target,
      workspace: record.workspace,
      workspacePath: record.workspacePath,
      sandboxPermission: record.sandboxPermission,
      ...(record.group === undefined ? {} : { group: record.group }),
      ...(record.access === undefined ? {} : { access: record.access }),
      delivery,
      round,
      implementation: record.implementation ?? runtime.implementation,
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
    }, turnSignal(exec))
  } catch (error) {
    if (reopening) {
      // Undo the reopen: the new job will never be settled, and the commission
      // keeps the answer it already had. This is a wholesale restore, not a
      // fold: the round never durably opened (no tool result carries it).
      commissionJobs.fail(record.id, `第 ${round} 轮投递失败：${String(error?.message ?? error)}`, round)
      await cache.replace(record.id, record)
    }
    throw new Error(`会话 ${target} 未收到追加指令：${String(error?.message ?? error)}`)
  }

  const observed = await observeCommissionSession(target)
  const blockRecord = {
    delivered: true,
    running: observed.running,
    commissionId: record.id,
    clientSessionId: record.clientSessionId,
    sessionId: target,
    workspace: String(record.workspace ?? ''),
    workspacePath: String(record.workspacePath ?? ''),
    sandboxPermission: String(record.sandboxPermission ?? ''),
    ...(record.group === undefined ? {} : { group: record.group }),
    ...(record.access === undefined ? {} : { access: record.access }),
    round,
    delivery,
    ...(jobId === undefined ? {} : { jobId }),
    ...(record.selection === undefined ? {} : { selection: record.selection }),
    ...(fileRecords === undefined ? {} : { files: fileRecords }),
    ...(fileNote.length === 0 ? {} : { note: fileNote.join('；') }),
    implementation: record.implementation ?? runtime.implementation ?? 'local',
  }
  return { pendingBlock: publishCommissionBlock(blockRecord), result: clientResult(blockRecord) }
}
