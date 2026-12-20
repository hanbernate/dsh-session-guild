/**
 * Structured commission/report records carried inside model-visible tool-result and
 * user-message content.
 *
 * The rebuild source is `Session.deriveMessages()`, never the raw event log:
 * every record is one pure-JSON text block, so a reader parses blocks and
 * checks `kind` instead of matching prose with regular expressions.
 *
 * @module dsh-session-guild/lib/shared/records
 */

import { protocol } from './protocol.js'
import { fileRefs } from './files.js'
import { common } from './common.js'

/** @typedef {import('../../types/domain.js').GuildRecordBlock} GuildRecordBlock */
/** @typedef {import('../../types/domain.js').GuildCommissionBlock} GuildCommissionBlock */
/** @typedef {import('../../types/domain.js').GuildReportBlock} GuildReportBlock */
/** @typedef {import('../../types/domain.js').GuildArtifact} GuildArtifact */
/** @typedef {import('../../types/domain.js').FileRef} FileRef */
/** @typedef {import('../../types/host.js').SessionLike} SessionLike */
/** @typedef {import('../../types/host.js').DerivedMessage} DerivedMessage */

/**
 * Machine-readable block kinds. The values are persisted facts (they travel in
 * `guild.commission` / `guild.report` blocks and peer payloads), so the strings
 * are stable; this table keeps them out of scattered literals.
 */
/** @type {Readonly<{ Commission: 'guild.commission', Report: 'guild.report' }>} */
const RECORD_KIND = Object.freeze({
  Commission: 'guild.commission',
  Report: 'guild.report',
})

/**
 * Commission record lifecycle statuses. The values are persisted facts (they
 * travel in `guild.commission` blocks and peer payloads), so the strings are
 * stable; this table keeps them out of scattered literals.
 */
/** @type {Readonly<{ InProgress: 'in_progress', Completed: 'completed', Declined: 'declined', Cancelled: 'cancelled', Failed: 'failed', Unknown: 'unknown' }>} */
const RECORD_STATUS = Object.freeze({
  InProgress: 'in_progress',
  Completed: 'completed',
  Declined: 'declined',
  Cancelled: 'cancelled',
  Failed: 'failed',
  Unknown: 'unknown',
})

/**
 * Normalize one artifact list for a report block.
 * @param {unknown} values - raw artifacts.
 * @returns {GuildArtifact[] | undefined} normalized artifacts, or undefined.
 */
function artifactRecords(values) {
  if (!Array.isArray(values)) return undefined
  /** @type {GuildArtifact[]} */
  const result = []
  for (const value of values) {
    const artifact = protocol.normalizeArtifact(value)
    if (artifact === undefined) continue
    result.push(artifact)
  }
  return result.length === 0 ? undefined : result
}

/** Delivery request ids are `report:<commissionId>`, one per round. */
const REPORT_RPC_PREFIX = 'report:'

/**
 * Normalize file references carried by a commission/report block. Each
 * reference has one protocol location whose `extra` is preserved verbatim;
 * file bytes never enter the Session log.
 * @param {unknown} values - raw `files` array.
 * @returns {FileRef[] | undefined}
 */
function fileRecords(values) {
  const result = fileRefs.normalizeFileRefs(values)
  return result.length === 0 ? undefined : result
}

/**
 * Positive round number, or undefined when absent.
 * @param {{ round?: unknown } | undefined} fields - record fields.
 * @returns {number | undefined}
 */
function roundOf(fields) {
  const round = fields?.round
  return typeof round === 'number' && Number.isSafeInteger(round) && round > 0 ? round : undefined
}

/**
 * Label for one commission, derived from the `guild_publish_commission` arguments so the
 * client cache rebuilds exactly the name the publish tool used.
 * @param {Partial<import('../../types/domain.js').PublishArgs> | undefined} args - `guild_publish_commission` arguments.
 * @returns {string} label, never empty.
 */
function commissionLabel(args) {
  const explicit = args?.title
  const title = typeof explicit === 'string' ? explicit.trim() : ''
  if (title !== '') return title
  return String(args?.commission ?? '').split('\n')[0].slice(0, 40)
}

/**
 * One text block holding the record as pure JSON.
 * @param {GuildRecordBlock | Record<string, unknown>} record - structured record.
 * @returns {{ type: 'text', text: string }} content block.
 */
function recordBlock(record) {
  return { type: 'text', text: JSON.stringify(record) }
}

/**
 * Canonical commission record shared by the publish result and the commission delivery.
 * @param {Record<string, unknown>} fields - commission fields (`id` or `commissionId`, client, agent,
 *   workspace, sandboxPermission).
 * @returns {GuildCommissionBlock} record with the stable `guild.commission` shape.
 */
function commissionRecord(fields) {
  /** @type {GuildCommissionBlock} */
  const record = {
    kind: RECORD_KIND.Commission,
    commissionId: String(fields.commissionId ?? fields.id),
    clientSessionId: String(fields.clientSessionId ?? ''),
    workspace: String(fields.workspace ?? ''),
    workspacePath: String(fields.workspacePath ?? ''),
    sandboxPermission: String(fields.sandboxPermission ?? ''),
  }
  // A guild-server commission has no commission session id on the wire; omit the
  // field instead of writing an empty string that could look like a handle.
  if (fields.commissionSessionId !== undefined && fields.commissionSessionId !== null
    && String(fields.commissionSessionId) !== '') {
    record.commissionSessionId = String(fields.commissionSessionId)
  }
  // Delivery facts are optional so blocks written by older releases still parse.
  if (fields.delivery === 'job' || fields.delivery === 'prompt' || fields.delivery === 'remote') {
    record.delivery = fields.delivery
  }
  // The implementation that owns this commission. Older blocks have no such
  // field and are resolved by the historical `remote` inference instead.
  if (typeof fields.implementation === 'string' && fields.implementation !== '') {
    record.implementation = fields.implementation
  }
  // Implementation-owned data. Tools pass this through without inspecting or
  // validating it.
  if (fields.extra !== undefined && fields.extra !== null) record.extra = /** @type {Record<string, unknown>} */ (fields.extra)
  if (typeof fields.jobId === 'string' && fields.jobId !== '') record.jobId = fields.jobId
  // Round 1 is the publish; every `guild_append` after completion opens the
  // next round and carries its own job id. Older blocks have no round.
  const round = roundOf(fields)
  if (round !== undefined) record.round = round
  // Files the commission carried. Metadata only; older blocks have none.
  const files = fileRecords(fields.files)
  if (files !== undefined) record.files = files
  return record
}

/**
 * Report request id for one round. Round 1 keeps the historical
 * `report:<commissionId>` identity; later rounds append `:r<n>` so a second round
 * cannot reuse the first round's request identity.
 * @param {string} commissionId - commission id.
 * @param {number} [round] - 1-based round.
 * @returns {string} request id.
 */
function reportRpcId(commissionId, round = 1) {
  return Number.isSafeInteger(round) && round > 1
    ? `${REPORT_RPC_PREFIX}${String(commissionId)}:r${round}`
    : `${REPORT_RPC_PREFIX}${String(commissionId)}`
}

/**
 * Parse a report request id back into its commission and round.
 * @param {string | undefined} rpcId - `source.rpcId`.
 * @returns {{ commissionId: string, round: number } | undefined}
 */
function reportRpcPart(rpcId) {
  if (typeof rpcId !== 'string' || !rpcId.startsWith(REPORT_RPC_PREFIX)) return undefined
  const rest = rpcId.slice(REPORT_RPC_PREFIX.length)
  const match = /^(.*):r(\d+)$/u.exec(rest)
  if (match === null) return { commissionId: rest, round: 1 }
  return { commissionId: match[1], round: Number(match[2]) }
}

/**
 * Request id for a non-terminal in-round report message (local prompt
 * delivery). It deliberately does not use the `report:` completion prefix so
 * a cold rebuild does not mistake an `ask`/`accepted` message for completion;
 * the `guild.report` block carries the state.
 * @param {string} commissionId - commission id.
 * @param {number} round - 1-based round.
 * @param {number} seq - per-round report sequence.
 * @returns {string} request id.
 */
function reportEventRpcId(commissionId, round, seq) {
  return `report-event:${String(commissionId)}:r${Number.isSafeInteger(round) && round > 0 ? round : 1}:s${
    Number.isSafeInteger(seq) && seq > 0 ? seq : 0
  }`
}

/**
 * Canonical report record. `commissionSessionId` is present on the delivery to
 * the client session and omitted in the agent's own tool result, whose
 * copy carries the summary that a later cold read can recover.
 * @param {Record<string, unknown>} fields - report fields.
 * @returns {GuildReportBlock} record with the stable `guild.report` shape.
 */
function reportRecord(fields) {
  /** @type {GuildReportBlock} */
  const record = { kind: RECORD_KIND.Report, commissionId: String(fields.commissionId) }
  if (fields.commissionSessionId !== undefined) record.commissionSessionId = String(fields.commissionSessionId)
  if (fields.to !== undefined) record.to = String(fields.to)
  if (typeof fields.implementation === 'string' && fields.implementation !== '') {
    record.implementation = fields.implementation
  }
  if (fields.extra !== undefined && fields.extra !== null) record.extra = /** @type {Record<string, unknown>} */ (fields.extra)
  const round = roundOf(fields)
  if (round !== undefined) record.round = round
  const reportSeq = fields.reportSeq
  if (typeof reportSeq === 'number' && Number.isSafeInteger(reportSeq) && reportSeq > 0) {
    record.reportSeq = reportSeq
  }
  // `ask` / `accepted` are in-round events; `declined` / `completed` close the round.
  if (fields.outcome === 'ask' || fields.outcome === 'accepted'
    || fields.outcome === 'declined' || fields.outcome === 'completed') {
    record.outcome = fields.outcome
  }
  if (typeof fields.askedAt === 'number' && Number.isFinite(fields.askedAt)) record.askedAt = fields.askedAt
  if (typeof fields.summary === 'string' && fields.summary !== '') record.summary = fields.summary
  const artifacts = artifactRecords(fields.artifacts)
  if (artifacts !== undefined) record.artifacts = artifacts
  const files = fileRecords(fields.files)
  if (files !== undefined) record.files = files
  if (typeof fields.suggestedWorkspace === 'string' && fields.suggestedWorkspace.trim() !== '') {
    record.suggestedWorkspace = fields.suggestedWorkspace.trim()
  }
  if (typeof fields.workspaceDescriptionUpdatedAt === 'string' && fields.workspaceDescriptionUpdatedAt.trim() !== '') {
    record.workspaceDescriptionUpdatedAt = fields.workspaceDescriptionUpdatedAt.trim()
  }
  return record
}

/**
 * Build one structured record by its `kind`. The kind is part of the single
 * fields object so every record construction goes through this one switch.
 * @param {Record<string, unknown>} fields - record fields, including `kind`.
 * @returns {GuildRecordBlock} record with the stable shape for its kind.
 */
function recordOf(fields) {
  switch (fields?.kind) {
    case RECORD_KIND.Commission:
      return commissionRecord(fields)
    case RECORD_KIND.Report:
      return reportRecord(fields)
    default:
      throw new Error(`未知的 record 类型：${String(fields?.kind)}`)
  }
}

/**
 * The model-visible messages already derived by the Session, or an empty list
 * when the host (or a test double) does not expose them.
 * @param {SessionLike | undefined} session - live Session.
 * @returns {readonly DerivedMessage[]} messages in surface order.
 */
function messagesOf(session) {
  const messages = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : undefined
  return Array.isArray(messages) ? messages : []
}

/**
 * Find one machine record of `kind` in a message's text blocks.
 * @param {{ content?: readonly import('../../types/host.js').ContentBlock[] } | undefined} message - one derived message.
 * @param {string} kind - expected `kind` value.
 * @returns {GuildRecordBlock | undefined} parsed record.
 */
function machineRecord(message, kind) {
  for (const block of message?.content ?? []) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    const text = block.text.trimStart()
    if (!text.startsWith('{')) continue
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      continue
    }
    if (parsed !== null && typeof parsed === 'object' && parsed.kind === kind) {
      return /** @type {GuildRecordBlock} */ (parsed)
    }
  }
  return undefined
}

/**
 * The durable request identity of a delivered user message.
 * @param {DerivedMessage | undefined} message - one derived message.
 * @returns {string | undefined} `source.rpcId`.
 */
function rpcIdOf(message) {
  const rpcId = message?.source?.rpcId
  return typeof rpcId === 'string' ? rpcId : undefined
}

/**
 * The record's implementation-owned `extra`, or an empty object.
 *
 * This is a pass-through accessor: records never interprets the fields inside.
 * @param {{ extra?: unknown } | undefined} record - record-like object.
 * @returns {Record<string, unknown>}
 */
function extraOf(record) {
  return common.isObject(record?.extra) ? record.extra : {}
}

/**
 * Merge top-level fields into a record's `extra` without dropping its other
 * implementation-owned data.
 * @param {{ extra?: unknown } | undefined} record - record carrying the current `extra`.
 * @param {Record<string, unknown>} changes - top-level fields to replace.
 * @returns {Record<string, unknown>}
 */
function mergeExtra(record, changes) {
  return { ...extraOf(record), ...changes }
}

/** Public helpers and constants for this module. */
export const records = Object.freeze({
  RECORD_KIND,
  RECORD_STATUS,
  artifactRecords,
  REPORT_RPC_PREFIX,
  fileRecords,
  commissionLabel,
  recordBlock,
  reportRpcId,
  reportRpcPart,
  reportEventRpcId,
  recordOf,
  messagesOf,
  machineRecord,
  rpcIdOf,
})

/** Generic accessors for the opaque implementation-owned `extra` payload. */
export const recordExtra = Object.freeze({
  extraOf,
  merge: mergeExtra,
})
