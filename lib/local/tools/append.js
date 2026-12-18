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
import { commissionView } from '../../shared/commission-view.js'
import { files } from '../../shared/files.js'
import { fileFlow } from '../../shared/file-flow.js'
import { fileRefs } from '../../shared/file-refs.js'
import { publishRender } from '../../shared/publish-render.js'
import { records } from '../../shared/records.js'
import { signals } from '../../shared/signals.js'

/**
 * The commissionClient-facing projection owned by the local implementation.
 * @param {object} value - internal local append result.
 * @returns {object} commissionClient-facing append result.
 */
function clientResult(value) {
  return { commission: commissionView.commissionView(value), delivered: value.delivered === true }
}

/**
 * @param {{
 *   runtime: object,
 *   record: object,
 *   args: object,
 *   exec: { agent?: object, callId?: string, rootCallId?: string, signal?: AbortSignal },
 * }} deps
 */
async function appendLocalCommission({ runtime, record, args, exec }) {
  const {
    settings,
    workspaces,
    cache,
    observeCommissionSession,
    sessionController,
    approval,
    attachments,
    fs,
    fileUploads,
    commissionJobs,
    fileProtocols,
  } = runtime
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

  const service = sessionController
  if (service === undefined) throw new Error('sessionController 未挂载，无法投递本次追加')

  // Resolve before approval: a missing file must not leave a reopened round
  // without a message.
  const { sources } = await files.resolveSources({
    attachments,
    fs,
    session: agent.session,
    files: args?.files,
    limits: files.fileLimitsOf(settings.receiver),
  })
  const filePreview = sources.length === 0
    ? ''
    : `\n\n附件：\n${sources.map(file => `- ${file.name}${Number.isSafeInteger(file.bytes) ? `（${file.bytes} B）` : ''}`).join('\n')}`

  if (settings.approveAppend === true) {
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
      signal: signals.turnSignal(exec),
    })
    if (outcome !== 'allowed-once') throw new Error(`追加未获批准（结果：${outcome}）`)
  }

  const reopening = record.status === records.RECORD_STATUS.Completed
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
      status: records.RECORD_STATUS.InProgress,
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
      const refs = await fileFlow.exportFilesWithProtocol({
        protocols: fileProtocols,
        protocol: fileRefs.FILE_PROTOCOL.local,
        sources,
        signal: signals.turnSignal(exec),
      })
      const staged = await fileFlow.stageFileRefs({
        protocols: fileProtocols,
        fileUploads,
        attachments,
        fs,
        sessionId: target,
        files: refs,
        request: { sameNode: true },
        signal: signals.turnSignal(exec),
        limits: files.fileLimitsOf(settings.receiver),
      })
      if (staged === undefined) {
        fileRecords = refs
        fileNote.push(`宿主没有 fileUploads 服务，文件按本机只读路径随追加投递（${files.filesSummary(sources)}）`)
        textLines.push(...files.fallbackFileLines({ attachments, sources, reason: '宿主没有 fileUploads 服务' }))
      } else {
        fileParts = staged.parts
        fileRecords = staged.files
        textLines.push('', `随本次追加附带 ${files.filesSummary(fileRecords)}（只读副本）。`)
      }
    }
    const block = records.recordOf({
      kind: records.RECORD_KIND.Commission,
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
        records.recordBlock(block),
      ],
    }, signals.turnSignal(exec))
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
    title: record.label,
    status: records.RECORD_STATUS.InProgress,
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
  return { pendingBlock: publishRender.publishCommissionBlock(blockRecord), result: clientResult(blockRecord) }
}

export const append = Object.freeze({ appendLocalCommission })
