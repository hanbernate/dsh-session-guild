/**
 * In-memory commission cache.
 *
 * Nothing is persisted by the plugin, apart from the receiver's tiny remote
 * idempotency ledger (`lib/p2p/ledger.js`). The derived Session messages are
 * the source of truth: `ensureClient` rebuilds a client's commissions from the
 * structured `guild.commission` blocks in `guild_publish_commission` / `guild_append`
 * results (including implementation-owned `extra`, `round`, `jobId`, `delivery`) plus the
 * `report:` / `guild.report` completion evidence, and `ensureAgent` rebuilds
 * the agent's view from the delivered commission blocks and `guild_report`
 * results (whose block carries the summary). A DSH restart starts with an
 * empty cache; the next step or tool call on a Session rebuilds the part it
 * needs.
 *
 * A report job killed by the user is not written to the Session log. When the
 * host's jobs service is attached (`attachJobs`), a rebuild of an open round
 * whose recorded `jobId` is now terminal `killed`/`cancelled` marks the record
 * cancelled again, so a restart cannot silently revive a cancelled commission.
 * Without a jobs service (or a job record) the record stays `in_progress`.
 *
 * Rebuilding walks `Session.deriveMessages()` (the model-visible surface), not
 * the raw event log: no persistence, no full-log scan, no deprecated readers,
 * and no prose regular expressions.
 *
 * Rounds are folded **in message order**: a commission block opens its round
 * (`in_progress`), a report closes the same round (`completed`), and a later
 * commission block with a higher round reopens the commission for the next round. So
 * `publish → report → append → report` ends `completed` at round 2 whether it
 * is replayed from a cold cache or applied live. The fold is monotone in the
 * round number: a same-round commission block never downgrades a completed record
 * (a compacted-away report cannot resurrect an open round), and a report for an
 * older round never completes a newer open one.
 * @module dsh-session-guild/lib/runtime/cache
 */

import { records } from '../shared/records.js'
import { protocol } from '../shared/protocol.js'
import { reportHelper } from '../shared/report-helper.js'
import { common } from '../shared/common.js'

/** @typedef {import('../../types/domain.js').CommissionRecord} CommissionRecord */
/** @typedef {import('../../types/domain.js').CommissionStatus} CommissionStatus */
/** @typedef {import('../../types/domain.js').DeliveryMode} DeliveryMode */
/** @typedef {import('../../types/domain.js').FileRef} FileRef */
/** @typedef {import('../../types/domain.js').GuildArtifact} GuildArtifact */
/** @typedef {import('../../types/domain.js').ReportOutcome} ReportOutcome */
/** @typedef {import('../../types/host.js').JobsService} JobsService */
/** @typedef {import('../../types/host.js').SessionLike} SessionLike */

/**
 * In-memory commission cache surface shared with transports and tools.
 * @typedef {Object} CommissionCache
 * @property {(id: string) => CommissionRecord | undefined} get
 * @property {() => CommissionRecord[]} all
 * @property {(sessionId: string) => CommissionRecord[]} byClient
 * @property {(sessionId: string) => CommissionRecord | undefined} byAgent
 * @property {(record: CommissionRecord) => CommissionRecord} add
 * @property {(id: string, changes: Partial<CommissionRecord>) => CommissionRecord | undefined} patch
 * @property {(id: string, record: CommissionRecord) => CommissionRecord} replace
 * @property {(jobs: JobsService | undefined) => void} attachJobs
 * @property {(session: SessionLike) => Promise<void>} ensureClient
 * @property {(session: SessionLike) => Promise<void>} ensureAgent
 */

/**
 * A fork child's messages include the inherited prefix, and derived messages
 * carry no per-message sequence that could cut it. Rebuilding such a Session
 * would re-attribute the parent's commissions to the child, so skip it.
 * @param {SessionLike | undefined} session - live Session.
 * @returns {boolean} whether the Session has a fork-inherited prefix.
 */
function isForked(session) {
  return (session?.inheritedEventCount ?? 0) > 0
}

/**
 * Record's 1-based round; a record without one is round 1.
 * @param {{ round?: number } | undefined} record - record or block carrying a round.
 * @returns {number} 1-based round.
 */
function roundOf(record) {
  return Number.isSafeInteger(record?.round) && record.round > 0 ? record.round : 1
}

/**
 * A block's round when it names one, else undefined (older release).
 * @param {{ round?: number } | undefined} block - parsed record block.
 * @returns {number | undefined} declared round.
 */
function blockRound(block) {
  return Number.isSafeInteger(block?.round) && block.round > 0 ? block.round : undefined
}

/**
 * Delivery facts carried by a `guild.commission` block. Records written by older
 * releases have neither field and keep the legacy prompt delivery.
 * @param {{ delivery?: unknown, jobId?: unknown } | undefined} commission - parsed `guild.commission` block.
 * @returns {{ delivery?: DeliveryMode, jobId?: string }}
 */
function deliveryFields(commission) {
  /** @type {{ delivery?: DeliveryMode, jobId?: string }} */
  const result = {}
  const delivery = commission?.delivery
  if (delivery === 'job' || delivery === 'prompt' || delivery === 'remote') {
    result.delivery = delivery
  }
  if (typeof commission?.jobId === 'string' && commission.jobId !== '') result.jobId = commission.jobId
  return result
}

/**
 * Create one empty commission cache.
 * @returns {CommissionCache}
 */
function createCommissionCache() {
  /** commissionId → record
   * @type {Map<string, CommissionRecord>} */
  const commissions = new Map()
  /** Optional host jobs service, used to recover cancelled commissions on rebuild.
   * @type {JobsService | undefined} */
  let jobLookup
  /** clientCache: client session id → commission ids, in publication order
   * @type {Map<string, Set<string>>} */
  const clientCache = new Map()
  /** agentCache: agent session id → commission id
   * @type {Map<string, string>} */
  const agentCache = new Map()
  /** @type {Set<string>} */
  const loadedClientSessions = new Set()
  /** @type {Set<string>} */
  const loadedAgentSessions = new Set()

  /**
   * @param {CommissionRecord} record - record fields.
   * @param {{ replace?: boolean }} [options] - `replace` overwrites the record
   *   instead of folding it (used to roll back an append whose delivery
   *   failed: the round was never durably opened, so nothing should stay open).
   * @returns {CommissionRecord} the folded record.
   */
  function index(record, options = {}) {
    const id = String(record.id)
    const existing = options.replace === true ? undefined : commissions.get(id)
    const priorRound = roundOf(existing)
    const named = blockRound(record)
    const nextRound = named === undefined ? priorRound : Math.max(priorRound, named)
    const explicit = record.status
    // A higher round is the only way a completed record reopens. At the same
    // round, completion is the one sticky state: a replayed publish block (or a
    // compacted-away report) must not downgrade it. `cancelled`/`failed` are
    // not sticky — a late report still closes the round (the job is gone, the
    // answer is not).
    /** @type {CommissionStatus} */
    let status = explicit ?? existing?.status ?? /** @type {CommissionStatus} */ (records.RECORD_STATUS.InProgress)
    if (nextRound > priorRound) status = explicit ?? /** @type {CommissionStatus} */ (records.RECORD_STATUS.InProgress)
    else if (existing?.status === records.RECORD_STATUS.Completed || existing?.status === records.RECORD_STATUS.Declined) status = existing.status

    const merged = { ...existing, ...record, id, status, round: nextRound }
    if (nextRound > priorRound && status === records.RECORD_STATUS.InProgress) {
      // A reopened round has no answer yet; the previous round's summary and
      // artifacts are no longer the commission's current result.
      delete merged.summary
      delete merged.reportedAt
      delete merged.artifacts
      delete merged.outcome
      delete merged.files
      delete merged.pendingFiles
      delete merged.pendingFilesRound
      delete merged.question
      delete merged.reportSeq
      delete merged.suggestedWorkspace
      delete merged.workspaceDescriptionUpdatedAt
      merged.acceptance = 'pending'
    }
    if (status === records.RECORD_STATUS.InProgress
      && merged.acceptance !== 'accepted' && merged.acceptance !== 'pending') {
      merged.acceptance = 'pending'
    }
    commissions.set(id, merged)
    const clientId = String(merged.clientSessionId ?? '')
    if (clientId !== '') {
      if (!clientCache.has(clientId)) clientCache.set(clientId, new Set())
      clientCache.get(clientId).add(id)
    }
    if (merged.commissionSessionId) agentCache.set(String(merged.commissionSessionId), id)
    return merged
  }

  /**
   * Add or replace a record after a tool action.
   * @param {CommissionRecord} record - record fields.
   * @returns {CommissionRecord} the indexed record.
   */
  function add(record) {
    return index(record)
  }

  /**
   * Overwrite a record wholesale (no fold, no round monotonicity).
   * @param {string} id - commission id.
   * @param {CommissionRecord} record - the state to restore.
   * @returns {CommissionRecord} the indexed record.
   */
  function replace(id, record) {
    return index({ ...record, id }, { replace: true })
  }

  /**
   * Merge fields into an existing record.
   * @param {string} id - commission id.
   * @param {Partial<CommissionRecord>} changes - fields to merge.
   * @returns {CommissionRecord | undefined} the updated record, when present.
   */
  function patch(id, changes) {
    const current = commissions.get(String(id))
    if (current === undefined) return undefined
    return index({ ...current, ...changes })
  }

  /**
   * Attach the host jobs service for rebuild-time cancellation recovery.
   * @param {JobsService | undefined} jobs - host jobs service (`get(jobId, ownerSessionId)`).
   * @returns {void}
   */
  function attachJobs(jobs) {
    jobLookup = jobs
  }

  /**
   * Map open rounds whose recorded report job was killed by the user back to
   * `cancelled`. Only a record still `in_progress` with a current-round job id
   * is considered; completed/declined records and live jobs are left alone, and
   * a missing/failing jobs service degrades to the previous `in_progress` state.
   * @param {Iterable<string>} ids - commission ids to inspect.
   * @returns {void}
   */
  function applyCancelledFromJobs(ids) {
    if (jobLookup === undefined || typeof jobLookup.get !== 'function') return
    for (const id of ids) {
      const record = commissions.get(String(id))
      if (record === undefined || record.status !== records.RECORD_STATUS.InProgress) continue
      const jobId = typeof record.jobId === 'string' && record.jobId !== '' ? record.jobId : undefined
      if (jobId === undefined) continue
      let status
      try {
        status = jobLookup.get(jobId, record.clientSessionId)?.status
      } catch {
        continue
      }
      if (status !== 'killed' && status !== 'cancelled' && status !== 'canceled') continue
      patch(record.id, {
        status: /** @type {CommissionStatus} */ (records.RECORD_STATUS.Cancelled),
        note: `后台任务已终止（宿主任务 ${jobId} 处于终态 ${status}）`,
      })
    }
  }

  /**
   * @param {string} id - commission id.
   * @returns {CommissionRecord | undefined} the record, when cached.
   */
  function get(id) {
    return commissions.get(String(id))
  }

  /**
   * Every known record; used by the peer link to reconcile open commissions.
   * @returns {CommissionRecord[]} cached records.
   */
  function all() {
    return [...commissions.values()]
  }

  /**
   * Client records, oldest commission first.
   * @param {string} sessionId - client session id.
   * @returns {CommissionRecord[]} that client's records.
   */
  function byClient(sessionId) {
    const ids = clientCache.get(String(sessionId))
    if (ids === undefined) return []
    return [...ids]
      .map(id => commissions.get(id))
      .filter(record => record !== undefined)
  }

  /**
   * The record whose agent is `sessionId`.
   * @param {string} sessionId - agent session id.
   * @returns {CommissionRecord | undefined} that agent's record.
   */
  function byAgent(sessionId) {
    const id = agentCache.get(String(sessionId))
    return id === undefined ? undefined : commissions.get(id)
  }

  /**
   * Fold one `guild.commission` block into the cache: it opens (or reopens) its round.
   * @param {object} block - parsed `guild.commission` block.
   * @param {{ clientSessionId?: string, commissionSessionId?: string, args?: object }} context
   * @returns {string} the commission id.
   */
  function foldCommission(block, context) {
    const id = String(block.commissionId)
    const existing = commissions.get(id)
    const round = blockRound(block)
    const args = context.args
    const commissionSessionId = context.commissionSessionId ?? common.textOf(block.commissionSessionId)
    const delivery = deliveryFields(block)
    // A higher round with no job id is prompt-delivered (or an older block):
    // the previous round's jobId must not stay attached to the new round.
    const clearStaleJobId = round !== undefined && existing !== undefined
      && round > roundOf(existing) && delivery.jobId === undefined
    index({
      id,
      clientSessionId: context.clientSessionId ?? common.textOf(block.clientSessionId) ?? existing?.clientSessionId ?? '',
      ...(commissionSessionId === undefined ? {} : { commissionSessionId: String(commissionSessionId) }),
      workspace: /** @type {string} */ (common.textOf(block.workspace) ?? existing?.workspace ?? ''),
      workspacePath: /** @type {string} */ (common.textOf(block.workspacePath) ?? existing?.workspacePath ?? ''),
      sandboxPermission: /** @type {string} */ (common.textOf(block.sandboxPermission) ?? existing?.sandboxPermission ?? ''),
      // The assistant call may have been compacted away; never erase a label
      // another record already supplied.
      ...(args === undefined ? {} : { commission: String(args.commission ?? args.task ?? ''), label: records.commissionLabel(args) }),
      ...delivery,
      ...(clearStaleJobId ? { jobId: undefined } : {}),
      ...(common.textOf(block.implementation) === undefined
        ? {}
        : { implementation: /** @type {string} */ (common.textOf(block.implementation)) }),
      ...(block.extra === undefined || block.extra === null ? {} : { extra: block.extra }),
      ...(records.fileRecords(block.files) === undefined
        ? {}
        : { files: /** @type {FileRef[]} */ (records.fileRecords(block.files)) }),
      ...(round === undefined ? {} : { round }),
      // A same-round commission block on the client side is an append/steer
      // that answers the pending question; no new round opens.
      ...(existing !== undefined && round !== undefined && round === roundOf(existing)
        ? { question: undefined }
        : {}),
      status: /** @type {CommissionStatus} */ (records.RECORD_STATUS.InProgress),
    })
    return id
  }

  /**
   * Fold one report into the cache: it completes the round it names.
   * @param {object} report - parsed `guild.report` block or `{ commissionId, round }`.
   * @param {{ clientSessionId?: string, create?: boolean }} context
   * @returns {string | undefined} the commission id when this report created the record
   */
  function foldReport(report, context) {
    const id = String(report.commissionId)
    const existing = commissions.get(id)
    const round = blockRound(report) ?? roundOf(existing)
    // A stale round's report must not close a newer open round.
    if (existing !== undefined && round < roundOf(existing)) return
    const rawSeq = report.reportSeq
    const seq = typeof rawSeq === 'number' && Number.isSafeInteger(rawSeq) && rawSeq > 0 ? rawSeq : undefined
    const outcome = /** @type {ReportOutcome} */ (
      protocol.normalizeReportOutcome(report.outcome) ?? 'completed'
    )
    const summary = typeof report.summary === 'string' && report.summary !== '' ? report.summary : undefined
    const artifacts = outcome === 'completed' ? records.artifactRecords(report.artifacts) : undefined
    const files = outcome === 'completed' ? records.fileRecords(report.files) : undefined
    const askedAt = typeof report.askedAt === 'number' && Number.isFinite(report.askedAt) ? report.askedAt : undefined
    const suggestedWorkspace = typeof report.suggestedWorkspace === 'string' && report.suggestedWorkspace.trim() !== ''
      ? report.suggestedWorkspace.trim()
      : undefined
    const workspaceDescriptionUpdatedAt = typeof report.workspaceDescriptionUpdatedAt === 'string'
      && report.workspaceDescriptionUpdatedAt.trim() !== ''
      ? report.workspaceDescriptionUpdatedAt.trim()
      : undefined
    if (existing !== undefined && round === roundOf(existing)) {
      const existingSeq = Number.isSafeInteger(existing.reportSeq) && existing.reportSeq > 0 ? existing.reportSeq : 0
      if (seq !== undefined && existingSeq >= seq) return
      const terminal = existing.status === records.RECORD_STATUS.Completed
        || existing.status === records.RECORD_STATUS.Declined
      if (terminal && !reportHelper.isTerminalOutcome(outcome)) return
      // A round's terminal state is applied once. A later same-round terminal
      // block is ignored once evidence (summary or reportSeq) has been folded.
      if (terminal && reportHelper.isTerminalOutcome(outcome)
        && (existing.reportSeq !== undefined || existing.summary !== undefined)) {
        return
      }
    }
    if (existing === undefined) {
      if (context.create === false) return
      const commissionSessionId = common.textOf(report.commissionSessionId)
      if (commissionSessionId === undefined) return
      const clientSessionId = context.clientSessionId ?? common.textOf(report.clientSessionId)
      if (clientSessionId === undefined) return
      const terminalOutcome = reportHelper.isTerminalOutcome(outcome)
      index({
        id,
        clientSessionId,
        commissionSessionId,
        ...(common.textOf(report.implementation) === undefined
          ? {}
          : { implementation: /** @type {string} */ (common.textOf(report.implementation)) }),
        ...(report.extra === undefined || report.extra === null ? {} : { extra: report.extra }),
        workspace: '',
        workspacePath: '',
        sandboxPermission: '',
        round,
        status: terminalOutcome ? /** @type {CommissionStatus} */ (outcome) : records.RECORD_STATUS.InProgress,
        ...(terminalOutcome ? { outcome } : {}),
        ...(outcome === 'accepted' ? { acceptance: 'accepted' } : {}),
        ...(outcome === 'ask' && summary !== undefined
          ? { question: { text: summary, askedAt: askedAt ?? Date.now() } }
          : {}),
        ...(seq === undefined ? {} : { reportSeq: seq }),
        ...(summary === undefined ? {} : { summary }),
        ...(artifacts === undefined ? {} : { artifacts: /** @type {GuildArtifact[]} */ (artifacts) }),
        ...(files === undefined ? {} : { files: /** @type {FileRef[]} */ (files) }),
        ...(suggestedWorkspace === undefined ? {} : { suggestedWorkspace }),
        ...(workspaceDescriptionUpdatedAt === undefined ? {} : { workspaceDescriptionUpdatedAt }),
      })
      return id
    }
    const newRound = round > roundOf(existing)
    /** @type {CommissionRecord} */
    const merged = { ...existing, id, round }
    if (newRound) {
      delete merged.summary
      delete merged.artifacts
      delete merged.files
      delete merged.outcome
      delete merged.question
      delete merged.reportSeq
      delete merged.suggestedWorkspace
      delete merged.workspaceDescriptionUpdatedAt
      merged.acceptance = 'pending'
    }
    if (common.textOf(report.implementation) !== undefined) {
      merged.implementation = /** @type {string} */ (common.textOf(report.implementation))
    }
    if (report.extra !== undefined && report.extra !== null) {
      merged.extra = /** @type {Record<string, unknown>} */ (report.extra)
    }
    if (seq !== undefined) merged.reportSeq = seq
    if (outcome === 'ask') {
      if (summary !== undefined) {
        merged.question = { text: summary, askedAt: askedAt ?? Date.now() }
      }
      if (merged.acceptance !== 'accepted') merged.acceptance = 'pending'
      index(merged)
      return id
    }
    if (outcome === 'accepted') {
      merged.acceptance = 'accepted'
      index(merged)
      return id
    }
    // Terminal outcome: `completed` or `declined`.
    merged.status = /** @type {CommissionStatus} */ (outcome)
    merged.outcome = outcome
    if (summary !== undefined) merged.summary = summary
    else if (newRound) delete merged.summary
    if (artifacts !== undefined) merged.artifacts = /** @type {GuildArtifact[]} */ (artifacts)
    else if (newRound) delete merged.artifacts
    if (files !== undefined) merged.files = /** @type {FileRef[]} */ (files)
    else if (newRound) delete merged.files
    merged.question = undefined
    if (outcome === 'declined') {
      if (suggestedWorkspace !== undefined) merged.suggestedWorkspace = suggestedWorkspace
      else if (newRound) merged.suggestedWorkspace = undefined
      if (workspaceDescriptionUpdatedAt !== undefined) {
        merged.workspaceDescriptionUpdatedAt = workspaceDescriptionUpdatedAt
      } else if (newRound) {
        merged.workspaceDescriptionUpdatedAt = undefined
      }
    } else {
      merged.suggestedWorkspace = undefined
      merged.workspaceDescriptionUpdatedAt = undefined
    }
    index(merged)
    return undefined
  }

  /**
   * Rebuild one client's cache from its derived Session messages.
   * @param {SessionLike} session - client session.
   * @returns {Promise<void>}
   */
  async function ensureClient(session) {
    const sessionId = session?.id
    if (typeof sessionId !== 'string' || loadedClientSessions.has(sessionId)) return
    if (isForked(session)) {
      loadedClientSessions.add(sessionId)
      return
    }
    // Records indexed from a agent log before this client's own scan keep
    // their relative order after the scan.
    const prior = new Set(clientCache.get(sessionId) ?? [])
    /** @type {string[]} commission ids in message order */
    const order = []
    /** publish call id → arguments
     * @type {Map<string, object>} */
    const calls = new Map()

    for (const message of records.messagesOf(session)) {
      if (message?.role === 'assistant') {
        for (const block of message.content ?? []) {
          if (block?.type === 'tool-call' && block.name === 'guild_publish_commission' && typeof block.id === 'string') {
            calls.set(block.id, block.args)
          }
        }
        continue
      }
      if (message?.role === 'tool') {
        const commission = records.machineRecord(message, records.RECORD_KIND.Commission)
        if (commission !== undefined && typeof commission.commissionId === 'string') {
          order.push(foldCommission(commission, {
            clientSessionId: sessionId,
            args: calls.get(String(message.toolCallId ?? '')),
          }))
        }
        const report = records.machineRecord(message, records.RECORD_KIND.Report)
        if (report !== undefined && typeof report.commissionId === 'string') {
          const created = foldReport(report, { clientSessionId: sessionId })
          if (created !== undefined) order.push(created)
        }
        continue
      }
      if (message?.role === 'user') {
        // Legacy prompt delivery has two independent completion witnesses: the
        // request identity (`report:<commissionId>` / `report:<commissionId>:r<n>`) and
        // the machine block that also carries the summary.
        const report = records.machineRecord(message, records.RECORD_KIND.Report)
        if (report !== undefined && typeof report.commissionId === 'string') {
          const created = foldReport(report, { clientSessionId: sessionId })
          if (created !== undefined) order.push(created)
        } else {
          const part = records.reportRpcPart(records.rpcIdOf(message))
          if (part !== undefined) foldReport({ commissionId: part.commissionId, round: part.round }, { clientSessionId: sessionId })
        }
      }
    }

    const ordered = new Set()
    for (const id of order) if (commissions.has(id)) ordered.add(id)
    for (const id of prior) if (!ordered.has(id)) ordered.add(id)
    clientCache.set(sessionId, ordered)
    applyCancelledFromJobs(ordered)
    loadedClientSessions.add(sessionId)
  }

  /**
   * Rebuild one agent's cache from its derived Session messages.
   * @param {SessionLike} session - agent session.
   * @returns {Promise<void>}
   */
  async function ensureAgent(session) {
    const sessionId = session?.id
    if (typeof sessionId !== 'string' || loadedAgentSessions.has(sessionId)) return
    if (isForked(session)) {
      loadedAgentSessions.add(sessionId)
      return
    }
    for (const message of records.messagesOf(session)) {
      if (message?.role === 'user') {
        const commission = records.machineRecord(message, records.RECORD_KIND.Commission)
        if (commission === undefined || typeof commission.commissionId !== 'string') continue
        // Every delivered commission block is a round: publish is round 1, each
        // append that reopened the commission is the next one.
        foldCommission(commission, { commissionSessionId: sessionId })
        continue
      }
      if (message?.role === 'tool') {
        const report = records.machineRecord(message, records.RECORD_KIND.Report)
        if (report !== undefined && typeof report.commissionId === 'string') {
          const summary = typeof report.summary === 'string' && report.summary !== '' ? report.summary : undefined
          foldReport({ ...report, ...(summary === undefined ? {} : { summary }) }, { create: false })
        }
      }
    }
    const agentRecordId = agentCache.get(sessionId)
    if (agentRecordId !== undefined) applyCancelledFromJobs([agentRecordId])
    loadedAgentSessions.add(sessionId)
  }

  return {
    add,
    patch,
    replace,
    attachJobs,
    get,
    all,
    byClient,
    byAgent,
    ensureClient,
    ensureAgent,
  }
}

export const cache = Object.freeze({ createCommissionCache })
