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
import { files, fileFlow, fileRefs } from '../../shared/files.js'
import { publishRender } from '../../shared/publish-render.js'
import { records } from '../../shared/records.js'
import { signals } from '../../shared/signals.js'
import { common } from '../../shared/common.js'
import { commissionOperation } from '../../runtime/commission-operation.js'

/**
 * @typedef {import('../../../types/domain.js').CommissionRecord} CommissionRecord
 * @typedef {import('../../../types/domain.js').CommissionView} CommissionView
 * @typedef {import('../../../types/domain.js').GuildRuntime} GuildRuntime
 * @typedef {import('../../../types/domain.js').AppendArgs} AppendArgs
 * @typedef {import('../../../types/domain.js').AppendResult} AppendResult
 * @typedef {import('../../../types/domain.js').AppendToolResult} AppendToolResult
 * @typedef {import('../../../types/domain.js').DeliveryMode} DeliveryMode
 * @typedef {import('../../../types/domain.js').FilePart} FilePart
 * @typedef {import('../../../types/domain.js').FileRef} FileRef
 * @typedef {import('../../../types/domain.js').FileProtocolRegistry} FileProtocolRegistry
 * @typedef {import('../../../types/host.js').ToolExec} ToolExec
 * @typedef {GuildRuntime & {
 *   workspaces: {
 *     archivedIds(): string[],
 *   },
 *   cache: import('../../runtime/cache.js').CommissionCache,
 *   observeCommissionSession(sessionId: string): Promise<{ archived: boolean, running: boolean, active: boolean, live: boolean }>,
 *   sessionController?: {
 *     prompt(input: object, signal?: AbortSignal): Promise<unknown>,
 *   },
 *   approval?: {
 *     request(input: object): Promise<string>,
 *   },
 *   attachments?: object,
 *   fs?: object,
 *   fileUploads?: object,
 *   fileProtocols: FileProtocolRegistry,
 *   implementation?: string,
 *   commissionJobs: {
 *     start(record: unknown, toolCall?: { callId?: string, rootCallId?: string }): { delivery: DeliveryMode, jobId?: string },
 *     fail(commissionId: string, detail: string, round?: number): unknown,
 *   },
 * }} LocalRuntime
 */

/**
 * The commissionClient-facing projection owned by the local implementation.
 * @param {object} value - internal local append result.
 * @returns {AppendResult} commissionClient-facing append result.
 */
function clientResult(value) {
  return {
    commission: /** @type {CommissionView} */ (commissionView.commissionView(value)),
    delivered: value.delivered === true,
  }
}

/**
 * @param {{
 *   runtime: GuildRuntime,
 *   record: CommissionRecord,
 *   args: AppendArgs,
 *   exec: ToolExec,
 * }} deps
 * @returns {Promise<AppendToolResult>}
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
    implementation,
  } = /** @type {LocalRuntime} */ (runtime)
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

  // From the round decision through delivery the record is claimed with an
  // in-process operation lease. File resolution and approval above may await
  // the user, so they stay outside; the record is re-read synchronously before
  // the claim, which catches a report that completed or declined the round
  // during those waits. A conflicting operation is refused without delivery
  // instead of waiting on it.
  const delivered = await (async () => {
    const current = cache.get(record.id)
    if (current === undefined) throw new Error(`委托 ${record.id} 已不在缓存中，无法追加`)
    if (
      current.status === records.RECORD_STATUS.Cancelled
      || current.status === records.RECORD_STATUS.Failed
      || current.status === records.RECORD_STATUS.Declined
    ) {
      throw new Error(
        `委托 ${current.id} 状态为 ${current.status}，没有可继续的开放轮次——请改为发布新的委托`,
      )
    }
    const operation = commissionOperation.of(current)
    if (operation !== undefined) {
      throw new Error(
        operation.kind === commissionOperation.COMMISSION_OPERATION.Report
          ? `委托 ${current.id} 正有回报在处理中，请稍后重试；本次追加未投递`
          : `委托 ${current.id} 正有另一次追加在处理中，请稍后重试；本次追加未投递`,
      )
    }

    const reopening = current.status === records.RECORD_STATUS.Completed
    const round = reopening ? (Number(current.round) || 1) + 1 : (Number(current.round) || 1)
    /** @type {DeliveryMode} */
    let delivery = current.delivery === 'job' ? 'job' : 'prompt'
    /** @type {string | undefined} */
    let jobId

    if (reopening) {
      // Register the next round's receiver before the commission is reopened: a
      // host that cannot carry the report fails here, with the record still
      // completed, instead of leaving an open round that nothing can settle.
      try {
        const started = commissionJobs.start(
          { ...current, round },
          exec.callId === undefined ? undefined : { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId },
        )
        delivery = started.delivery
        if (started.jobId !== undefined) jobId = started.jobId
      } catch (error) {
        throw new Error(
          `委托 ${current.id} 无法在会话 ${target} 中开启第 ${round} 轮：`
          + `没有后台任务可以承载其回报（${common.errorText(error)}）`,
        )
      }
    }

    // Claim and reopen in one synchronous patch: a report either observed the
    // previous completed round, or observes the lease and fails fast. There is
    // no await between the validation above and this write.
    const token = commissionOperation.begin(
      cache,
      current.id,
      { kind: commissionOperation.COMMISSION_OPERATION.Append, round },
      reopening
        ? {
            status: records.RECORD_STATUS.InProgress,
            round,
            delivery,
            ...(jobId === undefined ? { jobId: undefined } : { jobId }),
          }
        : {},
    )

    /** @type {FilePart[]} */
    let fileParts = []
    /** @type {FileRef[] | undefined} */
    let fileRecords
    /** @type {string[]} */
    const fileNote = []

    const textLines = [
      reopening
        ? `[guild append #${current.id} round=${round}]\ncommissionSession 已进入第 ${round} 轮。\n${message}`
        : `[guild append #${current.id} round=${round}]\n${message}`,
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
          fileRecords = /** @type {FileRef[]} */ (refs)
          fileNote.push(`宿主没有 fileUploads 服务，文件按本机只读路径随追加投递（${files.filesSummary(sources)}）`)
          textLines.push(...files.fallbackFileLines({ attachments, sources, reason: '宿主没有 fileUploads 服务' }))
        } else {
          fileParts = /** @type {FilePart[]} */ (staged.parts)
          fileRecords = /** @type {FileRef[]} */ (staged.files)
          textLines.push('', `随本次追加附带 ${files.filesSummary(fileRecords)}（只读副本）。`)
        }
      }
      const block = records.recordOf({
        kind: records.RECORD_KIND.Commission,
        commissionId: current.id,
        clientSessionId: current.clientSessionId,
        commissionSessionId: target,
        workspace: current.workspace,
        workspacePath: current.workspacePath,
        sandboxPermission: current.sandboxPermission,
        delivery,
        round,
        implementation: current.implementation ?? implementation,
        ...(current.extra === undefined ? {} : { extra: current.extra }),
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
      // A same-round append answers the pending question; it opens no round and
      // leaves acceptance/reportSeq untouched.
      if (!reopening && current.question !== undefined) {
        cache.patch(current.id, { question: undefined })
      }
      commissionOperation.end(cache, current.id, token)
    } catch (error) {
      if (reopening) {
        // Undo the reopen: the new job will never be settled, and the commission
        // keeps the answer it already had. This is a wholesale restore, not a
        // fold: the round never durably opened (no tool result carries it).
        commissionJobs.fail(current.id, `第 ${round} 轮投递失败：${common.errorText(error)}`, round)
        await cache.replace(current.id, current)
      } else {
        commissionOperation.end(cache, current.id, token)
      }
      throw new Error(`会话 ${target} 未收到追加指令：${common.errorText(error)}`)
    }
    return { current, reopening, round, delivery, jobId, fileRecords, fileNote }
  })()

  let observed
  try {
    observed = await observeCommissionSession(target)
  } catch (error) {
    // The message is already delivered. Observation is best effort: report
    // the degraded status instead of telling the caller the append failed
    // and inviting a duplicate delivery.
    observed = undefined
    delivered.fileNote.push(`无法观察 commissionSession 状态：${common.errorText(error)}`)
  }

  // The lease is released before observation, so the agent may already have
  // reported while we waited. Read the cache again: the result describes the
  // commission as it is now, and never writes the delivered round back to
  // in_progress.
  const after = cache.get(record.id)
  const afterRound = Number.isSafeInteger(after?.round) && after.round > 0 ? after.round : delivered.round
  const status = after?.status ?? records.RECORD_STATUS.InProgress
  const notes = [...delivered.fileNote]
  if (afterRound !== delivered.round) {
    notes.push(`投递后委托已进入第 ${afterRound} 轮`)
  } else if (status === records.RECORD_STATUS.Completed || status === records.RECORD_STATUS.Declined) {
    notes.push(`投递后委托已被回报为 ${status}${after?.outcome === undefined ? '' : `（${after.outcome}）`}`)
  }

  const blockRecord = {
    delivered: true,
    running: observed === undefined ? false : observed.running,
    commissionId: record.id,
    title: delivered.current.label ?? record.label,
    status: records.RECORD_STATUS.InProgress,
    clientSessionId: delivered.current.clientSessionId ?? record.clientSessionId,
    sessionId: target,
    workspace: String(delivered.current.workspace ?? record.workspace ?? ''),
    workspacePath: String(delivered.current.workspacePath ?? record.workspacePath ?? ''),
    sandboxPermission: String(delivered.current.sandboxPermission ?? record.sandboxPermission ?? ''),
    round: delivered.round,
    delivery: delivered.delivery,
    ...(delivered.jobId === undefined ? {} : { jobId: delivered.jobId }),
    ...((delivered.current.extra ?? record.extra) === undefined ? {} : { extra: delivered.current.extra ?? record.extra }),
    ...(delivered.fileRecords === undefined ? {} : { files: delivered.fileRecords }),
    ...(notes.length === 0 ? {} : { note: notes.join('；') }),
    implementation: delivered.current.implementation ?? record.implementation ?? implementation ?? 'local',
  }
  const resultRecord = {
    ...blockRecord,
    status,
    round: afterRound,
    acceptance: (after ?? delivered.current).acceptance === 'accepted' ? 'accepted' : 'pending',
    ...((after ?? delivered.current).question === undefined ? {} : { question: (after ?? delivered.current).question }),
    ...(afterRound !== delivered.round && after?.jobId !== undefined ? { jobId: after.jobId } : {}),
  }
  return { pendingBlock: publishRender.publishCommissionBlock(blockRecord), result: clientResult(resultRecord) }
}

export const append = Object.freeze({ appendLocalCommission })
