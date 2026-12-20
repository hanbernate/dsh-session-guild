/**
 * Receiver-side inbound route.
 *
 * The route is registered on the peer's existing `ctx.webServer`, or, when
 * `receiver.listen` is configured, on a dedicated HTTP(S) listener owned by the
 * plugin (a desktop host's own web server is loopback-only). Neither is a
 * second session system. Each request is handled as
 * `authn -> permission policy -> operation`:
 * - the auth provider maps the signed request to a principal;
 * - the policy decides whether the principal may publish to that workspace and
 *   which preset the agent gets;
 * - the operation creates an ordinary Session through `sessionController`,
 *   exactly like a local `guild_publish_commission`.
 *
 * Reports stay in the agent Session's own history and are read by the
 * publisher through status polling (or `guild_collect`).
 * @module dsh-session-guild/lib/p2p/receiver
 */

import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, readFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import http from 'node:http'
import https from 'node:https'
import { protocol as sharedProtocol, RemoteNodeError } from '../shared/protocol.js'
import { access as sharedAccess } from '../shared/access.js'
import { files as sharedFiles, fileFlow } from '../shared/files.js'
import { endpoints } from './endpoints.js'
import { records, recordExtra } from '../shared/records.js'
import { p2pExtra } from './extra.js'
import { remoteHelper } from '../shared/remote-helper.js'
import { reportHelper } from '../shared/report-helper.js'
import { sessions as sharedSessions } from '../shared/sessions.js'
import { signals } from '../shared/signals.js'
import { compat } from '../shared/compat.js'
import { guildServerClient } from '../guild-server/client.js'
import { common } from '../shared/common.js'

/**
 * @typedef {import('../runtime/contracts.js').GuildPrincipal} GuildPrincipal
 * @typedef {import('../../types/domain.js').HttpError} HttpError
 * @typedef {import('../../types/domain.js').CommissionRecord} CommissionRecord
 * @typedef {import('../../types/domain.js').RemoteInfo} RemoteInfo
 * @typedef {import('../../types/domain.js').RemoteStatusPayload} RemoteStatusPayload
 * @typedef {import('../../types/domain.js').GuildRuntime} GuildRuntime
 * @typedef {import('./ledger.js').LedgerEntry} LedgerEntry
 * @typedef {{
 *   type?: string,
 *   digest?: string,
 *   name?: string,
 *   bytes?: number,
 *   commissionId?: string,
 *   commission?: string,
 *   message?: string,
 *   title?: string,
 *   workspace?: string,
 *   sandboxPermission?: string,
 *   group?: unknown,
 *   access?: unknown,
 *   files?: unknown,
 *   client?: unknown,
 *   guild?: unknown,
 *   routing?: unknown,
 *   clientSessionId?: string,
 *   commissionSessionId?: string,
 *   round?: number,
 *   commissionIds?: unknown,
 *   commissions?: unknown,
 *   [key: string]: unknown,
 * }} ReceiverBody
 * @typedef {{
 *   req: import('node:http').IncomingMessage,
 *   res: import('node:http').ServerResponse,
 *   url?: URL,
 *   params?: Record<string, string>,
 *   body?: ReceiverBody,
 *   principal?: GuildPrincipal,
 * }} ReceiverRequest
 * @typedef {(context: ReceiverRequest) => unknown | Promise<unknown>} ReceiverHandler
 * @typedef {{ method: string, handler: ReceiverHandler }} EndpointHandler
 * @typedef {{ requestHash?: string, result?: Record<string, unknown>, error?: unknown }} PublishOutcome
 * @typedef {{
 *   round: number,
 *   summary: string,
 *   outcome: 'ask' | 'accepted' | 'declined' | 'completed',
 *   reportSeq?: number,
 *   artifacts: unknown[],
 *   files: unknown[],
 *   extra?: import('../../types/domain.js').RemoteExtra,
 *   suggestedWorkspace?: string,
 *   workspaceDescriptionUpdatedAt?: string,
 * }} ReportSnapshot
 * @typedef {{
 *   round: number,
 *   workspace?: unknown,
 *   workspacePath?: unknown,
 *   sandboxPermission?: unknown,
 *   implementation?: string,
 *   delivery?: string,
 *   commissionFiles?: unknown,
 *   group?: string,
 *   access?: unknown,
 * }} CommissionSnapshot
 * @typedef {{ id: string, name?: string, url?: string, [key: string]: unknown }} ReceiverPeer
 * @typedef {{
 *   events?: (input: unknown, signal?: AbortSignal) => Promise<{
 *     records?: Array<{ event?: { data?: { content?: unknown, message?: { content?: unknown } } } }>,
 *   } | undefined>,
 *   create?: (input: { workspaceId?: unknown }) => Promise<{ sessionId?: unknown } | undefined>,
 *   prompt?: (input: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>,
 *   [key: string]: unknown,
 * }} ReceiverController
 * @typedef {ReturnType<typeof import('../runtime/workspaces.js').workspaces.createWorkspaces>} ReceiverWorkspaces
 * @typedef {ReturnType<typeof import('../runtime/cache.js').cache.createCommissionCache>} ReceiverCache
 * @typedef {import('./ledger.js').P2PCommissionLedger} ReceiverLedger
 * @typedef {import('../runtime/auth.js').SignedRequestAuth} ReceiverAuth
 * @typedef {import('../runtime/contracts.js').PermissionPolicy} ReceiverPolicy
 * @typedef {ReturnType<typeof import('./blobs.js').blobs.createBlobStore>} ReceiverBlobs
 */

/**
 * Pick a bind address when `receiver.listen.host` is omitted: the first
 * non-loopback IPv4, preferring a private LAN range. The chosen address is
 * logged so the peer's `url` can name it; an explicit host always wins.
 */
function autoListenHost() {
  /** @type {string[]} */
  const candidates = []
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      const family = /** @type {string | number} */ (address.family)
      if ((family !== 'IPv4' && family !== 4) || address.internal === true) continue
      candidates.push(address.address)
    }
  }
  return candidates.find(address => address.startsWith('192.168.'))
    ?? candidates.find(address => address.startsWith('10.'))
    ?? candidates.find(address => /^172\.(1[6-9]|2\d|3[01])\./u.test(address))
    ?? candidates[0]
    ?? '127.0.0.1'
}

/** Commission ids are used as path segments and keys; keep one safe shape everywhere. */
const COMMISSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function validCommissionId(value) {
  return typeof value === 'string' && COMMISSION_ID_RE.test(value)
}

/**
 * Whether every raw file entry is a complete envelope. `normalizeFiles`
 * drops malformed entries and also deduplicates identical ones, so comparing
 * its length with the raw list would misreport a duplicate as malformed.
 */
/**
 * @param {unknown[]} values
 * @returns {boolean}
 */
function rawFileEnvelopesValid(values) {
  return values.every(value => sharedProtocol.normalizeFiles([value], 1).length === 1)
}

/**
 * JSON response helper.
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} payload
 * @param {Record<string, string | number>} [extra]
 * @returns {void}
 */
function json(res, status, payload, extra = {}) {
  const text = `${JSON.stringify(payload)}\n`
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
    ...extra,
  })
  res.end(text)
}

/**
 * Error with an HTTP status and a machine code.
 * @param {number} status
 * @param {string} code
 * @param {string} message
 * @returns {HttpError}
 */
function httpError(status, code, message) {
  const error = /** @type {HttpError} */ (new Error(message))
  error.status = status
  error.code = code
  return error
}

/**
 * @param {unknown} error
 * @returns {error is HttpError}
 */
function isHttpError(error) {
  return error instanceof Error && /** @type {{ status?: unknown }} */ (error).status !== undefined
}

/**
 * @param {import('../runtime/auth.js').AuthenticateResult} result
 * @returns {result is { principal: GuildPrincipal }}
 */
function hasAuthenticatedPrincipal(result) {
  return 'principal' in result && result.principal !== undefined
}

/**
 * Answer a rejected streamed upload without buffering its body. The response
 * is flushed first, then the still-open request is dropped with the connection
 * so a client that keeps sending cannot pin the socket forever.
 */
/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} code
 * @param {string} message
 */
function rejectUpload(req, res, status, code, message) {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    try {
      req.destroy()
    } catch {
      // Best effort.
    }
    try {
      res.destroy()
    } catch {
      // Best effort.
    }
    return
  }
  res.once('finish', () => {
    if (!req.complete && !req.destroyed) {
      try {
        req.destroy()
      } catch {
        // Best effort.
      }
    }
  })
  json(res, status, { ok: false, code, error: message }, { connection: 'close' })
}

/**
 * Read a JSON request body with a byte limit.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} limit
 * @returns {Promise<string>}
 */
function readRequestBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    req.on('data', chunk => {
      if (tooLarge) return
      size += chunk.length
      if (size > limit) {
        tooLarge = true
        chunks.length = 0
        req.resume()
        reject(httpError(413, 'request', `请求体超过 ${limit} 字节上限；缩小委托或调大 receiver.maxBodyBytes`))
        return
      }
      chunks.push(chunk)
    })
    req.on('error', error => reject(error))
    req.on('end', () => {
      if (tooLarge) return
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
  })
}

/**
 * Parse the already-read body; the signature covers the raw text, not this object.
 * @param {string} text
 * @returns {ReceiverBody}
 */
function parseJsonBody(text) {
  if (text.trim() === '') return {}
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw httpError(400, 'request', `请求体不是合法 JSON：${common.errorText(error)}`)
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw httpError(400, 'request', '请求体不是 JSON 对象')
  }
  return parsed
}
/**
 * Fold all commission/report blocks of one commission in message order:
 * commission blocks open/reset a round (a same-round append answers a pending
 * question and opens no round), report blocks apply as in-round events with
 * `reportSeq` deduplication. Returns the state the status route reports.
 * @param {readonly unknown[]} messages
 * @param {string} commissionId
 * @returns {{
 *   round: number,
 *   acceptance: 'pending' | 'accepted',
 *   question?: { text: string, askedAt: number },
 *   reportSeq: number,
 *   latest?: ReportSnapshot,
 * }}
 */
function reportStateOf(messages, commissionId) {
  let round = 0
  let acceptance = /** @type {'pending' | 'accepted'} */ ('pending')
  /** @type {{ text: string, askedAt: number } | undefined} */
  let question
  let reportSeq = 0
  /** @type {ReportSnapshot | undefined} */
  let latest
  let terminal = false
  for (const message of messages ?? []) {
    const commission = records.machineRecord(message, records.RECORD_KIND.Commission)
    if (commission !== undefined && String(commission.commissionId) === String(commissionId)) {
      const blockRound = Number.isSafeInteger(commission.round) && commission.round > 0 ? commission.round : 1
      if (blockRound > round) {
        round = blockRound
        acceptance = 'pending'
        question = undefined
        reportSeq = 0
        latest = undefined
        terminal = false
      } else if (blockRound === round) {
        // Same-round append/steer: it answers a pending question and opens no round.
        question = undefined
      }
      continue
    }
    const report = records.machineRecord(message, records.RECORD_KIND.Report)
    if (report === undefined || String(report.commissionId) !== String(commissionId)) continue
    const reportRound = Number.isSafeInteger(report.round) && report.round > 0 ? report.round : 1
    if (reportRound < round) continue
    if (reportRound > round) {
      round = reportRound
      acceptance = 'pending'
      question = undefined
      reportSeq = 0
      latest = undefined
      terminal = false
    }
    const rawSeq = report.reportSeq
    const seq = typeof rawSeq === 'number' && Number.isSafeInteger(rawSeq) && rawSeq > 0 ? rawSeq : reportSeq + 1
    if (seq <= reportSeq) continue
    const outcome = sharedProtocol.normalizeReportOutcome(report.outcome) ?? 'completed'
    if (terminal && outcome !== 'completed' && outcome !== 'declined') continue
    reportSeq = seq
    const summary = typeof report.summary === 'string' ? report.summary : ''
    const reportResult = reportHelper.reportOf(report)
    if (outcome === 'ask') {
      question = {
        text: summary,
        askedAt: typeof report.askedAt === 'number' && Number.isFinite(report.askedAt)
          ? report.askedAt
          : Date.now(),
      }
      if (acceptance !== 'accepted') acceptance = 'pending'
      latest = {
        round,
        summary,
        outcome,
        reportSeq,
        artifacts: [],
        files: [],
        ...(reportResult === undefined ? {} : { extra: { report: reportResult } }),
      }
    } else if (outcome === 'accepted') {
      acceptance = 'accepted'
      latest = {
        round,
        summary,
        outcome,
        reportSeq,
        artifacts: [],
        files: [],
        ...(reportResult === undefined ? {} : { extra: { report: reportResult } }),
      }
    } else {
      terminal = true
      question = undefined
      const artifacts = outcome === 'completed' && Array.isArray(report.artifacts) ? report.artifacts : []
      const files = outcome === 'completed' ? (records.fileRecords(report.files) ?? []) : []
      const suggestedWorkspace = typeof report.suggestedWorkspace === 'string' && report.suggestedWorkspace.trim() !== ''
        ? report.suggestedWorkspace.trim()
        : undefined
      const workspaceDescriptionUpdatedAt = typeof report.workspaceDescriptionUpdatedAt === 'string'
        && report.workspaceDescriptionUpdatedAt.trim() !== ''
        ? report.workspaceDescriptionUpdatedAt.trim()
        : undefined
      latest = {
        round,
        summary,
        outcome,
        reportSeq,
        artifacts,
        // The status route hands the publisher the same file references the
        // report carried; the receiver resolves each location through its
        // registered protocol.
        files,
        ...(reportResult === undefined ? {} : { extra: { report: reportResult } }),
        ...(suggestedWorkspace === undefined ? {} : { suggestedWorkspace }),
        ...(workspaceDescriptionUpdatedAt === undefined ? {} : { workspaceDescriptionUpdatedAt }),
      }
    }
  }
  return {
    round: round > 0 ? round : 1,
    acceptance,
    ...(question === undefined ? {} : { question }),
    reportSeq,
    ...(latest === undefined ? {} : { latest }),
  }
}

/**
 * Highest-round commission block for one commission, from model-visible messages.
 * @param {readonly unknown[]} messages
 * @param {string} commissionId
 * @returns {CommissionSnapshot | undefined}
 */
function findCommission(messages, commissionId) {
  /** @type {CommissionSnapshot | undefined} */
  let found
  for (const message of messages ?? []) {
    const commission = records.machineRecord(message, records.RECORD_KIND.Commission)
    if (commission === undefined || String(commission.commissionId) !== String(commissionId)) continue
    const round = Number.isSafeInteger(commission.round) && commission.round > 0 ? commission.round : 1
    if (found !== undefined && round < found.round) continue
    let group
    let access
    try {
      const blockExtra = recordExtra.extraOf(commission)
      group = sharedAccess.normalizeGroup(blockExtra.group)
      if (blockExtra.access !== undefined && blockExtra.access !== null) access = sharedAccess.normalizeAccess(blockExtra.access)
    } catch {
      // A malformed historical block does not hide the commission itself.
    }
    found = {
      round,
      workspace: commission.workspace,
      workspacePath: commission.workspacePath,
      sandboxPermission: commission.sandboxPermission,
      ...(typeof commission.implementation === 'string' && commission.implementation !== ''
        ? { implementation: commission.implementation }
        : {}),
      ...(typeof commission.delivery === 'string' && commission.delivery !== ''
        ? { delivery: commission.delivery }
        : {}),
      ...(Array.isArray(commission.files) && commission.files.length > 0
        ? { commissionFiles: commission.files }
        : {}),
      ...(group === undefined ? {} : { group }),
      ...(access === undefined ? {} : { access }),
    }
  }
  return found
}

/**
 * Highest-round raw `guild.commission` record for one commission.
 * @param {readonly unknown[]} messages
 * @param {string} commissionId
 * @returns {Record<string, unknown> | undefined}
 */
function findCommissionRecord(messages, commissionId) {
  let found
  for (const message of messages ?? []) {
    const commission = records.machineRecord(message, records.RECORD_KIND.Commission)
    if (commission === undefined || String(commission.commissionId) !== String(commissionId)) continue
    const round = Number.isSafeInteger(commission.round) && commission.round > 0 ? commission.round : 1
    if (found !== undefined && round < found.round) continue
    found = { round, commission }
  }
  return found?.commission
}

/**
 * Every remote node id a commission record attributes the work to.
 * @param {Record<string, unknown>} record
 * @returns {Set<string>}
 */
function commissionOwnerIds(record) {
  /** @type {Set<string>} */
  const ids = new Set()
  const add = value => {
    if (typeof value === 'string' && value !== '') ids.add(value)
  }
  const extra = recordExtra.extraOf(record)
  const remote = extra.remote
  if (remote !== null && typeof remote === 'object') {
    const info = /** @type {RemoteInfo} */ (remote)
    add(info.node)
    add(info.nodeId)
    add(info.client?.nodeId)
    add(info.client?.id)
    add(info.guild?.nodeId)
    add(info.server)
  }
  add(record?.clientId)
  add(record?.nodeId)
  return ids
}

/**
 * Non-perNode compatibility fallback: only accept a self-reported session id
 * when that session holds this commission's record and attributes it to the
 * calling principal. A bare session id is never enough.
 * @param {{
 *   messages: readonly unknown[],
 *   sessionId: string,
 *   commissionId: string,
 *   principal: GuildPrincipal,
 *   cachedRecord?: CommissionRecord,
 * }} input
 * @returns {boolean}
 */
function fallbackSessionOwnedByPrincipal({
  messages,
  sessionId,
  commissionId,
  principal,
  cachedRecord,
}) {
  const principalId = typeof principal?.id === 'string' ? principal.id : ''
  if (principalId === '') return false
  const record = findCommissionRecord(messages, commissionId)
  const owners = new Set()
  if (record !== undefined) {
    if (typeof record.commissionSessionId === 'string' && record.commissionSessionId !== ''
      && record.commissionSessionId !== sessionId) return false
    for (const owner of commissionOwnerIds(record)) owners.add(owner)
  }
  const cachedMatches = cachedRecord !== undefined && String(cachedRecord.id) === String(commissionId)
  if (cachedMatches) {
    if (typeof cachedRecord.commissionSessionId === 'string' && cachedRecord.commissionSessionId !== ''
      && cachedRecord.commissionSessionId !== sessionId) return false
    for (const owner of commissionOwnerIds(cachedRecord)) owners.add(owner)
  }
  if (record === undefined && !cachedMatches) return false
  return owners.has(principalId)
}

/**
 * Read a cold session's message-aligned history into the same `{ content }`
 * shape `deriveMessages()` gives a live session.
 * @param {ReceiverController} controller
 * @param {string} sessionId
 * @returns {Promise<Array<{ content: unknown[] }>>}
 */
async function coldMessages(controller, sessionId) {
  const page = await controller.events({
    address: { kind: 'session', sessionId },
    maxMessages: 500,
  }, signals.commitSignal())
  const messages = []
  for (const row of page?.records ?? []) {
    const data = row?.event?.data
    const content = Array.isArray(data?.content)
      ? data.content
      : Array.isArray(data?.message?.content)
        ? data.message.content
        : undefined
    if (content !== undefined) messages.push({ content })
  }
  return messages
}

/**
 * Build the receiver handler.
 * @param {{
 *   settings: GuildRuntime['settings'],
 *   logger?: import('../../types/host.js').Logger,
 *   controller?: ReceiverController,
 *   registry?: object,
 *   fileUploads?: object,
 *   attachments?: object,
 *   fs?: object,
 *   webServer?: object,
 *   workspaces: ReceiverWorkspaces,
 *   sessions: object,
 *   permissions: object,
 *   cache: ReceiverCache,
 *   ledger: ReceiverLedger,
 *   auth: ReceiverAuth,
 *   policy: ReceiverPolicy,
 *   blobs?: ReceiverBlobs,
 *   identity?: import('../../types/domain.js').AuthIdentity,
 *   fileProtocols?: object,
 * }} deps
 */
function createRemoteControl(deps) {
  const {
    settings,
    logger,
    controller,
    registry,
    fileUploads,
    attachments,
    fs,
    webServer,
    workspaces,
    sessions,
    permissions,
    cache,
    ledger,
    auth,
    policy,
    blobs,
    identity,
    fileProtocols,
  } = deps
  const receiver = settings.receiver
  /**
   * commissionId -> in-flight publish promise (a retry while the first is running joins it).
   * @type {Map<string, Promise<PublishOutcome>>}
   */
  const pendingPublishes = new Map()

  /** Minimal node identity used by `node` fields (matching the guild-api NodeRef). */
  function nodeRef() {
    return { id: receiver.nodeId, name: receiver.nodeName }
  }

  /**
   * Description facts for one local workspace: the exposure entry's
   * description/`descriptionUpdatedAt` first, then the registry descriptor's
   * own fields when a description provider supplies them.
   * @param {Record<string, unknown>} workspace - registry descriptor.
   * @returns {{ description: string, descriptionUpdatedAt?: string }}
   */
  function workspaceDescriptionOf(workspace) {
    const exposed = receiver.allowedWorkspaces ?? []
    const entry = exposed.find(item => String(item.id) === String(workspace.id))
    const description = typeof entry?.description === 'string' && entry.description !== ''
      ? entry.description
      : (typeof workspace.description === 'string' ? workspace.description : '')
    const updatedAt = typeof entry?.descriptionUpdatedAt === 'string' && entry.descriptionUpdatedAt.trim() !== ''
      ? entry.descriptionUpdatedAt.trim()
      : (typeof workspace.descriptionUpdatedAt === 'string' && workspace.descriptionUpdatedAt.trim() !== ''
        ? workspace.descriptionUpdatedAt.trim()
        : undefined)
    return {
      description,
      ...(updatedAt === undefined ? {} : { descriptionUpdatedAt: updatedAt }),
    }
  }

  /** Workspaces this node exposes, with configured descriptions. */
  function exposedWorkspaceRows() {
    if (registry === undefined || typeof registry.list !== 'function') return []
    const exposed = receiver.allowedWorkspaces ?? []
    const byId = new Map(exposed.map(entry => [String(entry.id), entry]))
    return registry.list()
      .filter(workspace => exposed.length === 0 || byId.has(String(workspace.id)))
      .map(workspace => {
        const info = workspaceDescriptionOf(/** @type {Record<string, unknown>} */ (workspace))
        return {
          id: String(workspace.id),
          title: String(workspace.title ?? ''),
          description: info.description,
          ...(info.descriptionUpdatedAt === undefined ? {} : { descriptionUpdatedAt: info.descriptionUpdatedAt }),
        }
      })
  }

  /** Resolve the workspace on this peer, rejecting with the local list on a miss. */
  async function localWorkspace(selector) {
    try {
      return await workspaces.matchWorkspace(selector)
    } catch (error) {
      throw httpError(400, 'request', common.errorText(error))
    }
  }

  /**
   * Normalize and prefetch the attachments one Guild Server event references.
   *
   * Text travels in status responses; bytes do not. Each file reference is resolved through
   * the registered file protocol (the bundled `guild-server` protocol pulls
   * from `GET /commissions/{commissionId}/blobs/{digest}`) before
   * `acceptCommission`/`appendCommission` runs, so a failed location does not create an
   * agent session. A failure rejects with the file name, digest and reason; the
   * caller turns it into a declined report.
   * @param {ReceiverPeer} peer - configured guild-server implementation.
   * @param {string} commissionId - commission the event belongs to.
   * @param {string} guildId - Guild Server blob namespace.
   * @param {unknown} rawFiles - event `files` array.
   * @returns {Promise<{
   *   files: Array<import('../../types/domain.js').FileRef>,
   *   pulls: Array<{ source: object, extra?: unknown }>,
   * }>} normalized
   *   references plus the already-pulled local sources for staging.
   */
  async function prefetchEventFiles(peer, commissionId, guildId, rawFiles) {
    const limits = sharedFiles.fileLimitsOf(receiver)
    const source = Array.isArray(rawFiles) ? rawFiles : []
    if (!rawFileEnvelopesValid(source)) {
      throw new Error('附件描述不完整：每个条目需要 name 和 location.protocol')
    }
    const files = sharedProtocol.normalizeFiles(source, limits.maxFilesPerSet + 1)
    if (files.length > limits.maxFilesPerSet) {
      throw new Error(`附件数量 ${files.length} 超过本机 receiver.maxFilesPerSet（${limits.maxFilesPerSet}）`)
    }
    if (files.length === 0) return { files, pulls: [] }
    if (receiver.acceptFiles === false) throw new Error('本机 receiver.acceptFiles 为 false，不接受附件')
    let total = 0
    for (const file of files) if (Number.isSafeInteger(file.bytes)) total += file.bytes
    if (total > limits.maxFileSetBytes) {
      throw new Error(`附件合计 ${total} B 超过本机 receiver.maxFileSetBytes（${limits.maxFileSetBytes} B）`)
    }
    const request = { peerId: peer.id, commissionId, namespace: guildId, sameNode: false, limits }
    const pulls = []
    for (const file of files) {
      try {
        pulls.push(await fileFlow.pullFileSource({
          protocols: fileProtocols,
          file,
          request,
          signal: signals.commitSignal(),
        }))
      } catch (error) {
        const locationExtra = /** @type {{ digest?: unknown } | undefined} */ (file.location?.extra)
        const digest = locationExtra?.digest
        const label = typeof digest === 'string' && digest !== ''
          ? `${file.name}（${digest}）`
          : file.name
        throw new Error(`${label}：${common.errorText(error)}`, { cause: error })
      }
    }
    return { files, pulls }
  }

  /**
   * End a commission whose attachments could not be fetched: the Guild Server records a
   * declined round and the commission does not hang waiting for a session that was
   * never created. The report is best effort; a second failure is logged.
   */
  /**
   * @param {ReceiverPeer} peer
   * @param {string} commissionId
   * @param {number} round
   * @param {string} reason
   * @returns {Promise<boolean>}
   */
  async function declineRelayedCommission(peer, commissionId, round, reason) {
    const summary = `附件拉取失败：${reason}`
    logger?.warn?.(`session-guild: 来自 Guild Server「${peer.id}」的委托 ${commissionId} 未被接收：${summary}`)
    try {
      await guildServerClient.report(/** @type {import('../../types/domain.js').NormalizedTarget} */ (peer), commissionId, {
        round: Number.isSafeInteger(round) && round > 0 ? round : 1,
        reportSeq: 1,
        status: records.RECORD_STATUS.Declined,
        summary,
      }, identity)
    } catch (error) {
      logger?.warn?.(`session-guild: 无法向 Guild Server「${peer.id}」回报已拒绝的委托 ${commissionId}：${common.errorText(error)}`)
    }
    return true
  }

  /**
   * Session messages for status, live first and cold second.
   * @param {string} sessionId
   * @returns {Promise<{ messages: readonly unknown[], live: unknown }>}
   */
  async function messagesFor(sessionId) {
    const live = await sessions.liveSession(sessionId)
    if (live !== undefined) return { messages: records.messagesOf(live), live }
    if (controller === undefined || typeof controller.events !== 'function') {
      throw httpError(503, 'server', 'sessionController.events 不可用，节点无法读取自己的会话历史')
    }
    try {
      return { messages: await coldMessages(controller, sessionId), live: undefined }
    } catch (error) {
      if (error instanceof RemoteNodeError) throw error
      throw httpError(404, 'not-found', `session ${sessionId} 不存在或不可读：${common.errorText(error)}`)
    }
  }

  /**
   * One commission's current status.
   * @param {{ commissionId: string, sessionId?: string, principal: GuildPrincipal }} request
   * @returns {Promise<RemoteStatusPayload & { ok: true }>}
   */
  async function statusOfCommission({ commissionId, sessionId, principal }) {
    const entry = await ledger.get(commissionId)
    await authorizeCommission(entry, principal, commissionId)
    const recordedSessionId = typeof entry?.commissionSessionId === 'string' && entry.commissionSessionId !== ''
      ? entry.commissionSessionId
      : undefined
    if (auth.perNode && recordedSessionId === undefined) {
      throw httpError(404, 'not-found', `本机台账中的委托 ${commissionId} 缺少 commissionSessionId，无法定位会话`)
    }
    const requestedSessionId = typeof sessionId === 'string' ? sessionId : ''
    const id = recordedSessionId ?? requestedSessionId
    if (typeof id !== 'string' || id === '') {
      throw httpError(404, 'not-found', `本机台账中没有委托 ${commissionId} 的 commissionSession；请先发布它`)
    }
    const { messages, live } = await messagesFor(id)
    if (recordedSessionId === undefined) {
      const cachedRecord = cache?.byAgent?.(id)
      const owned = fallbackSessionOwnedByPrincipal({
        messages,
        sessionId: id,
        commissionId,
        principal,
        cachedRecord,
      })
      if (!owned) {
        throw httpError(404, 'not-found', `会话 ${id} 中没有属于节点「${principal?.id ?? ''}」的委托 ${commissionId} 记录`)
      }
    }
    const folded = reportStateOf(messages, commissionId)
    const commission = findCommission(messages, commissionId)
    if (folded.latest === undefined && commission === undefined && entry === undefined) {
      throw httpError(404, 'not-found', `会话 ${id} 中没有委托 ${commissionId} 的记录`)
    }
    const cached = typeof cache?.get === 'function' ? cache.get(commissionId) : undefined
    const currentRound = Math.max(
      Number.isSafeInteger(commission?.round) && commission.round > 0 ? commission.round : 1,
      Number.isSafeInteger(entry?.round) && entry.round > 0 ? entry.round : 1,
      Number.isSafeInteger(cached?.round) && cached.round > 0 ? cached.round : 1,
    )
    // A report belongs to the round whose commission block it follows. After
    // an append opens a newer round, the previous round's report must not keep
    // answering the status query as a fresh completion.
    const fresh = folded.round >= currentRound
      ? folded
      : {
          round: currentRound,
          acceptance: /** @type {'pending'} */ ('pending'),
          question: undefined,
          reportSeq: 0,
          latest: undefined,
        }
    let acceptance = fresh.acceptance
    let question = fresh.question
    let reportSeq = fresh.reportSeq
    let latest = fresh.latest
    if (cached !== undefined && (Number(cached.round) || 1) === currentRound) {
      const cachedSeq = Number.isSafeInteger(cached.reportSeq) && cached.reportSeq > 0 ? cached.reportSeq : 0
      if (cachedSeq > reportSeq) {
        reportSeq = cachedSeq
        if (cached.acceptance === 'accepted' || cached.acceptance === 'pending') acceptance = cached.acceptance
        question = cached.question
        if (cached.status === records.RECORD_STATUS.Completed || cached.status === records.RECORD_STATUS.Declined) {
          const cachedReport = reportHelper.reportOf(cached)
          latest = {
            round: currentRound,
            summary: typeof cached.summary === 'string' ? cached.summary : '',
            outcome: /** @type {'completed' | 'declined'} */ (cached.status),
            reportSeq,
            artifacts: Array.isArray(cached.artifacts) ? cached.artifacts : [],
            files: Array.isArray(cached.files) ? cached.files : [],
            ...(cachedReport === undefined ? {} : { extra: { report: cachedReport } }),
            ...(typeof cached.suggestedWorkspace === 'string' ? { suggestedWorkspace: cached.suggestedWorkspace } : {}),
            ...(typeof cached.workspaceDescriptionUpdatedAt === 'string'
              ? { workspaceDescriptionUpdatedAt: cached.workspaceDescriptionUpdatedAt }
              : {}),
          }
        } else if (cached.question !== undefined) {
          latest = {
            round: currentRound,
            summary: cached.question.text,
            outcome: 'ask',
            reportSeq,
            artifacts: [],
            files: [],
          }
          question = cached.question
        } else if (cached.acceptance === 'accepted') {
          latest = {
            round: currentRound,
            summary: '',
            outcome: 'accepted',
            reportSeq,
            artifacts: [],
            files: [],
          }
        }
      } else if (cachedSeq === reportSeq && cached.question === undefined) {
        // A same-round append answered the pending question in the live cache.
        question = undefined
      }
    }
    const freshOutcome = latest !== undefined
      && (latest.outcome === 'completed' || latest.outcome === 'declined')
      ? latest.outcome
      : undefined
    const state = await compat.sessionState(controller, id, signals.commitSignal())
    let title
    if (live !== undefined) title = await sessions.sessionTitleOf(id)
    const group = commission?.group ?? (typeof entry?.group === 'string' ? entry.group : undefined)
    const access = commission?.access ?? (entry?.access !== undefined ? entry.access : undefined)
    return {
      ok: true,
      commissionId,
      commissionSessionId: id,
      status: freshOutcome ?? records.RECORD_STATUS.InProgress,
      round: latest?.round ?? currentRound,
      acceptance,
      question: question === undefined ? null : question,
      ...(reportSeq > 0 ? { reportSeq } : {}),
      ...(latest === undefined ? {} : {
        summary: latest.summary,
        outcome: latest.outcome,
        ...(latest.artifacts.length === 0 ? {} : { artifacts: latest.artifacts }),
        ...(latest.files.length === 0 ? {} : { files: latest.files }),
        ...(latest.extra === undefined ? {} : { extra: latest.extra }),
        ...(latest.suggestedWorkspace === undefined ? {} : { suggestedWorkspace: latest.suggestedWorkspace }),
        ...(latest.workspaceDescriptionUpdatedAt === undefined
          ? {}
          : { workspaceDescriptionUpdatedAt: latest.workspaceDescriptionUpdatedAt }),
      }),
      ...(title === undefined ? {} : { title }),
      ...(commission?.workspace === undefined ? {} : { workspace: commission.workspace }),
      ...(commission?.workspacePath === undefined ? {} : { workspacePath: commission.workspacePath }),
      ...(commission?.sandboxPermission === undefined ? {} : { sandboxPermission: commission.sandboxPermission }),
      ...(commission?.implementation === undefined ? {} : { implementation: commission.implementation }),
      ...(commission?.delivery === undefined ? {} : { delivery: commission.delivery }),
      ...(commission?.commissionFiles === undefined ? {} : { commissionFiles: commission.commissionFiles }),
      ...(group === undefined ? {} : { group }),
      ...(access === undefined ? {} : { access }),
      archived: workspaces.archivedIds().includes(id),
      running: state?.running === true,
      active: state?.active === true,
      checkedAt: Date.now(),
    }
  }

  /**
   * Publish one commission: create the ordinary commission session and deliver it.
   * @param {ReceiverBody} body
   * @param {GuildPrincipal} principal
   * @param {{
   *   serverPeerId?: string,
   *   fileContext?: Record<string, unknown>,
   *   prefetched?: Array<{ source: object, extra?: unknown }>,
   * }} [options]
   * @returns {Promise<Record<string, unknown>>}
   */
  async function acceptCommission(body, principal, options = {}) {
    const commissionId = typeof body.commissionId === 'string' ? body.commissionId.trim() : ''
    if (!validCommissionId(commissionId)) {
      throw httpError(400, 'request', 'commissionId 必填，且必须是安全的 id')
    }
    const commissionText = typeof body.commission === 'string' ? body.commission.trim() : ''
    if (commissionText === '') throw httpError(400, 'request', 'commission 不能为空')
    let routing
    try {
      routing = sharedProtocol.normalizeRouting(body.routing, { required: true })
    } catch (error) {
      throw httpError(400, 'request', common.errorText(error))
    }
    if (routing === undefined) throw httpError(400, 'request', 'routing 必填')
    // `client` is the original commissionClient (display and receive policy);
    // `guild` is the Guild Server that forwarded the request (report attribution).
    // Neither is an authentication
    // credential: the principal still comes only from X-Guild-Node.
    const clientInfo = sharedProtocol.normalizeClientInfo(body.client)
    const guildInfo = sharedProtocol.normalizeGuildInfo(body.guild)
    if (guildInfo?.nodeId !== undefined && guildInfo.nodeId !== principal.id) {
      throw httpError(403, 'forbidden', `guild.nodeId「${guildInfo.nodeId}」必须与已认证的 X-Guild-Node「${principal.id}」一致`)
    }
    const guildId = guildInfo?.nodeId ?? principal.id
    let group
    let access
    try {
      group = sharedAccess.normalizeGroup(body.group)
      const requestedAccess = sharedAccess.normalizeAccess(body.access)
      access = group === undefined ? sharedAccess.accessWithoutGroup(requestedAccess) : requestedAccess
    } catch (error) {
      throw httpError(400, 'request', common.errorText(error))
    }
    const requestedSandboxPermission = typeof body.sandboxPermission === 'string' && body.sandboxPermission.trim() !== ''
      ? body.sandboxPermission.trim()
      : null
    // Validate the file-reference envelopes before policy and creation; each
    // referenced location is pulled later through its registered protocol.
    const rawFiles = Array.isArray(body.files) ? body.files : []
    // Parse at most one past the local limit so "too many" is distinguishable
    // from a malformed entry, and so the cap comes from receiver config only.
    if (!rawFileEnvelopesValid(rawFiles)) {
      throw httpError(400, 'request', 'files 的每个条目都必须有 name 和 location.protocol')
    }
    const files = sharedProtocol.normalizeFiles(rawFiles, receiver.maxFilesPerSet + 1)
    if (files.length > receiver.maxFilesPerSet) {
      throw httpError(400, 'request', `文件过多：${files.length} > receiver.maxFilesPerSet（${receiver.maxFilesPerSet}）`)
    }
    let fileBytes = 0
    for (const file of files) if (Number.isSafeInteger(file.bytes)) fileBytes += file.bytes
    if (fileBytes > receiver.maxFileSetBytes) {
      throw httpError(413, 'request', `文件合计 ${fileBytes} B > receiver.maxFileSetBytes（${receiver.maxFileSetBytes}）`)
    }
    if (files.length > 0) {
      if (receiver.acceptFiles === false) {
        throw httpError(403, 'files-disabled', '本节点不接受文件传输（receiver.acceptFiles 为 false）')
      }
      if (typeof fileUploads?.uploadStream !== 'function') {
        throw httpError(503, 'files-unsupported', '本节点无法暂存文件附件（缺少 fileUploads.uploadStream）')
      }
    }
    await authorizeReferencedBlobs({ commissionId, files, principal })
    const workspace = await localWorkspace(body.workspace)
    const decision = await policy.evaluate({
      principal,
      action: 'publish',
      resource: { workspaceId: String(workspace.id) },
      requestedSandboxPermission,
    })
    if (!decision.allow) {
      throw httpError(decision.code === 'forbidden' || decision.code === 'over-ceiling' ? 403 : 400, decision.code ?? 'forbidden', decision.reason ?? '权限被拒绝')
    }

    const requestHash = createHash('sha256')
      .update(JSON.stringify({
        workspace: String(workspace.id),
        commission: commissionText,
        title: String(body.title ?? ''),
        sandboxPermission: requestedSandboxPermission,
        group: group ?? null,
        access,
        client: clientInfo ?? null,
        guild: guildInfo ?? null,
        routing,
        files,
      }))
      .digest('hex')
    // A retry while the first request is still creating/prompting must join
    // that in-flight attempt, not race it. Reserve the id synchronously here,
    // before the first await, so two concurrent publishes of the same id
    // cannot both observe an empty ledger and create two Sessions.
    const pending = pendingPublishes.get(commissionId)
    if (pending !== undefined) {
      const outcome = await pending
      if (outcome.error !== undefined) throw outcome.error
      if (outcome.requestHash !== undefined && outcome.requestHash !== requestHash) {
        throw httpError(409, 'conflict', `委托 ${commissionId} 已被接受，但内容不同`)
      }
      return outcome.result
    }
    /** @type {(outcome: PublishOutcome) => void} */
    let settle
    /** @type {Promise<PublishOutcome>} */
    const gate = new Promise(resolve => { settle = resolve })
    pendingPublishes.set(commissionId, gate)
    /** @type {PublishOutcome | undefined} */
    let outcome
    try {
      const existing = await ledger.get(commissionId)
      if (existing !== undefined) {
        if (typeof existing.requestHash === 'string' && existing.requestHash !== requestHash) {
          throw httpError(409, 'conflict', `委托 ${commissionId} 已被接受，但内容不同`)
        }
        const result = {
          ok: true,
          commissionId,
          commissionSessionId: existing.commissionSessionId,
          title: existing.title,
          workspace: { id: existing.workspaceId, title: existing.workspace },
          sandboxPermission: existing.sandboxPermission,
          ...(existing.group === undefined ? {} : { group: existing.group }),
          ...(existing.access === undefined ? {} : { access: existing.access }),
          duplicate: true,
          notes: ['该委托此前已被本机接收（幂等返回原会话）'],
        }
        outcome = {
          ...(typeof existing.requestHash === 'string' ? { requestHash: existing.requestHash } : {}),
          result,
        }
        return result
      }
      const result = await performAccept({
        body,
        principal,
        commissionId,
        commissionText,
        requestedSandboxPermission,
        workspace,
        decision,
        requestHash,
        files,
        clientInfo,
        guildInfo,
        guildId,
        group,
        access,
        routing,
        serverPeerId: options.serverPeerId,
        fileContext: options.fileContext ?? { principalId: principal.id },
        prefetched: options.prefetched,
      })
      outcome = { requestHash, result }
      return result
    } catch (error) {
      outcome = { requestHash, error }
      throw error
    } finally {
      settle(outcome ?? { requestHash, error: httpError(500, 'server', '委托处理未产生结果') })
      pendingPublishes.delete(commissionId)
    }
  }

  /**
   * The creation/delivery half of `acceptCommission`.
   * @param {{
   *   body: ReceiverBody,
   *   principal: GuildPrincipal,
   *   commissionId: string,
   *   commissionText: string,
   *   requestedSandboxPermission: string | null,
   *   workspace: Record<string, unknown>,
   *   decision: {
   *     allow?: boolean,
   *     code?: string,
   *     reason?: string,
   *     grantedPermission?: string,
   *     notes?: string[],
   *   },
   *   requestHash: string,
   *   files?: Array<import('../../types/domain.js').FileRef>,
   *   clientInfo?: object,
   *   guildInfo?: object,
   *   guildId: string,
   *   group?: string,
   *   access?: string,
   *   routing?: { reason: string, source: 'user_selected' | 'model_inferred' },
   *   serverPeerId?: string,
   *   fileContext?: Record<string, unknown>,
   *   prefetched?: Array<{ source: object, extra?: unknown }>,
   * }} input
   * @returns {Promise<Record<string, unknown>>}
   */
  async function performAccept({
    body,
    principal,
    commissionId,
    commissionText,
    requestedSandboxPermission,
    workspace,
    decision,
    requestHash,
    files = [],
    clientInfo,
    guildInfo,
    guildId,
    group,
    access,
    routing,
    serverPeerId,
    fileContext,
    prefetched,
  }) {
    if (controller === undefined) {
      throw httpError(503, 'server', '未挂载 sessionController，本节点无法创建 commissionSession')
    }
    const notes = [...(decision.notes ?? [])]
    const workspaceInfo = workspaceDescriptionOf(/** @type {Record<string, unknown>} */ (workspace))
    const created = await controller.create({ workspaceId: workspace.id })
    const sessionId = String(created?.sessionId ?? '')
    if (sessionId === '') {
      throw httpError(500, 'server', `controller.create 在「${workspace.title}」中没有返回 session id`)
    }
    const session = await sessions.waitForSession(sessionId)
    if (session === undefined) {
      throw httpError(500, 'server', `会话 ${sessionId} 已在「${workspace.title}」中创建，但始终没有就绪；请删除后重试`)
    }
    const applied = await permissions.applyPermission(
      session,
      { mode: 'explicit', name: decision.grantedPermission },
      undefined,
      notes,
    )
    const label = typeof body.title === 'string' && body.title.trim() !== '' ? body.title.trim() : records.commissionLabel({ commission: commissionText })
    // The target displays and judges the commission against the original commissionClient
    // (`client`), while report files are stored under the Guild Server that
    // will fetch them (`guild.nodeId`). Authentication stays principal-only.
    const clientTitle = clientInfo?.title
    const remotePeerId = clientInfo?.nodeId ?? (auth.perNode ? principal.id : 'node')
    const remotePeerName = clientInfo?.nodeName ?? (auth.perNode ? principal.name : '另一台机器')
    const clientBlock = {
      ...(clientInfo ?? {}),
      nodeId: remotePeerId,
      nodeName: remotePeerName,
      ...(clientInfo?.description === undefined ? {} : { description: clientInfo.description }),
    }
    const guildBlock = guildInfo === undefined
      ? undefined
      : {
          ...guildInfo,
          nodeId: guildId,
          nodeName: guildInfo.nodeName ?? (auth.perNode ? principal.name : 'guild'),
        }
    await sessions.renameSession(sessionId, sharedSessions.commissionSessionTitle(label, clientTitle ?? '另一台机器', settings.titleMaxBytes), notes)

    // Stage the transferred files into the new session before the requirement
    // lands, so the agent's first step already sees them.
    let fileParts = []
    let fileMetas = []
    if (files.length > 0) {
      try {
        const limits = sharedFiles.fileLimitsOf(receiver)
        const staged = await fileFlow.stageFileRefs({
          protocols: fileProtocols,
          fileUploads,
          attachments,
          fs,
          sessionId,
          files,
          request: {
            ...fileContext,
            sameNode: false,
            commissionId,
            namespace: fileContext.namespace ?? guildId,
            limits,
          },
          signal: signals.commitSignal(),
          limits,
          prefetched,
        })
        if (staged === undefined) {
          throw httpError(503, 'files-unsupported', '本节点无法暂存文件附件（缺少 fileUploads.uploadStream）')
        }
        fileParts = staged.parts
        fileMetas = staged.files
      } catch (error) {
        if (registry !== undefined) {
          try {
            await compat.archiveSession(registry, sessionId)
          } catch {
            // Best effort; the error below already says the session is unusable.
          }
        }
        throw isHttpError(error)
          ? error
          : httpError(502, 'files', `会话 ${sessionId} 已在「${workspace.title}」中创建，但文件无法暂存：${common.errorText(error)}`)
      }
    }

    const implementation = serverPeerId === undefined ? 'p2p' : 'server'
    /** @type {RemoteInfo} */
    const remote = {
      role: 'agent',
      node: remotePeerId,
      nodeName: remotePeerName,
      ...(serverPeerId === undefined ? {} : { server: String(serverPeerId) }),
      client: clientBlock,
      ...(guildBlock === undefined ? {} : { guild: guildBlock }),
      // Legacy attribution metadata kept for compatibility; file storage is
      // keyed by commissionId, not by this namespace.
      namespace: guildId,
      commissionId,
    }
    const extra = p2pExtra.compose({ remote, group, access, ...(routing === undefined ? {} : { routing }) })
    /** @type {CommissionRecord} */
    const record = {
      id: commissionId,
      clientSessionId: clientInfo?.sessionId ?? '',
      implementation,
      commissionSessionId: sessionId,
      workspaceId: String(workspace.id),
      workspace: String(workspace.title ?? ''),
      workspacePath: String(workspace.path ?? ''),
      sandboxPermission: applied,
      commission: commissionText,
      label,
      status: records.RECORD_STATUS.InProgress,
      delivery: 'remote',
      round: 1,
      acceptance: 'pending',
      ...(fileMetas.length === 0 ? {} : { files: fileMetas }),
      extra,
    }
    cache.add(record)

    const block = records.recordOf({
      kind: records.RECORD_KIND.Commission,
      commissionId,
      clientSessionId: record.clientSessionId,
      commissionSessionId: sessionId,
      workspace: record.workspace,
      workspacePath: record.workspacePath,
      sandboxPermission: applied,
      delivery: 'remote',
      round: 1,
      implementation,
      ...(fileMetas.length === 0 ? {} : { files: fileMetas }),
      extra: record.extra,
    })
    const workspaceLabel = `${String(workspace.title ?? workspace.id)}（${String(workspace.id)}${typeof workspace.path === 'string' && workspace.path !== '' ? `，${workspace.path}` : ''}）`
    const descriptionLine = `工作区描述${workspaceInfo.descriptionUpdatedAt === undefined
      ? ''
      : `（descriptionUpdatedAt=${workspaceInfo.descriptionUpdatedAt}）`}：${workspaceInfo.description === '' ? '（未提供）' : workspaceInfo.description}`
    const text = [
      `来自「${clientTitle ?? '另一台机器'}」的远端委托（节点「${remotePeerName}」/ ${remotePeerId}）：`,
      `投递原因：${routing?.reason ?? '（未提供）'}（routingReason）`,
      `目标选择来源：${routing?.source ?? 'model_inferred'}（routingSource）`,
      `目标工作区：${workspaceLabel}`,
      descriptionLine,
      '',
      commissionText,
      '',
      '——',
      `远端执行规则（以本条为准）：本会话运行在远端节点「${receiver.nodeName}」上，commissionClient 在另一台机器上。`,
      '先加载 guild-receive skill，按其中规则判断是否接收；该 skill 随插件安装，无需手工拷贝。'
        + '收到委托先读投递原因、目标选择来源、目标 workspace 上下文和 descriptionUpdatedAt，再用当前工作区完整上下文判断能力与职责，不要仅因有能力就接收职责外任务。',
      '评估后先调用 guild_report：需要发起端或用户决定的用 outcome "ask"（问题写进 summary；同一时刻只留一个待回答问题，对方用 guild_append 回答，不新开轮次）；'
        + '确认接收用 outcome "accepted"（每轮最多一次，之后仍可 ask）；明确不该接用 outcome "declined" 并在 summary 写明原因，必要时带 suggestedWorkspace。'
        + '不要直接 completed；只有 accepted 之后才能回报完成。',
      '只有在实际能力/职责描述不符时才更新本机工作区描述，并生成新的 descriptionUpdatedAt；忙、缺权限、临时资源不足不改描述。'
        + '描述更新后在 declined 中携带 workspaceDescriptionUpdatedAt，让发起方重新调用 guild_list_workspaces。',
      '若 guild-receive skill 不可用（节点插件版本较旧），不要自行套用硬规则：先问本会话的人接不接；没有人可问时，用 declined 说明缺少判断依据，不要开始做。',
      '若接收：按委托正文里的要求完成工作与回报；调用 guild_report 时，把产物在本机上的绝对路径写进 artifacts。'
        + '若要把文件本体回传给 commissionClient，把它们的绝对路径写进 guild_report 的 files；接收方支持时文件会跨机传输。',
      ...(fileMetas.length === 0
        ? []
        : [`随本委托附带 ${fileMetas.length} 个文件（见消息附件）：${fileMetas.map(file => file.name).join('、')}。这些是只读副本，需要修改时先复制到工作区。`]),
      ...((receiver.allowedWorkspaces ?? []).length === 0
        ? []
        : [`本机暴露给节点的工作区：${(receiver.allowedWorkspaces ?? []).map(entry => entry.id).join('、')}（名称与描述）。`]),
      `接不接按 guild-receive skill 里的「节点 × 工作区」对应关系判断：节点「${remotePeerName}」/ ${remotePeerId} 与当前 workspace 的组合没有对应上，就拒收。`,
      `本会话权限：${applied}（本机默认值；commissionClient 只能声明需求，不能指定执行权限；需要更高权限时由本会话的人放行，仍受本机 sandbox/approval 策略约束）。`,
      ...notes.map(note => `注意：${note}`),
    ].join('\n')

    // Publish the ownership record before the prompt: a fast or scripted
    // agent can report immediately; a status poll reads the report from the
    // agent Session. A delivery failure removes it again.
    await ledger.put({
      commissionId,
      commissionSessionId: sessionId,
      nodeId: principal.id,
      nodeName: remotePeerName,
      ...(group === undefined ? {} : { group }),
      access,
      namespaceId: guildId,
      clientId: remotePeerId,
      clientName: remotePeerName,
      ...(clientInfo?.description === undefined ? {} : { clientDescription: clientInfo.description }),
      ...(clientInfo?.sessionId === undefined ? {} : { clientSessionId: clientInfo.sessionId }),
      ...(clientInfo?.title === undefined ? {} : { clientTitle: clientInfo.title }),
      ...(serverPeerId === undefined ? {} : { serverId: String(serverPeerId) }),
      ...(guildBlock === undefined
        ? {}
        : {
            guildId,
            guildName: guildBlock.nodeName,
            ...(guildInfo.description === undefined ? {} : { guildDescription: guildInfo.description }),
            ...(guildInfo.publicKey === undefined ? {} : { guildPublicKey: guildInfo.publicKey }),
            ...(guildInfo.fingerprint === undefined ? {} : { guildFingerprint: guildInfo.fingerprint }),
          }),
      workspaceId: String(workspace.id),
      workspace: String(workspace.title ?? ''),
      path: String(workspace.path ?? ''),
      sandboxPermission: applied,
      round: 1,
      requestHash,
      title: record.label,
      acceptedAt: Date.now(),
      ...(routing === undefined ? {} : { routing }),
    })

    try {
      await controller.prompt({
        sessionId,
        requestId: `guild-remote:${commissionId}`,
        mode: 'queue',
        content: [{ type: 'text', text }, ...fileParts, records.recordBlock(block)],
      }, signals.commitSignal())
    } catch (error) {
      cache.patch(commissionId, {
        status: records.RECORD_STATUS.Failed,
        note: `远端投递失败：${common.errorText(error)}`,
      })
      await ledger.delete(commissionId)
      throw httpError(502, 'server', `会话 ${sessionId} 已在「${workspace.title}」中创建，但委托内容未送达：${common.errorText(error)}`)
    }

    return {
      ok: true,
      commissionId,
      commissionSessionId: sessionId,
      title: record.label,
      workspace: { id: record.workspaceId, title: record.workspace },
      sandboxPermission: applied,
      ...(group === undefined ? {} : { group }),
      access,
      ...(fileMetas.length === 0 ? {} : { files: fileMetas }),
      duplicate: false,
      notes,
    }
  }

  /**
   * Append a follow-up / next round to a peer's commission session.
   * @param {ReceiverBody} body
   * @param {GuildPrincipal} principal
   * @param {{
   *   fileContext?: Record<string, unknown>,
   *   prefetched?: Array<{ source: object, extra?: unknown }>,
   * }} [options]
   * @returns {Promise<Record<string, unknown>>}
   */
  async function appendCommission(body, principal, options = {}) {
    const commissionId = typeof body.commissionId === 'string' ? body.commissionId : ''
    const message = typeof body.message === 'string' ? body.message.trim() : ''
    if (commissionId === '' || message === '') {
      throw httpError(400, 'request', 'commissionId 和 message 均为必填')
    }
    const clientInfo = sharedProtocol.normalizeClientInfo(body.client)
    const guildInfo = sharedProtocol.normalizeGuildInfo(body.guild)
    if (guildInfo?.nodeId !== undefined && guildInfo.nodeId !== principal.id) {
      throw httpError(403, 'forbidden', `guild.nodeId「${guildInfo.nodeId}」必须与已认证的 X-Guild-Node「${principal.id}」一致`)
    }
    const requestGuildId = guildInfo?.nodeId ?? principal.id
    const rawFiles = Array.isArray(body.files) ? body.files : []
    if (!rawFileEnvelopesValid(rawFiles)) {
      throw httpError(400, 'request', 'files 的每个条目都必须有 name 和 location.protocol')
    }
    const files = sharedProtocol.normalizeFiles(rawFiles, receiver.maxFilesPerSet + 1)
    if (files.length > receiver.maxFilesPerSet) {
      throw httpError(400, 'request', `文件过多：${files.length} > receiver.maxFilesPerSet（${receiver.maxFilesPerSet}）`)
    }
    let fileBytes = 0
    for (const file of files) if (Number.isSafeInteger(file.bytes)) fileBytes += file.bytes
    if (fileBytes > receiver.maxFileSetBytes) {
      throw httpError(413, 'request', `文件合计 ${fileBytes} B > receiver.maxFileSetBytes（${receiver.maxFileSetBytes}）`)
    }
    if (files.length > 0) {
      if (receiver.acceptFiles === false) {
        throw httpError(403, 'files-disabled', '本节点不接受文件传输')
      }
      if (typeof fileUploads?.uploadStream !== 'function') {
        throw httpError(503, 'files-unsupported', '本节点无法暂存文件附件（缺少 fileUploads.uploadStream）')
      }
    }
    await authorizeReferencedBlobs({ commissionId, files, principal })
    const entry = await ledger.get(commissionId)
    await authorizeCommission(entry, principal, commissionId)
    // `commissionId` alone identifies the commission on the wire; the session
    // mapping stays local in the ledger. A self-reported session id is only a
    // compatibility fallback outside per-node auth, and never when the ledger
    // has a record for this commission.
    const requestedSessionId = typeof body.commissionSessionId === 'string' ? body.commissionSessionId : ''
    const recordedSessionId = typeof entry?.commissionSessionId === 'string' && entry.commissionSessionId !== ''
      ? entry.commissionSessionId
      : undefined
    if (auth.perNode && recordedSessionId === undefined) {
      throw httpError(404, 'not-found', `本机台账中的委托 ${commissionId} 缺少 commissionSessionId，无法定位会话`)
    }
    const sessionId = recordedSessionId ?? requestedSessionId
    if (sessionId === '') {
      throw httpError(404, 'not-found', `本机台账中没有委托 ${commissionId} 的 commissionSession；请先发布它`)
    }
    if (workspaces.archivedIds().includes(sessionId)) {
      throw httpError(409, 'conflict', `会话 ${sessionId} 已归档；请先调用 guild_resume`)
    }
    const round = Number.isSafeInteger(body.round) && body.round > 0 ? body.round : 1
    const guildNodeId = entry?.guildId ?? guildInfo?.nodeId
    const guildId = guildNodeId ?? entry?.namespaceId ?? requestGuildId
    const clientDescription = entry?.clientDescription ?? clientInfo?.description
    const clientSession = entry?.clientSessionId ?? clientInfo?.sessionId
    const clientTitle = entry?.clientTitle ?? clientInfo?.title
    const guildDescription = entry?.guildDescription ?? guildInfo?.description
    const guildPublicKey = entry?.guildPublicKey ?? guildInfo?.publicKey
    const guildFingerprint = entry?.guildFingerprint ?? guildInfo?.fingerprint
    /** @type {RemoteInfo} */
    const remote = {
      role: 'agent',
      node: entry?.clientId ?? clientInfo?.nodeId ?? entry?.nodeId ?? principal.id,
      nodeName: entry?.clientName ?? clientInfo?.nodeName ?? entry?.nodeName ?? principal.name,
      ...(entry?.serverId === undefined ? {} : { server: entry.serverId }),
      client: {
        nodeId: entry?.clientId ?? clientInfo?.nodeId ?? entry?.nodeId ?? principal.id,
        nodeName: entry?.clientName ?? clientInfo?.nodeName ?? entry?.nodeName ?? principal.name,
        ...(clientDescription === undefined ? {} : { description: clientDescription }),
        ...(clientSession === undefined ? {} : { sessionId: clientSession }),
        ...(clientTitle === undefined ? {} : { title: clientTitle }),
      },
      ...(guildNodeId === undefined
        ? {}
        : {
            guild: {
              nodeId: guildNodeId,
              nodeName: entry?.guildName ?? guildInfo?.nodeName ?? principal.name,
              ...(guildDescription === undefined ? {} : { description: guildDescription }),
              ...(guildPublicKey === undefined ? {} : { publicKey: guildPublicKey }),
              ...(guildFingerprint === undefined ? {} : { fingerprint: guildFingerprint }),
            },
          }),
      namespace: guildId,
      commissionId,
    }
    if (controller === undefined) throw httpError(503, 'server', '未挂载 sessionController')
    let fileParts = []
    let fileMetas = files
    try {
      if (files.length > 0) {
        const limits = sharedFiles.fileLimitsOf(receiver)
        const staged = await fileFlow.stageFileRefs({
          protocols: fileProtocols,
          fileUploads,
          attachments,
          fs,
          sessionId,
          files,
          request: {
            ...(options.fileContext ?? { principalId: principal.id }),
            sameNode: false,
            commissionId,
            namespace: options.fileContext?.namespace ?? guildId,
            limits,
          },
          signal: signals.commitSignal(),
          limits,
          prefetched: options.prefetched,
        })
        if (staged === undefined) {
          throw httpError(503, 'files-unsupported', '本节点无法暂存文件附件（缺少 fileUploads.uploadStream）')
        }
        fileParts = staged.parts
        fileMetas = staged.files
      }
      const block = records.recordOf({
        kind: records.RECORD_KIND.Commission,
        commissionId,
        clientSessionId: '',
        commissionSessionId: sessionId,
        workspace: entry?.workspace,
        workspacePath: entry?.path,
        sandboxPermission: entry?.sandboxPermission,
        delivery: 'remote',
        round,
        implementation: cache.byAgent(sessionId)?.implementation ?? (guildNodeId === undefined ? 'p2p' : 'server'),
        ...(fileMetas.length === 0 ? {} : { files: fileMetas }),
        extra: p2pExtra.compose({ remote, group: entry?.group, access: entry?.access }),
      })
      await controller.prompt({
        sessionId,
        requestId: `guild-remote-append:${commissionId}:${round}:${randomUUID()}`,
        mode: 'queue',
        content: [
          { type: 'text', text: `[guild append #${commissionId} round=${round}]\n${message}` },
          ...fileParts,
          records.recordBlock(block),
        ],
      }, signals.commitSignal())
    } catch (error) {
      throw httpError(502, 'server', `会话 ${sessionId} 未收到追加：${common.errorText(error)}`)
    }
    // The agent side shares this cache; reopen the round before its next
    // `guild_report`, or the report would look like a duplicate of the old one.
    const current = cache.get(commissionId)
    if (current !== undefined) {
      const currentRound = Number(current.round) || 1
      if (round > currentRound) {
        cache.patch(commissionId, {
          status: records.RECORD_STATUS.InProgress,
          round,
          acceptance: 'pending',
          question: undefined,
          reportSeq: undefined,
          outcome: undefined,
          summary: undefined,
          artifacts: undefined,
          reportedAt: undefined,
          note: undefined,
          suggestedWorkspace: undefined,
          workspaceDescriptionUpdatedAt: undefined,
        })
      } else {
        // Steering/answering within the open round: only the pending question is
        // answered; acceptance, report sequence and terminal status stay as-is.
        cache.patch(commissionId, { question: undefined })
      }
    } else if (entry !== undefined) {
      const extra = p2pExtra.compose({
        remote,
        group: entry.group,
        access: entry.access,
        ...(entry.routing === undefined || entry.routing === null
          ? {}
          : { routing: /** @type {{ reason: string, source: 'user_selected' | 'model_inferred' }} */ (entry.routing) }),
      })
      cache.add({
        id: commissionId,
        clientSessionId: '',
        commissionSessionId: sessionId,
        workspaceId: entry.workspaceId,
        workspace: entry.workspace,
        workspacePath: entry.path,
        sandboxPermission: entry.sandboxPermission,
        commission: '',
        label: entry.title ?? commissionId,
        status: records.RECORD_STATUS.InProgress,
        delivery: 'remote',
        round,
        acceptance: 'pending',
        extra,
      })
    }
    if (entry !== undefined) {
      await ledger.put({ ...entry, round: Math.max(Number(entry.round) || 1, round) })
    }
    return { ok: true, commissionId, commissionSessionId: sessionId, round }
  }

  /**
   * Wake or restore a peer's commission session.
   * @param {ReceiverBody} body
   * @param {GuildPrincipal} principal
   * @returns {Promise<Record<string, unknown>>}
   */
  async function resumeCommission(body, principal) {
    const commissionId = typeof body.commissionId === 'string' ? body.commissionId : ''
    if (commissionId === '') throw httpError(400, 'request', 'commissionId 必填')
    const entry = await ledger.get(commissionId)
    await authorizeCommission(entry, principal, commissionId)
    const requestedSessionId = typeof body.commissionSessionId === 'string' ? body.commissionSessionId : ''
    const recordedSessionId = typeof entry?.commissionSessionId === 'string' && entry.commissionSessionId !== ''
      ? entry.commissionSessionId
      : undefined
    if (auth.perNode && recordedSessionId === undefined) {
      throw httpError(404, 'not-found', `本机台账中的委托 ${commissionId} 缺少 commissionSessionId，无法定位会话`)
    }
    const sessionId = recordedSessionId ?? requestedSessionId
    if (sessionId === '') {
      throw httpError(404, 'not-found', `本机台账中没有委托 ${commissionId} 的 commissionSession；请先发布它`)
    }
    if (controller === undefined) throw httpError(503, 'server', '未挂载 sessionController')
    let restored = false
    if (workspaces.archivedIds().includes(sessionId)) {
      if (registry !== undefined) {
        try {
          restored = await compat.unarchiveSession(registry, sessionId)
        } catch (error) {
          throw httpError(500, 'server', `会话 ${sessionId} 无法取消归档：${common.errorText(error)}`)
        }
      }
    }
    try {
      await controller.prompt({
        sessionId,
        requestId: `guild-remote-resume:${commissionId}:${randomUUID()}`,
        mode: 'queue',
        content: [{
          type: 'text',
          text: `[guild resume #${commissionId}]\ncommissionClient 要求继续这条委托。请接着上一轮的工作做下去；完成或到达需要拍板的点后，调用 guild_report 汇报进度。`,
        }],
      }, signals.commitSignal())
    } catch (error) {
      throw httpError(502, 'server', `会话 ${sessionId} 无法唤醒：${common.errorText(error)}`)
    }
    return { ok: true, commissionId, commissionSessionId: sessionId, restored, delivered: true }
  }

  /**
   * Apply one Guild Server downlink event (`commission.assigned`, `commission.appended`,
   * `commission.resumed`, `blob.uploaded`) on the receiving node.
   *
   * The event arrived on a stream this node opened and authenticated with its
   * own key, so the Guild Server is already authenticated; there is no per-event
   * signature. `commissionId` is the only commission identifier: the session mapping
   * stays local in the ledger.
   * @param {ReceiverPeer} peer - configured guild-server implementation that pushed the event.
   * @param {ReceiverBody} event - parsed event payload.
   * @returns {Promise<boolean>} whether the event was applied.
   */
  async function acceptServerEvent(peer, event) {
    if (event === null || typeof event !== 'object') return false
    const type = typeof event.type === 'string' ? event.type : ''
    if (type === 'blob.uploaded') {
      // A notification, not a fetch instruction: the commission event that
      // references the digest is what pulls `GET /commissions/{commissionId}/blobs/…`
      // and stages the file. Keep the fact visible for diagnostics.
      if (typeof event.digest === 'string' && typeof event.name === 'string') {
        logger?.info?.(`session-guild: Guild Server「${peer.id}」已上传 blob ${event.digest}（${event.name}，${String(event.bytes ?? 0)} B）`)
        return true
      }
      return false
    }
    const commissionId = typeof event.commissionId === 'string' ? event.commissionId.trim() : ''
    if (commissionId === '') return false
    const entry = await ledger.get(commissionId)
    if (type === 'commission.assigned') {
      const guildInfo = sharedProtocol.normalizeGuildInfo(event.guild)
      if (guildInfo?.nodeId === undefined) {
        throw new Error(`Guild Server 事件 ${type}（委托 ${commissionId}）缺少 guild.nodeId`)
      }
      // Attachments are pulled once before the session exists so a failed
      // location ends the commission with a declined report instead of leaving
      // it hanging. `acceptCommission` then stages the same references.
      let files
      let prefetched
      try {
        const ready = await prefetchEventFiles(peer, commissionId, guildInfo.nodeId, event.files)
        files = ready.files
        prefetched = ready.pulls
      } catch (error) {
        return await declineRelayedCommission(peer, commissionId, event.round, common.errorText(error))
      }
      /** @type {GuildPrincipal} */
      const principal = {
        id: guildInfo.nodeId,
        name: guildInfo.nodeName ?? guildInfo.nodeId,
        source: 'signed-request',
        scopes: ['guild'],
      }
      await acceptCommission({ ...event, files }, principal, {
        serverPeerId: peer.id,
        fileContext: { peerId: peer.id, namespace: guildInfo.nodeId },
        prefetched,
      })
      return true
    }
    if (entry === undefined) {
      throw new Error(`Guild Server 事件 ${type}（委托 ${commissionId}）早于 commission.assigned 到达；本节点没有对应的 commissionSession`)
    }
    /** @type {GuildPrincipal} */
    const principal = {
      id: String(entry.nodeId ?? entry.guildId ?? 'guild'),
      name: String(entry.nodeName ?? entry.guildName ?? 'guild'),
      source: 'signed-request',
      scopes: ['guild'],
    }
    if (type === 'commission.appended') {
      // An appended round may carry attachments too; verify their locations
      // before the append so a failed pull rejects the round.
      const guildId = String(entry.guildId ?? entry.namespaceId ?? principal.id)
      let files
      let prefetched
      try {
        const ready = await prefetchEventFiles(peer, commissionId, guildId, event.files)
        files = ready.files
        prefetched = ready.pulls
      } catch (error) {
        return await declineRelayedCommission(peer, commissionId, event.round ?? entry.round, common.errorText(error))
      }
      await appendCommission(
        { ...event, files, commissionId },
        principal,
        { fileContext: { peerId: peer.id, namespace: guildId }, prefetched },
      )
      return true
    }
    if (type === 'commission.resumed') {
      await resumeCommission({ commissionId }, principal)
      return true
    }
    return false
  }

  /**
   * Files uploaded to this commission by another principal may not be claimed
   * through a publish/append request. The upload endpoint binds the uploader
   * before the request arrives (publishes upload bytes first), so the binding
   * is what keeps one trusted node from attaching another node's bytes.
   */
  /**
   * @param {{
   *   commissionId: string,
   *   files: Array<import('../../types/domain.js').FileRef>,
   *   principal: GuildPrincipal,
   * }} input
   * @returns {Promise<void>}
   */
  async function authorizeReferencedBlobs({ commissionId, files, principal }) {
    if (!Array.isArray(files) || files.length === 0) return
    if (blobs === undefined || typeof blobs.ownerOf !== 'function') return
    if (!files.some(file => file?.location?.protocol === 'receiver-blob')) return
    const owner = await blobs.ownerOf(commissionId)
    if (owner !== undefined && owner !== principal?.id) {
      throw httpError(403, 'forbidden', `委托 ${commissionId} 的附件由另一个节点上传，不能引用`)
    }
  }

  /**
   * A peer may only touch its own accepted commissions.
   * @param {LedgerEntry | undefined} entry
   * @param {GuildPrincipal} principal
   * @param {string} [commissionId]
   * @returns {Promise<void>}
   */
  async function authorizeCommission(entry, principal, commissionId = '') {
    if (!auth.perNode) return
    const id = commissionId !== '' ? commissionId : String(entry?.commissionId ?? '')
    if (entry === undefined) {
      throw httpError(404, 'not-found', `本机台账中没有委托 ${id} 的可归属记录；请先发布它`)
    }
    if (typeof entry.nodeId !== 'string' || entry.nodeId === '') {
      throw httpError(403, 'forbidden', `本机台账中的委托 ${id} 缺少 nodeId，无法确认归属`)
    }
    if (entry.nodeId !== principal.id) {
      throw httpError(403, 'forbidden', '该委托属于另一个节点')
    }
  }

  /**
   * Authenticate one streaming request without reading its body.
   * @param {import('node:http').IncomingMessage} req
   * @param {string} path
   * @returns {Promise<import('../runtime/auth.js').AuthenticateResult>}
   */
  async function authenticateStream(req, path) {
    return await auth.authenticate({
      headers: req.headers,
      method: req.method ?? 'GET',
      path,
      body: '',
      remoteAddress: req.socket?.remoteAddress,
    })
  }

  /**
   * Public identity: key exchange before a peer is trusted.
   * @param {ReceiverRequest} context
   */
  function handleIdentity({ res }) {
    const auth = {
      algorithm: settings.auth,
      ...(identity?.publicKeyBase64 === undefined ? {} : { publicKey: identity.publicKeyBase64 }),
      ...(identity?.fingerprint === undefined ? {} : { fingerprint: identity.fingerprint }),
    }
    json(res, 200, {
      ok: true,
      node: nodeRef(),
      auth,
    })
  }

  /**
   * Public liveness probe.
   * @param {ReceiverRequest} context
   */
  function handleHealth({ res }) {
    json(res, 200, {
      ok: true,
      node: { id: receiver.nodeId, name: receiver.nodeName },
    })
  }

  /**
   * GET workspaces: id, title and description, filtered by the exposure list.
   * @param {ReceiverRequest} context
   */
  function handleWorkspaces({ res }) {
    if (registry === undefined) {
      json(res, 503, { ok: false, code: 'server', error: '本节点未挂载 workspaceRegistry' })
      return
    }
    json(res, 200, {
      ok: true,
      workspaces: exposedWorkspaceRows(),
    })
  }

  /**
   * POST commissions: publish one commission.
   * @param {ReceiverRequest} context
   */
  async function handleCommissions({ res, body, principal }) {
    const result = await acceptCommission(body, principal)
    json(res, result.duplicate ? 200 : 201, result)
  }

  /**
   * POST commission status: batch query returning full content for the given ids.
   * @param {ReceiverRequest} context
   */
  async function handleCommissionStatus({ res, body, principal }) {
    const entries = /** @type {Array<{ commissionId: string, sessionId?: string }>} */ (
      Array.isArray(body.commissionIds)
        ? body.commissionIds.map(commissionId => ({ commissionId: typeof commissionId === 'string' ? commissionId : '' }))
        : Array.isArray(body.commissions)
          ? body.commissions.map(item => ({
              commissionId: typeof item?.commissionId === 'string' ? item.commissionId : '',
              ...(typeof item?.commissionSessionId === 'string' && item.commissionSessionId !== ''
                ? { sessionId: item.commissionSessionId }
                : {}),
            }))
          : []
    )
    const commissions = []
    for (const entry of entries.slice(0, 200)) {
      if (entry.commissionId === '') continue
      try {
        commissions.push(await statusOfCommission({
          commissionId: entry.commissionId,
          sessionId: entry.sessionId,
          principal,
        }))
      } catch (error) {
        commissions.push({
          ok: false,
          commissionId: entry.commissionId,
          status: 'missing',
          code: error.code ?? 'not-found',
          error: error.message,
        })
      }
    }
    json(res, 200, { ok: true, commissions })
  }

  /**
   * POST commission append.
   * @param {ReceiverRequest} context
   */
  async function handleAppend({ res, body, params, principal }) {
    const commissionId = typeof params?.commissionId === 'string' ? params.commissionId : ''
    if (commissionId === '') {
      json(res, 400, { ok: false, code: 'request', error: '委托路由缺少 commissionId' })
      return
    }
    json(res, 200, await appendCommission({ ...body, commissionId }, principal))
  }

  /**
   * POST commission resume.
   * @param {ReceiverRequest} context
   */
  async function handleResume({ res, body, params, principal }) {
    const commissionId = typeof params?.commissionId === 'string' ? params.commissionId : ''
    if (commissionId === '') {
      json(res, 400, { ok: false, code: 'request', error: '委托路由缺少 commissionId' })
      return
    }
    json(res, 200, await resumeCommission({ ...body, commissionId }, principal))
  }

  /**
   * Blob routes need a working direct-p2p store and file acceptance enabled.
   * @param {import('node:http').ServerResponse} res
   * @returns {boolean}
   */
  function blobFilesDisabled(res) {
    if (blobs !== undefined && receiver.acceptFiles !== false) return false
    json(res, 403, {
      ok: false,
      code: 'files-disabled',
      error: '本节点不接受文件传输（receiver.acceptFiles 为 false，或未挂载 blob store）',
    })
    return true
  }

  /**
   * POST blob upload: stream bytes into this commission's blob store.
   * @param {ReceiverRequest} context
   */
  async function handleBlobUpload({ req, res, params, principal }) {
    if (blobFilesDisabled(res)) {
      req.resume()
      return
    }
    const commissionId = typeof params?.commissionId === 'string' ? params.commissionId : ''
    if (!validCommissionId(commissionId)) {
      rejectUpload(req, res, 400, 'request', 'blob 路由缺少有效的 commissionId')
      return
    }
    try {
      // A commission already in the ledger belongs to exactly one peer. The
      // normal publish flow uploads bytes before the ledger entry exists, so
      // this only rejects another trusted node writing into an accepted one.
      if (auth?.perNode === true && ledger !== undefined) {
        const entry = await ledger.get(commissionId)
        if (entry !== undefined) {
          if (typeof entry.nodeId !== 'string' || entry.nodeId === '') {
            throw httpError(403, 'forbidden', `本机台账中的委托 ${commissionId} 缺少 nodeId，无法确认归属`)
          }
          if (entry.nodeId !== principal?.id) {
            throw httpError(403, 'forbidden', '该委托属于另一个节点')
          }
        }
      }
      if (typeof blobs.claimUploadOwner === 'function') {
        await blobs.claimUploadOwner(commissionId, principal?.id)
      }
      const stored = await blobs.put(commissionId, req, { limit: receiver.maxFileBytes })
      json(res, 201, {
        ok: true,
        digest: stored.digest,
        bytes: stored.bytes,
      })
    } catch (error) {
      let status
      let code
      if (Number.isSafeInteger(error?.status)) {
        status = error.status
        code = typeof error?.code === 'string' && error.code !== '' ? error.code : 'request'
      } else if (error?.code === 'blob-id-invalid') {
        status = 400
        code = 'request'
      } else if (error?.code === 'blob-owner') {
        status = 403
        code = 'forbidden'
      } else if (error?.code === 'blob-too-large' || error?.code === 'blob-quota' || error?.code === 'blob-total-quota') {
        status = 413
        code = error.code
      } else if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') {
        status = 507
        code = 'server'
      } else if (error?.code === 'ECONNRESET' || error?.code === 'ERR_STREAM_PREMATURE_CLOSE' || error?.name === 'AbortError') {
        status = 400
        code = 'request'
      } else {
        status = 500
        code = 'server'
      }
      rejectUpload(req, res, status, code, common.errorText(error))
    }
  }

  /**
   * GET blob download: serve one file from this commission's blob store.
   * @param {ReceiverRequest} context
   */
  async function handleBlobDownload({ res, params, principal }) {
    if (blobFilesDisabled(res)) return
    const commissionId = typeof params?.commissionId === 'string' ? params.commissionId : ''
    if (commissionId === '') {
      json(res, 400, { ok: false, code: 'request', error: 'blob 路由缺少有效的 commissionId' })
      return
    }
    const digest = typeof params?.digest === 'string' ? params.digest : ''
    if (!common.isDigest(digest)) {
      json(res, 404, { ok: false, code: 'not-found', error: `文件摘要无效：${digest}` })
      return
    }
    if (auth?.perNode === true && ledger !== undefined) {
      let entry
      try {
        entry = await ledger.get(commissionId)
      } catch {
        entry = undefined
      }
      const allowed = entry !== undefined
        && (entry.clientId === principal.id || entry.nodeId === principal.id)
      if (!allowed) {
        json(res, 404, { ok: false, code: 'not-found', error: `本机没有委托 ${commissionId} 的可读记录` })
        return
      }
    }
    const path = await blobs.getPath(commissionId, digest)
    if (path === undefined) {
      json(res, 404, { ok: false, code: 'not-found', error: `文件 ${digest} 未存储在本节点的委托 ${commissionId} 中` })
      return
    }
    let size
    try {
      size = (await stat(path)).size
    } catch {
      json(res, 404, { ok: false, code: 'not-found', error: `文件 ${digest} 已不存在` })
      return
    }
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': size,
      'x-guild-digest': digest,
      'cache-control': 'no-store',
    })
    const stream = createReadStream(path)
    stream.on('error', () => res.destroy())
    // A client that disconnects mid-download must close the file descriptor;
    // destroying the response alone can leave the read stream paused/open.
    const destroyStream = () => {
      if (!stream.destroyed) stream.destroy()
    }
    res.on('close', destroyStream)
    res.on('error', destroyStream)
    stream.pipe(res)
  }

  /**
   * Method and handler for every configured direct endpoint.
   * @type {Readonly<Record<import('./endpoints.js').EndpointName, EndpointHandler>>}
   */
  const ENDPOINT_HANDLERS = Object.freeze({
    identity: { method: 'GET', handler: handleIdentity },
    health: { method: 'GET', handler: handleHealth },
    workspaces: { method: 'GET', handler: handleWorkspaces },
    commissions: { method: 'POST', handler: handleCommissions },
    commissionStatus: { method: 'POST', handler: handleCommissionStatus },
    append: { method: 'POST', handler: handleAppend },
    resume: { method: 'POST', handler: handleResume },
    blobUpload: { method: 'POST', handler: handleBlobUpload },
    blobDownload: { method: 'GET', handler: handleBlobDownload },
  })

  /**
   * Endpoints that do not require a signed request.
   * @type {Set<string>}
   */
  const PUBLIC_ENDPOINTS = new Set(['identity', 'health'])

  /**
   * Endpoints that authenticate before reading a streaming body.
   * @type {Set<string>}
   */
  const STREAM_ENDPOINTS = new Set(['blobUpload', 'blobDownload'])

  /**
   * Route one request: match its endpoint, enforce the public/auth boundary,
   * then delegate to that endpoint's handler. Transport concerns live here;
   * business logic lives in the per-endpoint handler functions above.
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function route(req, res) {
    const url = new URL(req.url ?? '/', 'http://guild.local')
    const matched = endpoints.match(
      /** @type {Record<string, string> | undefined} */ (receiver.paths),
      url.pathname,
    )
    if (matched === undefined) {
      json(res, 404, { ok: false, code: 'not-found', error: `未知的 guild 接收器路径 ${url.pathname}` })
      return
    }
    const { endpoint, params } = matched
    const method = req.method ?? 'GET'
    const entry = ENDPOINT_HANDLERS[endpoint]
    if (entry === undefined || entry.method !== method) {
      json(res, 404, { ok: false, code: 'not-found', error: `未知的 guild 接收器路由 ${method} ${url.pathname}` })
      return
    }
    if (PUBLIC_ENDPOINTS.has(endpoint)) {
      await entry.handler({ req, res, url, params })
      return
    }

    if (STREAM_ENDPOINTS.has(endpoint)) {
      const authenticated = await authenticateStream(req, url.pathname + url.search)
    if (!hasAuthenticatedPrincipal(authenticated)) {
        json(res, 401, {
          ok: false,
          code: authenticated.code ?? 'unauthorized',
          error: authenticated.reason ?? '认证失败',
        })
        return
      }
      await entry.handler({ req, res, url, params, principal: authenticated.principal })
      return
    }

    const hasBody = method !== 'GET' && method !== 'HEAD'
    const rawBody = hasBody ? await readRequestBody(req, receiver.maxBodyBytes) : ''
    const authenticated = await auth.authenticate({
      headers: req.headers,
      method,
      path: url.pathname + url.search,
      body: rawBody,
      remoteAddress: req.socket?.remoteAddress,
    })
    if (!hasAuthenticatedPrincipal(authenticated)) {
      json(res, 401, {
        ok: false,
        code: authenticated.code ?? 'unauthorized',
        error: authenticated.reason ?? '认证失败',
      })
      return
    }
    const body = hasBody ? parseJsonBody(rawBody) : {}
    await entry.handler({ req, res, url, params, principal: authenticated.principal, body })
  }

  /**
   * Wrap routing so a handler failure is always a JSON response.
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handle(req, res) {
    try {
      await route(req, res)
    } catch (error) {
      if (res.headersSent) {
        try {
          res.destroy()
        } catch {
          // Best effort.
        }
        return
      }
      const status = Number.isSafeInteger(error?.status) ? error.status : 500
      json(res, status, {
        ok: false,
        code: error?.code ?? 'server',
        error: common.errorText(error),
      })
      if (status >= 500) logger?.warn?.(`session-guild: 接收器请求失败：${String(error?.stack ?? error)}`)
    }
  }

  /**
   * Start a plugin-owned listener. This is the desktop path: its host web
   * server is bound to loopback, so a published LAN address needs its own port.
   */
  function mountDedicated() {
    const listen = /** @type {{
     *   host?: string,
     *   port: number,
     *   tls?: { certFile: string, keyFile: string },
     * } | undefined} */ (receiver.listen)
    const host = listen.host ?? autoListenHost()
    const { port, tls } = listen
    const listener = (req, res) => { void handle(req, res) }
    let server
    try {
      server = tls === undefined
        ? http.createServer(listener)
        : https.createServer({ cert: readFileSync(tls.certFile), key: readFileSync(tls.keyFile) }, listener)
    } catch (error) {
      logger?.warn?.(`session-guild: receiver.listen 无法创建监听器：${String(error)}`)
      return undefined
    }
    let closed = false
    let listening = false
    const shutdown = () => {
      if (closed) return
      closed = true
      try {
        server.closeAllConnections?.()
      } catch {
        // Best effort.
      }
      try {
        server.close()
      } catch {
        // Best effort.
      }
    }
    server.on('error', error => {
      if (closed) return
      if (!listening) {
        // Bind failures are asynchronous; close the socket and say plainly
        // that the receiver did not mount instead of leaving a dead server.
        logger?.warn?.(
          `session-guild: receiver.listen 在 ${host}:${port} 上绑定失败，接收器未挂载：${String(error)}`,
        )
        shutdown()
        return
      }
      logger?.warn?.(`session-guild: receiver.listen 在 ${host}:${port} 上出错：${String(error)}`)
    })
    try {
      server.listen(port, host, () => {
        listening = true
        const address = server.address()
        const actualPort = address !== null && typeof address === 'object' ? address.port : port
        const hostText = host.includes(':') ? `[${host}]` : host
        const scheme = tls === undefined ? 'http' : 'https'
        logger?.info?.(
          `session-guild: 节点接收器监听于 ${scheme}://${hostText}:${actualPort}${receiver.path} `
          + `（专用监听${listen.host === undefined ? '，自动选择主机' : ''}；节点 ${receiver.nodeId}，${auth.name}，${receiver.trustedNodes.length} 个受信节点）`,
        )
      })
    } catch (error) {
      logger?.warn?.(`session-guild: receiver.listen 无法启动，接收器未挂载：${String(error)}`)
      shutdown()
      return undefined
    }
    return shutdown
  }

  /** Select the configured dedicated listener, or reuse the host web server. */
  function mount(scope) {
    if (receiver.listen !== undefined) return mountDedicated()
    const server = scope?.get?.('webServer') ?? webServer
    if (server === undefined || typeof server.register !== 'function') {
      logger?.warn?.(
        'session-guild: receiver.enabled 为 true，但该宿主没有 webServer 且未配置 receiver.listen；'
        + '接收器路由不可用（桌面宿主应配置 receiver.listen）',
      )
      return undefined
    }
    const registrations = endpoints.routeRegistrations(
      /** @type {Record<string, string> | undefined} */ (receiver.paths),
    )
    const disposers = []
    try {
      for (const registration of registrations) {
        disposers.push(server.register({
          ...registration,
          // The guild routes authenticate requests themselves (X-Guild-Node /
          // X-Guild-Auth); `identity` is intentionally public for key exchange.
          auth: 'anonymous',
          handler: (req, res) => { void handle(req, res) },
        }))
      }
      logger?.info?.(
        `session-guild: 节点接收器端点注册于 ${registrations.map(route => `${route.kind}:${route.path}`).join('、')}`
        + `（节点 ${receiver.nodeId}，${auth.name}，${receiver.trustedNodes.length} 个受信节点）`,
      )
      return () => {
        for (const dispose of disposers.splice(0).reverse()) {
          try {
            dispose()
          } catch {
            // Best effort; plugin teardown is already in progress.
          }
        }
      }
    } catch (error) {
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          dispose()
        } catch {
          // Best effort; the failed mount must not leave partial routes.
        }
      }
      logger?.warn?.(`session-guild: 无法注册接收器端点：${String(error)}`)
      return undefined
    }
  }

  return { handle, mount, statusOfCommission, acceptCommission, acceptServerEvent, appendCommission, resumeCommission }
}

/**
 * Mount the receiver route for the lifetime of the plugin's injected scope.
 * @param {{ ctx: object, scope: object, runtime: object }} deps
 */
function mountRemoteControl({ ctx, scope, runtime }) {
  if (runtime.settings.receiver?.enabled !== true) return
  if (runtime.auth === undefined || runtime.identity === undefined) {
    runtime.logger?.warn?.('session-guild: receiver 已启用，但其 auth 提供方/身份不可用；未挂载接收器路由')
    return
  }
  const handler = runtime.serverControl ?? createRemoteControl({
    settings: runtime.settings,
    logger: runtime.logger,
    controller: runtime.sessionController,
    registry: runtime.workspaceRegistry,
    fileUploads: runtime.fileUploads,
    attachments: runtime.attachments,
    fs: runtime.fs,
    webServer: runtime.webServer,
    workspaces: runtime.workspaces,
    sessions: runtime.sessions,
    permissions: runtime.permissions,
    cache: runtime.cache,
    ledger: runtime.ledger,
    auth: runtime.auth,
    policy: runtime.policy,
    blobs: runtime.blobs,
    identity: runtime.identity,
    fileProtocols: runtime.fileProtocols,
  })
  const effect = typeof scope?.effect === 'function' ? scope.effect.bind(scope) : ctx.effect.bind(ctx)
  effect(() => handler.mount(scope))
}

export const receiver = Object.freeze({ createRemoteControl, mountRemoteControl })
