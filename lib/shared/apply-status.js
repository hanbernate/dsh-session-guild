/**
 * Apply one remote node status/event to the publisher's cache and report job.
 *
 * Both the event stream and the on-demand `guild_collect` reconciliation call
 * this module, so a report that arrived while the link was down behaves
 * exactly like one that arrived on the stream. Each terminal state has its own
 * handler and the entry function dispatches on the normalized outcome.
 *
 * The report wording belongs to the implementation that handled the commission
 * and travels in its opaque `extra.report` extension: `{ round, result }`. This
 * module never composes the remote-node/artifact wording itself; it uses that
 * extension when present and keeps attachment-delivery facts (which only the
 * publisher can know) as a local suffix.
 *
 * A completed report settles the client's `guild-commission` job; a declined
 * commission settles it as failed with the receiver's reason. A transient
 * in-progress observation never changes the commission state — offline is not
 * failure.
 * @module dsh-session-guild/lib/shared/apply-status
 */

import { access } from './access.js'
import { files as sharedFiles, fileFlow } from './files.js'
import { records, recordExtra } from './records.js'
import { remoteHelper } from './remote-helper.js'
import { reportHelper } from './report-helper.js'
import { signals } from './signals.js'
import { statusPolicy } from './status-policy.js'
import { protocol } from './protocol.js'
import { common } from './common.js'

/** @typedef {import('../../types/domain.js').CommissionRecord} CommissionRecord */
/** @typedef {import('../../types/domain.js').FileRef} FileRef */
/** @typedef {import('../../types/domain.js').GuildArtifact} GuildArtifact */
/** @typedef {import('../../types/domain.js').RemoteStatusPayload} RemoteStatusPayload */
/** @typedef {import('../../types/domain.js').RemoteRuntime} RemoteRuntime */
/** @typedef {import('../../types/host.js').SessionControllerService} SessionControllerService */
/** @typedef {import('../../types/host.js').FileUploadsService} FileUploadsService */
/** @typedef {import('../../types/host.js').AttachmentsService} AttachmentsService */
/** @typedef {import('../../types/host.js').FsService} FsService */
/** @typedef {import('./status-policy.js').StatusPolicy} StatusPolicy */
/** @typedef {import('./status-policy.js').StatusPolicyNode} StatusPolicyNode */
/** @typedef {{ group?: string, access?: string, [key: string]: unknown }} AclFields */
/** @typedef {{ maxFileBytes: number, maxFilesPerSet: number, maxFileSetBytes: number, maxArtifacts?: number }} ApplyFileLimits */
/** @typedef {{ deliver(id: string, outcome: Record<string, unknown>, round?: number): unknown }} CommissionJobsLike */
/** @typedef {{ get(id: string): CommissionRecord | undefined, patch(id: string, changes: Record<string, unknown>): unknown, [key: string]: unknown }} CommissionCache */

/**
 * Join a base report text with publisher-local notes.
 * @param {string} base - base report text.
 * @param {string[]} notes - publisher-local notes.
 * @returns {string}
 */
function joinResult(base, notes) {
  return [base, ...notes]
    .filter(value => typeof value === 'string' && value !== '')
    .join('\n')
}

/**
 * Compatibility text used only when an older node/server supplies no
 * implementation report result. It deliberately stays neutral: the decorated
 * wording comes from `extra.report`.
 * @param {string} summary - receiver summary.
 * @param {GuildArtifact[]} artifacts - normalized artifacts.
 * @returns {string} fallback report text.
 */
function fallbackReportResult(summary, artifacts) {
  const lines = []
  if (summary !== '') lines.push(summary)
  if (artifacts.length > 0) {
    if (lines.length > 0) lines.push('')
    lines.push('交付产物：')
    for (const artifact of artifacts) lines.push(`- ${artifact.artifactLine}`)
  }
  if (lines.length === 0) lines.push('远端报告已完成。')
  return lines.join('\n')
}

/**
 * Observe flags carried by a status/event payload.
 * @param {RemoteStatusPayload | undefined} status - status payload.
 * @returns {RemoteRuntime}
 */
function runtimeOfStatus(status) {
  return {
    running: status?.running === true,
    active: status?.active === true,
    archived: status?.archived === true,
    checkedAt: Date.now(),
  }
}

/**
 * Normalize a status payload's terminal outcome, or undefined for observations.
 * @param {RemoteStatusPayload | undefined} status - status payload.
 * @returns {'declined' | 'completed' | undefined}
 */
function outcomeOf(status) {
  if (status?.status === records.RECORD_STATUS.Declined || status?.outcome === 'declined') return 'declined'
  if (status?.status === records.RECORD_STATUS.Completed || status?.outcome === 'completed') return 'completed'
  return undefined
}

/**
 * Pull a remote report's files through their protocol locations and attach
 * them to the client session.
 *
 * Each file reference carries one location; the protocol registry resolves it
 * (direct commission blob, Guild Server cache, or a registered custom protocol) and
 * the staging helper verifies the receiver's limits. The message uses a
 * deterministic request id so a retry is idempotent. The delivered-files note
 * is publisher-local: only this side knows that the bytes reached the session.
 * @param {{
 *   node: StatusPolicyNode,
 *   record: CommissionRecord,
 *   files: FileRef[],
 *   controller?: SessionControllerService,
 *   fileUploads?: FileUploadsService,
 *   attachments?: AttachmentsService,
 *   fs?: FsService,
 *   protocols: object,
 *   round: number,
 *   summary: string,
 *   limits: ApplyFileLimits,
 *   baseResult: string,
 *   extra: Record<string, unknown>,
 *   policy: StatusPolicy,
 * }} deps
 * @returns {Promise<{ files: FileRef[], note?: string, result?: string }>}
 */
async function deliverRemoteFiles({
  node,
  record,
  files,
  controller,
  fileUploads,
  attachments,
  fs,
  protocols,
  round,
  summary,
  limits,
  baseResult,
  extra,
  policy,
}) {
  const staged = await fileFlow.stageFileRefs({
    protocols,
    fileUploads,
    attachments,
    fs,
    sessionId: record.clientSessionId,
    files,
    request: {
      peerId: node.id,
      commissionId: String(record.id),
      ...policy.fileRequest({ node, record, round }),
      sameNode: false,
      limits,
    },
    signal: signals.commitSignal(),
    limits,
  })
  if (staged === undefined) {
    return { files: [], note: '宿主没有 fileUploads，文件未附加到客户端会话' }
  }
  if (controller === undefined || typeof controller.prompt !== 'function') {
    return { files: [], note: 'sessionController 不可用，文件未附加到客户端会话' }
  }
  const deliveredNote = `回传文件：${staged.files.map(file => file.name).join('、')}（已作为附件投递到本会话，见该消息）。`
  const result = joinResult(baseResult, [deliveredNote])
  const reportExtra = reportHelper.withReport({ extra }, { round, result })
  await controller.prompt({
    sessionId: record.clientSessionId,
    requestId: `${records.reportRpcId(record.id, round)}:files`,
    mode: 'queue',
    content: [
      {
        type: 'text',
        text: `[guild report #${record.id} round=${round} 回传 ${files.length} 个文件]\n来自远端节点「${node.name}」的文件（只读副本）：${sharedFiles.filesSummary(staged.files)}。`,
      },
      ...staged.parts,
      records.recordBlock(records.recordOf({
        kind: records.RECORD_KIND.Report,
        commissionId: record.id,
        commissionSessionId: record.commissionSessionId,
        to: record.clientSessionId,
        round,
        outcome: 'completed',
        ...(summary === '' ? {} : { summary }),
        files: staged.files,
        ...(record.implementation === undefined ? {} : { implementation: record.implementation }),
        extra: reportExtra,
      })),
    ],
  }, signals.commitSignal())
  return { files: staged.files, result }
}

/**
 * Non-terminal observation: only runtime facts change. Offline is not failure.
 * @param {{
 *   cache: CommissionCache,
 *   record: CommissionRecord,
 *   status: RemoteStatusPayload,
 *   acl: AclFields,
 * }} deps
 * @returns {false} no terminal state was applied.
 */
function applyObservation({ cache, record, status, acl }) {
  const current = cache.get(record.id) ?? record
  cache.patch(record.id, {
    extra: recordExtra.merge(current, {
      ...acl,
      runtime: runtimeOfStatus(status),
    }),
  })
  return false
}

/**
 * Completed report: persist the report, deliver files when present, settle the
 * job with the implementation's result plus publisher-local notes.
 * @param {{
 *   cache: CommissionCache,
 *   commissionJobs: CommissionJobsLike,
 *   node: StatusPolicyNode,
 *   record: CommissionRecord,
 *   status: RemoteStatusPayload,
 *   acl: AclFields,
 *   round: number,
 *   controller?: SessionControllerService,
 *   fileUploads?: FileUploadsService,
 *   attachments?: AttachmentsService,
 *   fs?: FsService,
 *   protocols?: object,
 *   limits?: ApplyFileLimits,
 *   policy: StatusPolicy,
 * }} deps
 * @returns {Promise<true>} a terminal state was applied.
 */
async function applyCompleted({
  cache,
  commissionJobs,
  node,
  record,
  status,
  acl,
  round,
  controller,
  fileUploads,
  attachments,
  fs,
  protocols,
  limits,
  policy,
}) {
  const current = cache.get(record.id) ?? record
  const summary = typeof status?.summary === 'string' ? status.summary : ''
  const effectiveLimits = {
    ...sharedFiles.fileLimitsOf(limits),
    maxArtifacts: limits?.maxArtifacts ?? 50,
  }
  const artifacts = protocol.normalizeArtifacts(status.artifacts, effectiveLimits.maxArtifacts ?? 50)
  // Some implementations reach this point with file locations that later
  // reconciliation responses omit; their policy may keep those descriptors on
  // the record until delivery settles.
  const reportedFiles = protocol.normalizeFiles(status.files, effectiveLimits.maxFilesPerSet + 1)
  const rememberedFiles = policy.rememberedFiles({ record, round })
  const files = reportedFiles.length === 0 && rememberedFiles.length > 0
    ? rememberedFiles
    : reportedFiles
  if (reportedFiles.length > 0) policy.rememberFiles({ cache, record, files: reportedFiles, round })

  const baseResult = reportHelper.reportResultFor(status, round)
    ?? reportHelper.reportResultFor(record, round)
    ?? fallbackReportResult(summary, artifacts)
  const baseExtra = recordExtra.merge(current, {
    ...acl,
    report: { round, result: baseResult },
    runtime: runtimeOfStatus(status),
  })

  /** @type {FileRef[]} */
  let deliveredFiles = []
  const fileNotes = []
  let finalResult = baseResult
  let finalExtra = baseExtra
  if (files.length > 0) {
    try {
      const delivered = await deliverRemoteFiles({
        node,
        record,
        files,
        controller,
        fileUploads,
        attachments,
        fs,
        protocols: /** @type {object} */ (protocols),
        round,
        summary,
        limits: effectiveLimits,
        baseResult,
        extra: baseExtra,
        policy,
      })
      deliveredFiles = delivered.files
      if (delivered.result !== undefined) {
        finalResult = delivered.result
        finalExtra = reportHelper.withReport({ extra: baseExtra }, { round, result: finalResult })
      }
      if (delivered.note !== undefined) {
        fileNotes.push(delivered.note)
        finalResult = joinResult(baseResult, fileNotes)
        finalExtra = reportHelper.withReport({ extra: baseExtra }, { round, result: finalResult })
      }
    } catch (error) {
      if (policy.isRetryableFileError(error)) {
        // A transport failure can be fixed by retrying: the implementation's
        // policy notes it and propagates the error, so the commission stays
        // in_progress until the next link/reconcile pass.
        throw policy.onRetryableFileError({
          error,
          cache,
          record,
          node,
          round,
          baseResult,
          baseExtra,
        })
      }
      // Everything else (blob expired, digest mismatch, over-limit, a client
      // that cannot accept attachments) is permanent: settle with a note
      // instead of leaving the commission open forever.
      fileNotes.push(`文件未取回：${common.errorText(error)}`)
      finalResult = joinResult(baseResult, fileNotes)
      finalExtra = reportHelper.withReport({ extra: baseExtra }, { round, result: finalResult })
    }
  }

  cache.patch(record.id, {
    status: records.RECORD_STATUS.Completed,
    outcome: 'completed',
    round,
    summary,
    artifacts: artifacts.length > 0 ? artifacts : undefined,
    ...(deliveredFiles.length === 0 ? {} : { files: deliveredFiles }),
    ...policy.clearedPendingFields(),
    reportedAt: Date.now(),
    ...(fileNotes.length === 0 ? { note: undefined } : { note: fileNotes.join('；') }),
    extra: finalExtra,
  })
  commissionJobs.deliver(record.id, {
    status: 'completed',
    result: finalResult,
    detail: `由节点 ${node.id} 回报`,
  }, round)
  return true
}

/**
 * Declined report: record the receiver's reason and fail the job.
 * @param {{
 *   cache: CommissionCache,
 *   commissionJobs: CommissionJobsLike,
 *   node: StatusPolicyNode,
 *   record: CommissionRecord,
 *   status: RemoteStatusPayload,
 *   acl: AclFields,
 *   round: number,
 *   policy: StatusPolicy,
 * }} deps
 * @returns {true} a terminal state was applied.
 */
function applyDeclined({ cache, commissionJobs, node, record, status, acl, round, policy }) {
  const current = cache.get(record.id) ?? record
  const summary = typeof status?.summary === 'string' ? status.summary : ''
  const reason = summary.trim() === '' ? '远端没有给出拒绝原因' : summary.trim()
  cache.patch(record.id, {
    status: records.RECORD_STATUS.Declined,
    outcome: 'declined',
    round,
    summary: reason,
    artifacts: undefined,
    ...policy.clearedPendingFields(),
    note: `远端节点「${node.name}」拒绝：${reason}`,
    reportedAt: Date.now(),
    extra: recordExtra.merge(current, acl),
  })
  commissionJobs.deliver(record.id, {
    status: 'failed',
    detail: `由节点 ${node.id} 拒绝：${reason}`,
  }, round)
  return true
}

/**
 * Apply one status/event payload.
 * @param {{
 *   cache: CommissionCache,
 *   commissionJobs: CommissionJobsLike,
 *   node: StatusPolicyNode,
 *   record: CommissionRecord,
 *   status: RemoteStatusPayload,
 *   controller?: SessionControllerService,
 *   fileUploads?: FileUploadsService,
 *   attachments?: AttachmentsService,
 *   fs?: FsService,
 *   protocols?: object,
 *   limits?: ApplyFileLimits,
 *   policy: StatusPolicy,
 * }} deps
 * @returns {Promise<boolean>} whether a terminal state was applied.
 */
async function applyRemoteStatus({
  cache,
  commissionJobs,
  node,
  record,
  status,
  controller,
  fileUploads,
  attachments,
  fs,
  protocols,
  limits,
  policy,
}) {
  if (!remoteHelper.isClient(record)) return false
  const currentRound = Number(record.round) || 1
  const statusRound = status?.round
  const round = typeof statusRound === 'number' && Number.isSafeInteger(statusRound) && statusRound > 0
    ? statusRound
    : currentRound
  if (round < currentRound) return false
  statusPolicy.require(policy)

  /** @type {AclFields} */
  const acl = {}
  try {
    const group = access.normalizeGroup(status?.group)
    if (group !== undefined) acl.group = group
  } catch {
    // A malformed status never breaks the report itself.
  }
  try {
    if (status?.access !== undefined && status.access !== null) acl.access = access.normalizeAccess(status.access)
  } catch {
    // Same.
  }

  switch (outcomeOf(status) ?? 'observation') {
    case 'completed':
      return await applyCompleted({
        cache,
        commissionJobs,
        node,
        record,
        status,
        acl,
        round,
        controller,
        fileUploads,
        attachments,
        fs,
        protocols,
        limits,
        policy,
      })
    case 'declined':
      return applyDeclined({ cache, commissionJobs, node, record, status, acl, round, policy })
    default:
      return applyObservation({ cache, record, status, acl })
  }
}

/** Public helpers and constants for this module. */
export const applyStatus = Object.freeze({
  applyRemoteStatus,
})
