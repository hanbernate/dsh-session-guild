/**
 * Local implementation of `guild_report`: the agent of a commission published
 * on this node reports back to the local client Session.
 *
 * The report settles the round and its background job: a job-delivered report
 * hands the summary to `job_output`, a prompt-delivered report admits one user
 * message. A file-bearing report posts one message with the attachments and
 * still settles the job with the summary.
 *
 * A report for a remote commission is owned by the remote/guild-server
 * implementation: this function refuses such a record instead of delivering to
 * a client Session that lives on another node.
 * @module dsh-session-guild/lib/local/tools/report
 */

import { files, fileFlow, fileRefs } from '../../shared/files.js'
import { protocol } from '../../shared/protocol.js'
import { records } from '../../shared/records.js'
import { reportHelper } from '../../shared/report-helper.js'
import { signals } from '../../shared/signals.js'
import { common } from '../../shared/common.js'
import { commissionOperation } from '../../runtime/commission-operation.js'

/**
 * @typedef {import('../../../types/domain.js').CommissionRecord} CommissionRecord
 * @typedef {import('../../../types/domain.js').GuildRuntime} GuildRuntime
 * @typedef {import('../../../types/domain.js').ReportArgs} ReportArgs
 * @typedef {import('../../../types/domain.js').ReportReceipt} ReportReceipt
 * @typedef {import('../../../types/domain.js').GuildArtifact} GuildArtifact
 * @typedef {import('../../../types/domain.js').FilePart} FilePart
 * @typedef {import('../../../types/domain.js').FileRef} FileRef
 * @typedef {import('../../../types/domain.js').FileProtocolRegistry} FileProtocolRegistry
 * @typedef {import('../../../types/host.js').ToolExec} ToolExec
 * @typedef {GuildRuntime & {
 *   sessions: {
 *     sessionTitleOf(sessionId: string): Promise<string | undefined>,
 *   },
 *   cache: import('../../runtime/cache.js').CommissionCache,
 *   sessionController?: {
 *     prompt(input: object, signal?: AbortSignal): Promise<unknown>,
 *   },
 *   workingDirectory?: object,
 *   jobs?: object,
 *   attachments?: object,
 *   fs?: object,
 *   fileUploads?: object,
 *   fileProtocols: FileProtocolRegistry,
 *   commissionJobs: {
 *     deliver(commissionId: string, outcome: { status: string, result?: string, detail?: string }, round?: number): string | undefined,
 *   },
 * }} LocalRuntime
 */

/**
 * @param {{
 *   runtime: GuildRuntime,
 *   record: CommissionRecord,
 *   args: ReportArgs,
 *   exec: ToolExec,
 * }} deps
 * @returns {Promise<ReportReceipt>}
 */
async function reportLocalCommission({ runtime, record, args, exec }) {
  const outcome = reportHelper.parseOutcome(args?.outcome)
  const {
    settings,
    sessions,
    cache,
    sessionController,
    workingDirectory,
    jobs,
    attachments,
    fs,
    fileUploads,
    commissionJobs,
    fileProtocols,
  } = /** @type {LocalRuntime} */ (runtime)
  const agent = exec.agent
  const sessionId = agent?.session?.id
  if (sessionId === undefined) throw new Error('guild_report 需要 Agent 支持的会话')
  const summary = String(args?.summary ?? '').trim()
  if (summary.length === 0) throw new Error('summary 不能为空')
  const declinedExtras = outcome === 'declined' ? reportHelper.declinedExtras(args) : {}
  // Snapshot the round/lease before any await: a report belongs to the round
  // whose delivered commission block it saw, not to a round opened while its
  // artifacts and files were being inspected.
  const snapshotRound = Number(record.round) || 1
  const snapshotPending = commissionOperation.of(record)?.kind === commissionOperation.COMMISSION_OPERATION.Append

  /** @type {Array<{ path: string, description?: string }>} */
  const requestedArtifacts = outcome !== 'completed'
    ? []
    : reportHelper.resolveArtifactRequests(
        protocol.normalizeArtifactRequests(args?.artifacts, settings.receiver?.maxArtifacts ?? 50),
        agent,
        workingDirectory,
      )
  /** @type {string[]} */
  const notes = []
  if (outcome !== 'completed' && Array.isArray(args?.artifacts) && args.artifacts.length > 0) {
    notes.push(`${outcome} 回报不记录 artifacts`)
  }
  if (outcome !== 'completed' && Array.isArray(args?.files) && args.files.length > 0) {
    notes.push(`${outcome} 回报不传输 files`)
  }
  // `files` is explicit here (no auto-forward): the agent names the
  // files it produced, not the files the commission arrived with.
  const fileSources = outcome !== 'completed'
    ? []
    : (await files.resolveSources({
        attachments,
        fs,
        session: agent.session,
        files: [
          ...(Array.isArray(args?.files) ? args.files : []),
          ...requestedArtifacts.map(artifact => artifact.path),
        ],
        limits: files.fileLimitsOf(settings.receiver),
        label: 'files',
      })).sources

  // Re-read and claim synchronously: no append/report can interleave between
  // this validation and the claim, and a conflicting operation is refused
  // instead of waiting. From here on the lease keeps other operations out
  // until the final state patch clears it (or `finally` releases it).
  const current = cache.get(record.id)
  if (current === undefined) throw new Error('本委托已不在缓存中，无法回报')
  const currentRound = Number(current.round) || 1
  const operation = commissionOperation.of(current)
  if (currentRound !== snapshotRound) {
    throw new Error(
      `委托 ${current.id} 已进入第 ${currentRound} 轮；本次回报针对第 ${snapshotRound} 轮，未生效。`
      + `请针对当前第 ${currentRound} 轮重新回报`,
    )
  }
  if (operation !== undefined) {
    throw new Error(
      operation.kind === commissionOperation.COMMISSION_OPERATION.Append
        ? `委托 ${current.id} 第 ${currentRound} 轮的新追加消息正在投递中；本次回报未生效，请稍后重试`
        : `委托 ${current.id} 正有另一次回报在处理中；本次回报未生效，请稍后重试`,
    )
  }
  if (snapshotPending) {
    throw new Error(
      `委托 ${current.id} 第 ${currentRound} 轮的新追加消息尚未投递完成；本次回报未生效，请等追加投递完成后再回报`,
    )
  }
  if (current.status === records.RECORD_STATUS.Completed || current.status === records.RECORD_STATUS.Declined) {
    throw new Error('本委托的这一轮已经回报过；commissionClient 必须先调用 guild_append 开启下一轮，才能再次回报')
  }
  if (outcome === 'accepted' && current.acceptance === 'accepted') {
    throw new Error('本轮委托已经 accepted 过；accepted 每轮最多一次')
  }
  if (outcome === 'ask' && current.question !== undefined && current.question !== null) {
    throw new Error('本轮已有一个待回答问题；请等待 commissionClient 用 guild_append 回答后再问下一个')
  }
  record = current
  const round = Number(record.round) || 1
  const token = commissionOperation.begin(
    cache,
    record.id,
    { kind: commissionOperation.COMMISSION_OPERATION.Report, round },
  )
  try {
  const reportSeq = reportHelper.nextReportSeq(record)
  /** @type {FilePart[]} */
  let fileParts = []
  /** @type {FileRef[] | undefined} */
  let fileMetadata
  /** @type {string | undefined} */
  let fileNote

  if (fileSources.length > 0) {
    try {
      const refs = await fileFlow.exportFilesWithProtocol({
        protocols: fileProtocols,
        protocol: fileRefs.FILE_PROTOCOL.local,
        sources: fileSources,
        signal: signals.commitSignal(),
      })
      fileMetadata = /** @type {FileRef[]} */ (refs)
      const staged = await fileFlow.stageFileRefs({
        protocols: fileProtocols,
        fileUploads,
        attachments,
        fs,
        sessionId: record.clientSessionId,
        files: refs,
        request: { sameNode: true },
        signal: signals.commitSignal(),
        limits: files.fileLimitsOf(settings.receiver),
      })
      if (staged === undefined) {
        fileNote = '宿主没有 fileUploads 服务，文件按本机路径记录'
        notes.push(fileNote)
      } else {
        fileParts = /** @type {FilePart[]} */ (staged.parts)
        fileMetadata = /** @type {FileRef[]} */ (staged.files)
      }
    } catch (error) {
      fileNote = `文件未作为附件投递：${common.errorText(error)}`
      notes.push(fileNote)
    }
  }

  /** @type {GuildArtifact[]} */
  const artifacts = fileMetadata === undefined
    ? []
    : reportHelper.linkArtifacts(requestedArtifacts, fileSources)
  if (requestedArtifacts.length > 0 && artifacts.length !== requestedArtifacts.length) {
    notes.push('部分产物没有文件引用，未记录为 artifacts')
  }

  const delivery = record.delivery === 'job' ? 'job' : 'prompt'

  if (outcome === 'ask' || outcome === 'accepted') {
    const service = sessionController
    if (service === undefined) throw new Error(`sessionController 未挂载，无法投递 ${outcome} 回报事件`)
    const askedAt = Date.now()
    await service.prompt({
      sessionId: record.clientSessionId,
      requestId: records.reportEventRpcId(record.id, round, reportSeq),
      mode: 'queue',
      content: [
        {
          type: 'text',
          text: `[guild report #${record.id} ${outcome} round=${round} from=${record.workspace || 'commissionSession'} session=${String(sessionId)}]\n`
            + (outcome === 'ask' ? `待回答问题：${summary}` : `已接受本轮委托：${summary}`),
        },
        records.recordBlock(records.recordOf({
          kind: records.RECORD_KIND.Report,
          commissionId: record.id,
          commissionSessionId: String(sessionId),
          to: record.clientSessionId,
          round,
          reportSeq,
          outcome,
          summary,
          ...(outcome === 'ask' ? { askedAt } : {}),
          ...(record.implementation === undefined ? {} : { implementation: record.implementation }),
          ...(notes.length === 0 ? {} : { extra: { note: notes.join('；') } }),
        })),
      ],
    }, signals.commitSignal())
    await cache.patch(record.id, {
      reportSeq,
      ...(outcome === 'accepted'
        ? { acceptance: 'accepted' }
        : {
            acceptance: record.acceptance === 'accepted' ? 'accepted' : 'pending',
            question: reportHelper.questionFor(summary, askedAt),
          }),
      ...(notes.length === 0 ? {} : { note: notes.join('；') }),
      operation: undefined,
    })
    return {
      delivered: true,
      delivery,
      settled: false,
      to: record.clientSessionId,
      commissionId: record.id,
      round,
      reportSeq,
      outcome,
      note: [
        outcome === 'ask'
          ? '问题已通过消息投递到 commissionClient 会话；回答请用 guild_append，不新开轮次'
          : '已接受状态已通过消息投递到 commissionClient 会话',
        ...notes,
      ].join('；'),
    }
  }

  if (outcome === 'declined') {
    const feedback = [
      declinedExtras.suggestedWorkspace === undefined ? undefined : `建议改投工作区：${declinedExtras.suggestedWorkspace}`,
      declinedExtras.workspaceDescriptionUpdatedAt === undefined
        ? undefined
        : `接收端已更新工作区描述（descriptionUpdatedAt=${declinedExtras.workspaceDescriptionUpdatedAt}）；请重新调用 guild_list_workspaces`,
    ].filter(value => value !== undefined)
    const note = [`已拒绝：${summary}`, ...feedback].join('；')
    if (delivery === 'prompt') {
      const service = sessionController
      if (service === undefined) throw new Error('sessionController 未挂载，无法投递拒绝结果')
      await service.prompt({
        sessionId: record.clientSessionId,
        requestId: records.reportRpcId(record.id, round),
        mode: 'queue',
        content: [
          {
            type: 'text',
            text: `[guild report #${record.id} declined from=${record.workspace || 'commissionSession'} session=${String(sessionId)}]\n${summary}`
              + (feedback.length === 0 ? '' : `\n${feedback.join('\n')}`),
          },
          records.recordBlock(records.recordOf({
            kind: records.RECORD_KIND.Report,
            commissionId: record.id,
            commissionSessionId: String(sessionId),
            to: record.clientSessionId,
            round,
            reportSeq,
            outcome: 'declined',
            summary,
            ...declinedExtras,
          })),
        ],
      }, signals.commitSignal())
      await cache.patch(record.id, {
        status: records.RECORD_STATUS.Declined,
        outcome,
        round,
        reportSeq,
        summary,
        note,
        question: undefined,
        ...declinedExtras,
        reportedAt: Date.now(),
        operation: undefined,
      })
      return {
        delivered: true,
        delivery,
        settled: false,
        to: record.clientSessionId,
        commissionId: record.id,
        round,
        reportSeq,
        outcome,
        ...declinedExtras,
        note,
      }
    }
    const jobId = commissionJobs.deliver(record.id, {
      status: 'failed',
      detail: `由 ${String(sessionId)} 拒绝：${summary}`,
    }, round)
    await cache.patch(record.id, {
      status: records.RECORD_STATUS.Declined,
      outcome,
      round,
      reportSeq,
      summary,
      note,
      question: undefined,
      ...declinedExtras,
      reportedAt: Date.now(),
      operation: undefined,
    })
    const settled = jobId !== undefined
    return {
      delivered: settled,
      delivery,
      settled,
      to: record.clientSessionId,
      commissionId: record.id,
      round,
      reportSeq,
      outcome,
      ...declinedExtras,
      ...(jobId === undefined ? {} : { jobId }),
      note: note + (settled ? '' : `（${reportHelper.settlementNote(jobs, record) ?? '没有活跃的结算句柄'}）`),
    }
  }

  if (delivery === 'prompt') {
    const service = sessionController
    if (service === undefined) throw new Error('sessionController 未挂载，无法投递回报')
    const agentTitle = await sessions.sessionTitleOf(String(sessionId))
    // Plain text on purpose: `dsh-session:` is the Host's *reference* form,
    // not a link. A raw id fails the receiving turn's parse
    // (`invalid session reference URI`), and a canonical URI makes the Host
    // re-inject the agent's whole surface into every later client turn.
    const label = record.workspace === undefined || record.workspace === '' ? 'commissionSession' : `${record.workspace}`
    const fileLines = fileSources.length === 0
      ? []
      : fileParts.length > 0
        ? ['', `回传文件：${files.filesSummary(fileMetadata)}（见消息附件）`]
        : files.fallbackFileLines({ attachments, sources: fileSources, reason: fileNote ?? '未知原因' })
    const text = [
      `[guild report #${record.id} from=${label} session=${String(sessionId)}]`,
      agentTitle === undefined ? '' : `会话：${agentTitle}`,
      '',
      summary,
      ...reportHelper.artifactsText(artifacts, fileMetadata),
      ...fileLines,
    ].filter(line => line !== '').join('\n')
    // Deliver first: admission lands durably in the client inbox, so a
    // later commission-state write failure cannot swallow the summary.
    await service.prompt({
      sessionId: record.clientSessionId,
      requestId: records.reportRpcId(record.id, round),
      mode: 'queue',
      content: [
        { type: 'text', text },
        ...fileParts,
        records.recordBlock(records.recordOf({
          kind: records.RECORD_KIND.Report,
          commissionId: record.id,
          commissionSessionId: sessionId,
          to: record.clientSessionId,
          round,
          reportSeq,
          outcome: 'completed',
          summary,
          ...(artifacts.length === 0 ? {} : { artifacts }),
          ...(fileMetadata === undefined ? {} : { files: fileMetadata }),
        })),
      ],
    }, signals.commitSignal())
    await cache.patch(record.id, {
      status: records.RECORD_STATUS.Completed,
      outcome: 'completed',
      round,
      reportSeq,
      summary,
      artifacts: artifacts.length === 0 ? undefined : artifacts,
      ...(fileMetadata === undefined ? {} : { files: fileMetadata }),
      question: undefined,
      suggestedWorkspace: undefined,
      workspaceDescriptionUpdatedAt: undefined,
      reportedAt: Date.now(),
      operation: undefined,
    })
    return {
      delivered: true,
      delivery,
      settled: false,
      to: record.clientSessionId,
      commissionId: record.id,
      round,
      reportSeq,
      outcome: 'completed',
      ...(artifacts.length === 0 ? {} : { artifacts }),
      ...(fileMetadata === undefined ? {} : { files: fileMetadata }),
      ...(notes.length === 0 ? {} : { note: notes.join(';') }),
    }
  }

  // Files cannot ride a job result (it is a string). A file-bearing report
  // therefore posts one message with the files and the durable block; the
  // job still carries the summary. This is the only case where job delivery
  // opens a turn on the client, and it happens before settlement so a
  // failed admission leaves the report retryable.
  if (fileParts.length > 0) {
    const service = sessionController
    if (service === undefined) throw new Error('sessionController 未挂载，无法投递回报文件')
    await service.prompt({
      sessionId: record.clientSessionId,
      requestId: `${records.reportRpcId(record.id, round)}:files`,
      mode: 'queue',
      content: [
        {
          type: 'text',
          text: [
            `[guild report #${record.id} round=${round} 回传 ${fileMetadata.length} 个文件]`,
            summary,
            `文件：${files.filesSummary(fileMetadata)}（见消息附件）。`,
          ].join('\n'),
        },
        ...fileParts,
        records.recordBlock(records.recordOf({
          kind: records.RECORD_KIND.Report,
          commissionId: record.id,
          commissionSessionId: sessionId,
          to: record.clientSessionId,
          round,
          reportSeq,
          outcome: 'completed',
          summary,
          ...(artifacts.length === 0 ? {} : { artifacts }),
          ...(fileMetadata === undefined ? {} : { files: fileMetadata }),
        })),
      ],
    }, signals.commitSignal())
  }

  // The job result is the delivery: `job_output` hands it out once, and a
  // live waiter suppresses the completion notice entirely.
  const resultText = fileParts.length === 0
    ? summary
    : `${summary}\n\n（${files.filesSummary(fileMetadata)} 已作为附件投递到本会话，见该消息。）`
  const jobId = commissionJobs.deliver(record.id, {
    status: 'completed',
    result: resultText,
    detail: `由 ${String(sessionId)} 回报`,
  }, round)
  await cache.patch(record.id, {
    status: records.RECORD_STATUS.Completed,
    outcome: 'completed',
    round,
    reportSeq,
    summary,
    artifacts: artifacts.length === 0 ? undefined : artifacts,
    ...(fileMetadata === undefined ? {} : { files: fileMetadata }),
    question: undefined,
    suggestedWorkspace: undefined,
    workspaceDescriptionUpdatedAt: undefined,
    reportedAt: Date.now(),
    operation: undefined,
  })
  const settled = jobId !== undefined
  const note = settled ? undefined : reportHelper.settlementNote(jobs, record)
  const combinedNote = [note, ...notes].filter(value => typeof value === 'string' && value !== '').join(';')
  return {
    delivered: settled,
    delivery,
    settled,
    to: record.clientSessionId,
    commissionId: record.id,
    round,
    reportSeq,
    outcome: 'completed',
    ...(artifacts.length === 0 ? {} : { artifacts }),
    ...(fileMetadata === undefined ? {} : { files: fileMetadata }),
    ...(jobId === undefined ? {} : { jobId }),
    ...(combinedNote === '' ? {} : { note: combinedNote }),
  }
  } finally {
    // Success paths clear the lease together with their final state patch;
    // this releases it when delivery failed before that patch.
    commissionOperation.end(cache, record.id, token)
  }
}

export const report = Object.freeze({ reportLocalCommission })
