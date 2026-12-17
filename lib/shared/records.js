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
import { access } from './access.js'
import { fileRefs } from './file-refs.js'

/**
 * Machine-readable block kinds. The values are persisted facts (they travel in
 * `guild.commission` / `guild.report` blocks and peer payloads), so the strings
 * are stable; this table keeps them out of scattered literals.
 */
const RECORD_KIND = Object.freeze({
  Commission: 'guild.commission',
  Report: 'guild.report',
})

/**
 * Commission record lifecycle statuses. The values are persisted facts (they
 * travel in `guild.commission` blocks and peer payloads), so the strings are
 * stable; this table keeps them out of scattered literals.
 */
const RECORD_STATUS = Object.freeze({
  InProgress: 'in_progress',
  Completed: 'completed',
  Declined: 'declined',
  Cancelled: 'cancelled',
  Failed: 'failed',
  Unknown: 'unknown',
})

/**
 * Normalize the remote-commission marker carried by `guild.commission` blocks.
 * - `role: "client"` lives in the publisher's session: `node` names the remote
 *   node the commission was published to.
 * - `role: "agent"` lives in the node's session: `node` names the
 *   original commissionClient, `client` carries its node/session facts, and `guild`
 *   names the Guild Server whose blob namespace receives report files.
 * @param {object | undefined} fields - raw remote marker.
 * @returns {{ role: 'client' | 'agent', node?: string, nodeName?: string, url?: string, commissionId?: string, namespace?: string, server?: string, client?: object, guild?: object } | undefined}
 */
function remoteRecord(fields) {
  if (fields === null || typeof fields !== 'object') return undefined
  const role = fields.role === 'client' ? 'client' : fields.role === 'agent' ? 'agent' : undefined
  if (role === undefined) return undefined
  const record = { role }
  for (const key of ['node', 'nodeName', 'url', 'commissionId', 'namespace', 'server']) {
    if (typeof fields[key] === 'string' && fields[key] !== '') record[key] = fields[key]
  }
  const client = protocol.normalizeClientInfo(fields.client)
  if (client !== undefined) record.client = client
  const guild = protocol.normalizeGuildInfo(fields.guild)
  if (guild !== undefined) record.guild = guild
  return record
}

/**
 * Normalize one artifact list for a report block.
 * @param {unknown} values - raw artifacts.
 * @returns {Array<object> | undefined} normalized artifacts, or undefined.
 */
function artifactRecords(values) {
  if (!Array.isArray(values)) return undefined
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
 * @returns {Array<object> | undefined}
 */
function fileRecords(values) {
  const result = fileRefs.normalizeFileRefs(values)
  return result.length === 0 ? undefined : result
}

/** Positive round number, or undefined when absent. */
function roundOf(fields) {
  return Number.isSafeInteger(fields?.round) && fields.round > 0 ? fields.round : undefined
}

/**
 * Label for one commission, derived from the `guild_publish_commission` arguments so the
 * client cache rebuilds exactly the name the publish tool used.
 * @param {object | undefined} args - `guild_publish_commission` arguments.
 * @returns {string} label, never empty.
 */
function commissionLabel(args) {
  const explicit = args?.title
  const title = typeof explicit === 'string' ? explicit.trim() : ''
  if (title !== '') return title
  return String(args?.commission ?? '').split('\n')[0].slice(0, 40)
}

/**
 * Normalize one `{ provider, model, reasoningEffort? }` selection.
 * @param {object | undefined} fields - raw selection.
 * @returns {{ provider: string, model: string, reasoningEffort?: string } | undefined}
 */
function selectionRecord(fields) {
  if (fields === undefined || fields === null) return undefined
  const provider = typeof fields.provider === 'string' ? fields.provider.trim() : ''
  const model = typeof fields.model === 'string' ? fields.model.trim() : ''
  if (provider === '' || model === '') return undefined
  const selection = { provider, model }
  if (typeof fields.reasoningEffort === 'string' && fields.reasoningEffort !== '') {
    selection.reasoningEffort = fields.reasoningEffort
  }
  return selection
}

/**
 * One text block holding the record as pure JSON.
 * @param {object} record - structured record.
 * @returns {{ type: 'text', text: string }} content block.
 */
function recordBlock(record) {
  return { type: 'text', text: JSON.stringify(record) }
}

/**
 * Canonical commission record shared by the publish result and the commission delivery.
 * @param {object} fields - commission fields (`id` or `commissionId`, client, agent,
 *   workspace, sandboxPermission).
 * @returns {object} record with the stable `guild.commission` shape.
 */
function commissionRecord(fields) {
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
  // Implementation-specific public data. Tools pass this through without
  // inspecting or validating it.
  if (fields.extra !== undefined && fields.extra !== null) record.extra = fields.extra
  if (typeof fields.jobId === 'string' && fields.jobId !== '') record.jobId = fields.jobId
  const group = access.normalizeGroup(fields.group)
  if (group !== undefined) record.group = group
  if (fields.access !== undefined && fields.access !== null) record.access = access.normalizeAccess(fields.access)
  // A remote commission names the other machine and which side of the relationship
  // this block records. Local commissions never carry it, so their blocks are
  // byte-identical to the earlier release.
  const remote = remoteRecord(fields.remote)
  if (remote !== undefined) record.remote = remote
  // Round 1 is the publish; every `guild_append` after completion opens the
  // next round and carries its own job id. Older blocks have no round.
  const round = roundOf(fields)
  if (round !== undefined) record.round = round
  // The model the agent was told to use; absent when the commission kept the
  // deployment default, so an older block never gains a selection.
  const selection = selectionRecord(fields.selection)
  if (selection !== undefined) record.selection = selection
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
 * Canonical report record. `commissionSessionId` is present on the delivery to
 * the client session and omitted in the agent's own tool result, whose
 * copy carries the summary that a later cold read can recover.
 * @param {object} fields - report fields.
 * @returns {object} record with the stable `guild.report` shape.
 */
function reportRecord(fields) {
  const record = { kind: RECORD_KIND.Report, commissionId: String(fields.commissionId) }
  if (fields.commissionSessionId !== undefined) record.commissionSessionId = String(fields.commissionSessionId)
  if (fields.to !== undefined) record.to = String(fields.to)
  const round = roundOf(fields)
  if (round !== undefined) record.round = round
  // `completed` is the historical default; `declined` is the receiver's
  // explicit refusal. Both close the round, so both travel in the block.
  if (fields.outcome === 'declined') record.outcome = 'declined'
  else if (fields.outcome === 'completed') record.outcome = 'completed'
  if (typeof fields.summary === 'string' && fields.summary !== '') record.summary = fields.summary
  const artifacts = artifactRecords(fields.artifacts)
  if (artifacts !== undefined) record.artifacts = artifacts
  const files = fileRecords(fields.files)
  if (files !== undefined) record.files = files
  return record
}

/**
 * Build one structured record by its `kind`. The kind is part of the single
 * fields object so every record construction goes through this one switch.
 * @param {object} fields - record fields, including `kind`.
 * @returns {object} record with the stable shape for its kind.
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
 * @param {{ deriveMessages?: () => unknown }} session - live Session.
 * @returns {readonly object[]} messages in surface order.
 */
function messagesOf(session) {
  const messages = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : undefined
  return Array.isArray(messages) ? messages : []
}

/**
 * Find one machine record of `kind` in a message's text blocks.
 * @param {{ content?: readonly object[] }} message - one derived message.
 * @param {string} kind - expected `kind` value.
 * @returns {object | undefined} parsed record.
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
    if (parsed !== null && typeof parsed === 'object' && parsed.kind === kind) return parsed
  }
  return undefined
}

/**
 * The durable request identity of a delivered user message.
 * @param {{ source?: object }} message - one derived message.
 * @returns {string | undefined} `source.rpcId`.
 */
function rpcIdOf(message) {
  const rpcId = message?.source?.rpcId
  return typeof rpcId === 'string' ? rpcId : undefined
}

/** Public helpers and constants for this module. */
export const records = Object.freeze({
  RECORD_KIND,
  RECORD_STATUS,
  remoteRecord,
  artifactRecords,
  REPORT_RPC_PREFIX,
  fileRecords,
  commissionLabel,
  selectionRecord,
  recordBlock,
  reportRpcId,
  reportRpcPart,
  recordOf,
  messagesOf,
  machineRecord,
  rpcIdOf,
})
