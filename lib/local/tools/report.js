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

import { fallbackFileLines, fileLimitsOf, filesSummary, resolveSources, stageSources } from '../../shared/files.js'
import { normalizeArtifacts } from '../../shared/protocol.js'
import { reportRecord, recordBlock, reportRpcId } from '../../shared/records.js'
import { artifactsText, inspectArtifacts, settlementNote } from '../../shared/report-common.js'
import { commitSignal } from '../../shared/signals.js'

/**
 * @param {{
 *   runtime: object,
 *   record: object,
 *   args: object,
 *   exec: { agent?: object },
 * }} deps
 */
export async function reportLocalQuest({ runtime, record, args, exec }) {
  const { settings, sessions, cache, host, commissionJobs } = runtime
  const agent = exec.agent
  const sessionId = agent?.session?.id
  if (sessionId === undefined) throw new Error('guild_report requires an Agent-backed session')
  if (record.remote !== undefined) {
    throw new Error('reportLocalQuest only handles local commissions; a remote agent report must go through its peer implementation')
  }
  const summary = String(args?.summary ?? '').trim()
  if (summary.length === 0) throw new Error('summary must not be empty')
  const outcome = args?.outcome === 'declined' ? 'declined' : 'completed'
  const round = Number(record.round) || 1

  const artifacts = outcome === 'declined'
    ? []
    : await inspectArtifacts(
        normalizeArtifacts(args?.artifacts, settings.receiver?.maxArtifacts ?? 50),
        agent,
        host,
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
    : (await resolveSources({
        host,
        session: agent.session,
        files: args?.files ?? [],
        limits: fileLimitsOf(settings.receiver),
        label: 'files',
      })).sources
  let fileParts = []
  let fileMetadata
  let fileNote

  if (fileSources.length > 0) {
    try {
      const staged = await stageSources({
        host,
        sessionId: record.clientSessionId,
        sources: fileSources,
        signal: commitSignal(),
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
      const service = host.controller()
      if (service === undefined) throw new Error('sessionController is not mounted, so the decline cannot be delivered')
      await service.prompt({
        sessionId: record.clientSessionId,
        requestId: reportRpcId(record.id, round),
        mode: 'queue',
        content: [
          { type: 'text', text: `[guild report #${record.id} declined from=${record.workspace || 'commissionSession'} session=${String(sessionId)}]\n${summary}` },
          recordBlock(reportRecord({
            commissionId: record.id,
            commissionSessionId: String(sessionId),
            to: record.clientSessionId,
            round,
            outcome: 'declined',
            summary,
          })),
        ],
      }, commitSignal())
      await cache.patch(record.id, { status: 'declined', outcome, round, summary, note, reportedAt: Date.now() })
      return { delivered: true, delivery, settled: false, to: record.clientSessionId, commissionId: record.id, round, outcome, note }
    }
    const jobId = commissionJobs.deliver(record.id, {
      status: 'failed',
      detail: `declined by ${String(sessionId)}: ${summary}`,
    }, round)
    await cache.patch(record.id, { status: 'declined', outcome, round, summary, note, reportedAt: Date.now() })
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
      note: note + (settled ? '' : `（${settlementNote(host, record) ?? '没有活跃的结算句柄'}）`),
    }
  }

  if (delivery === 'prompt') {
    const service = host.controller()
    if (service === undefined) throw new Error('sessionController is not mounted, so the report cannot be delivered')
    const agentTitle = await sessions.sessionTitleOf(String(sessionId))
    // Plain text on purpose: `dsh-session:` is the Host's *reference* form,
    // not a link. A raw id fails the receiving turn's parse
    // (`invalid session reference URI`), and a canonical URI makes the Host
    // re-inject the agent's whole surface into every later client turn.
    const label = record.workspace === undefined || record.workspace === '' ? 'commissionSession' : `${record.workspace}`
    const fileLines = fileMetadata === undefined
      ? (fileSources.length === 0 ? [] : fallbackFileLines({ host, sources: fileSources, reason: fileNote ?? '未知原因' }))
      : ['', `回传文件：${filesSummary(fileMetadata)}（见消息附件）`]
    const text = [
      `[guild report #${record.id} from=${label} session=${String(sessionId)}]`,
      agentTitle === undefined ? '' : `会话：${agentTitle}`,
      '',
      summary,
      ...artifactsText(artifacts, record.remote !== undefined),
      ...fileLines,
    ].filter(line => line !== '').join('\n')
    // Deliver first: admission lands durably in the client inbox, so a
    // later commission-state write failure cannot swallow the summary.
    await service.prompt({
      sessionId: record.clientSessionId,
      requestId: reportRpcId(record.id, round),
      mode: 'queue',
      content: [
        { type: 'text', text },
        ...fileParts,
        recordBlock(reportRecord({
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
    }, commitSignal())
    await cache.patch(record.id, {
      status: 'completed',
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
    const service = host.controller()
    if (service === undefined) throw new Error('sessionController is not mounted, so the report files cannot be delivered')
    await service.prompt({
      sessionId: record.clientSessionId,
      requestId: `${reportRpcId(record.id, round)}:files`,
      mode: 'queue',
      content: [
        {
          type: 'text',
          text: [
            `[guild report #${record.id} round=${round} 回传 ${fileMetadata.length} 个文件]`,
            summary,
            `文件：${filesSummary(fileMetadata)}（见消息附件）。`,
          ].join('\n'),
        },
        ...fileParts,
        recordBlock(reportRecord({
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
    }, commitSignal())
  }

  // The job result is the delivery: `job_output` hands it out once, and a
  // live waiter suppresses the completion notice entirely.
  const resultText = fileMetadata === undefined
    ? summary
    : `${summary}\n\n（${filesSummary(fileMetadata)} 已作为附件投递到本会话，见该消息。）`
  const jobId = commissionJobs.deliver(record.id, {
    status: 'completed',
    result: resultText,
    detail: `reported by ${String(sessionId)}`,
  }, round)
  await cache.patch(record.id, {
    status: 'completed',
    outcome: 'completed',
    round,
    summary,
    artifacts: artifacts.length === 0 ? undefined : artifacts,
    ...(fileMetadata === undefined ? {} : { files: fileMetadata }),
    reportedAt: Date.now(),
  })
  const settled = jobId !== undefined
  const note = settled ? undefined : settlementNote(host, record)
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
