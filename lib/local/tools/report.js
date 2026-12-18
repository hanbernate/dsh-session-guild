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

import { files } from '../../shared/files.js'
import { fileFlow } from '../../shared/file-flow.js'
import { fileRefs } from '../../shared/file-refs.js'
import { protocol } from '../../shared/protocol.js'
import { records } from '../../shared/records.js'
import { reportCommon } from '../../shared/report-common.js'
import { signals } from '../../shared/signals.js'

/**
 * @param {{
 *   runtime: object,
 *   record: object,
 *   args: object,
 *   exec: { agent?: object },
 * }} deps
 */
async function reportLocalCommission({ runtime, record, args, exec }) {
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
  } = runtime
  const agent = exec.agent
  const sessionId = agent?.session?.id
  if (sessionId === undefined) throw new Error('guild_report 需要 Agent 支持的会话')
  if (record.remote !== undefined) {
    throw new Error('reportLocalCommission 只处理本地委托；远端 commissionAgent 的回报必须经由节点实现')
  }
  const summary = String(args?.summary ?? '').trim()
  if (summary.length === 0) throw new Error('summary 不能为空')
  const outcome = args?.outcome === 'declined' ? 'declined' : 'completed'
  const round = Number(record.round) || 1

  const artifacts = outcome === 'declined'
    ? []
    : await reportCommon.inspectArtifacts(
        protocol.normalizeArtifacts(args?.artifacts, settings.receiver?.maxArtifacts ?? 50),
        agent,
        workingDirectory,
      )
  const notes = []
  if (outcome === 'declined' && Array.isArray(args?.artifacts) && args.artifacts.length > 0) {
    notes.push('declined 回报不记录 artifacts')
  }
  if (outcome === 'declined' && Array.isArray(args?.files) && args.files.length > 0) {
    notes.push('declined 回报不传输 files')
  }
  // `files` is explicit here (no auto-forward): the agent names the
  // files it produced, not the files the commission arrived with.
  const fileSources = outcome === 'declined'
    ? []
    : (await files.resolveSources({
        attachments,
        fs,
        session: agent.session,
        files: args?.files ?? [],
        limits: files.fileLimitsOf(settings.receiver),
        label: 'files',
      })).sources
  let fileParts = []
  let fileMetadata
  let fileNote

  if (fileSources.length > 0) {
    try {
      const refs = await fileFlow.exportFilesWithProtocol({
        protocols: fileProtocols,
        protocol: fileRefs.FILE_PROTOCOL.local,
        sources: fileSources,
        signal: signals.commitSignal(),
      })
      fileMetadata = refs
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
        fileParts = staged.parts
        fileMetadata = staged.files
      }
    } catch (error) {
      fileNote = `文件未作为附件投递：${String(error?.message ?? error)}`
      notes.push(fileNote)
    }
  }

  const delivery = record.delivery === 'job' ? 'job' : 'prompt'

  if (outcome === 'declined') {
    const note = `已拒绝：${summary}`
    if (delivery === 'prompt') {
      const service = sessionController
      if (service === undefined) throw new Error('sessionController 未挂载，无法投递拒绝结果')
      await service.prompt({
        sessionId: record.clientSessionId,
        requestId: records.reportRpcId(record.id, round),
        mode: 'queue',
        content: [
          { type: 'text', text: `[guild report #${record.id} declined from=${record.workspace || 'commissionSession'} session=${String(sessionId)}]\n${summary}` },
          records.recordBlock(records.recordOf({
            kind: records.RECORD_KIND.Report,
            commissionId: record.id,
            commissionSessionId: String(sessionId),
            to: record.clientSessionId,
            round,
            outcome: 'declined',
            summary,
          })),
        ],
      }, signals.commitSignal())
      await cache.patch(record.id, { status: records.RECORD_STATUS.Declined, outcome, round, summary, note, reportedAt: Date.now() })
      return { delivered: true, delivery, settled: false, to: record.clientSessionId, commissionId: record.id, round, outcome, note }
    }
    const jobId = commissionJobs.deliver(record.id, {
      status: 'failed',
      detail: `由 ${String(sessionId)} 拒绝：${summary}`,
    }, round)
    await cache.patch(record.id, { status: records.RECORD_STATUS.Declined, outcome, round, summary, note, reportedAt: Date.now() })
    const settled = jobId !== undefined
    return {
      delivered: settled,
      delivery,
      settled,
      to: record.clientSessionId,
      commissionId: record.id,
      round,
      outcome,
      ...(jobId === undefined ? {} : { jobId }),
      note: note + (settled ? '' : `（${reportCommon.settlementNote(jobs, record) ?? '没有活跃的结算句柄'}）`),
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
      ...reportCommon.artifactsText(artifacts, record.remote !== undefined),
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
      summary,
      artifacts: artifacts.length === 0 ? undefined : artifacts,
      ...(fileMetadata === undefined ? {} : { files: fileMetadata }),
      reportedAt: Date.now(),
    })
    return {
      delivered: true,
      delivery,
      settled: false,
      to: record.clientSessionId,
      commissionId: record.id,
      round,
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
    summary,
    artifacts: artifacts.length === 0 ? undefined : artifacts,
    ...(fileMetadata === undefined ? {} : { files: fileMetadata }),
    reportedAt: Date.now(),
  })
  const settled = jobId !== undefined
  const note = settled ? undefined : reportCommon.settlementNote(jobs, record)
  const combinedNote = [note, ...notes].filter(value => typeof value === 'string' && value !== '').join(';')
  return {
    delivered: settled,
    delivery,
    settled,
    to: record.clientSessionId,
    commissionId: record.id,
    round,
    outcome: 'completed',
    ...(artifacts.length === 0 ? {} : { artifacts }),
    ...(fileMetadata === undefined ? {} : { files: fileMetadata }),
    ...(jobId === undefined ? {} : { jobId }),
    ...(combinedNote === '' ? {} : { note: combinedNote }),
  }
}

export const report = Object.freeze({ reportLocalCommission })
