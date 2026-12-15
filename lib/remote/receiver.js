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
 * Reports are pushed on the `/events` server-sent event stream the publisher
 * opens. If no publisher is connected, the report stays in the agent
 * Session's own history and the publisher reconciles it later.
 * @module dsh-session-guild/lib/remote/receiver
 */

import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, readFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import http from 'node:http'
import https from 'node:https'
import {
  PROTOCOL_VERSION,
  RemoteNodeError,
  normalizeClientInfo,
  normalizeFiles,
  normalizeGuildInfo,
} from '../shared/protocol.js'
import { accessWithoutGroup, normalizeAccess, normalizeGroup } from '../shared/access.js'
import { fileLimitsOf } from '../shared/files.js'
import { messagesOf, machineRecord, COMMISSION, REPORT, fileRecords, commissionLabel, commissionRecord, recordBlock } from '../shared/records.js'
import { commissionSessionTitle } from '../shared/sessions.js'
import { commitSignal } from '../shared/signals.js'
import { archiveSession, sessionState, unarchiveSession } from '../shared/compat.js'
import { guildServerTarget } from '../guild-server/client.js'

/**
 * Pick a bind address when `receiver.listen.host` is omitted: the first
 * non-loopback IPv4, preferring a private LAN range. The chosen address is
 * logged so the peer's `url` can name it; an explicit host always wins.
 */
function autoListenHost() {
  const candidates = []
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if ((address.family !== 'IPv4' && address.family !== 4) || address.internal === true) continue
      candidates.push(address.address)
    }
  }
  return candidates.find(address => address.startsWith('192.168.'))
    ?? candidates.find(address => address.startsWith('10.'))
    ?? candidates.find(address => /^172\.(1[6-9]|2\d|3[01])\./u.test(address))
    ?? candidates[0]
    ?? '127.0.0.1'
}

/** JSON response helper. */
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

/** Error with an HTTP status and a machine code. */
function httpError(status, code, message) {
  const error = new Error(message)
  error.status = status
  error.code = code
  return error
}

/** Read a JSON request body with a byte limit. */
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

/** Parse the already-read body; the signature covers the raw text, not this object. */
function parseJsonBody(text) {
  if (text.trim() === '') return {}
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw httpError(400, 'request', `请求体不是合法 JSON：${String(error?.message ?? error)}`)
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw httpError(400, 'request', '请求体不是 JSON 对象')
  }
  return parsed
}
/** Highest-round report block for one commission, from model-visible messages. */
function findReport(messages, commissionId) {
  let found
  for (const message of messages ?? []) {
    const report = machineRecord(message, REPORT)
    if (report === undefined || String(report.commissionId) !== String(commissionId)) continue
    const round = Number.isSafeInteger(report.round) && report.round > 0 ? report.round : 1
    if (found !== undefined && round < found.round) continue
    found = {
      round,
      summary: typeof report.summary === 'string' ? report.summary : '',
      outcome: report.outcome === 'declined' ? 'declined' : 'completed',
      artifacts: Array.isArray(report.artifacts) ? report.artifacts : [],
      // A report block stores {name,bytes,sha256}; the status route hands the
      // publisher the digest it fetches by.
      files: (fileRecords(report.files) ?? [])
        .filter(file => typeof file.sha256 === 'string' && /^sha256:[a-f0-9]{64}$/u.test(file.sha256))
        .map(file => ({ digest: file.sha256, name: file.name, bytes: file.bytes })),
    }
  }
  return found
}

/** Highest-round commission block for one commission, from model-visible messages. */
function findQuest(messages, commissionId) {
  let found
  for (const message of messages ?? []) {
    const commission = machineRecord(message, COMMISSION)
    if (commission === undefined || String(commission.commissionId) !== String(commissionId)) continue
    const round = Number.isSafeInteger(commission.round) && commission.round > 0 ? commission.round : 1
    if (found !== undefined && round < found.round) continue
    let group
    let access
    try {
      group = normalizeGroup(commission.group)
      if (commission.access !== undefined && commission.access !== null) access = normalizeAccess(commission.access)
    } catch {
      // A malformed historical block does not hide the commission itself.
    }
    found = {
      round,
      workspace: commission.workspace,
      sandboxPermission: commission.sandboxPermission,
      ...(group === undefined ? {} : { group }),
      ...(access === undefined ? {} : { access }),
    }
  }
  return found
}

/**
 * Read a cold session's message-aligned history into the same `{ content }`
 * shape `deriveMessages()` gives a live session.
 */
async function coldMessages(controller, sessionId) {
  const page = await controller.events({
    address: { kind: 'session', sessionId },
    maxMessages: 500,
  }, commitSignal())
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
 *   ctx: object,
 *   settings: object,
 *   host: object,
 *   workspaces: object,
 *   sessions: object,
 *   permissions: object,
 *   cache: object,
 *   ledger: object,
 *   auth: object,
 *   policy: object,
 *   bus: object,
 *   blobs?: object,
 *   identity?: object,
 * }} deps
 */
export function createRemoteControl(deps) {
  const { ctx, settings, host, workspaces, sessions, permissions, cache, ledger, auth, policy, bus, blobs, identity } = deps
  const receiver = settings.receiver
  /** commissionId -> in-flight publish promise (a retry while the first is running joins it). */
  const pendingPublishes = new Map()

  /** Minimal node identity used by `node` fields (matching the guild-api NodeRef). */
  function nodeRef() {
    return { id: receiver.nodeId, name: receiver.nodeName }
  }

  /** Resolve the workspace on this peer, rejecting with the local list on a miss. */
  async function localWorkspace(selector) {
    try {
      return await workspaces.matchWorkspace(selector)
    } catch (error) {
      throw httpError(400, 'request', String(error?.message ?? error))
    }
  }

  /**
   * Normalize and prefetch the attachments one Guild Server event references.
   *
   * Text travels on SSE; bytes do not. Every descriptor whose digest is not
   * already in the local blob store is pulled from
   * `GET /commissions/{commissionId}/blobs/{digest}` and verified before
   * `acceptQuest`/`appendQuest` runs, because those paths answer 409 when a
   * referenced blob is missing. A failure rejects with a message that names the
   * digest and the reason; the caller turns it into a declined report.
   * @param {object} peer - configured guild-server implementation.
   * @param {string} commissionId - commission the event belongs to.
   * @param {string} guildId - Guild Server blob namespace.
   * @param {unknown} rawFiles - event `files` array.
   * @returns {Promise<Array<{ digest: string, name: string, bytes: number }>>}
   */
  async function prefetchEventFiles(peer, commissionId, guildId, rawFiles) {
    const limits = fileLimitsOf(receiver)
    const source = Array.isArray(rawFiles) ? rawFiles : []
    const valid = value => value !== null
      && typeof value === 'object'
      && typeof value.digest === 'string'
      && /^sha256:[a-f0-9]{64}$/u.test(value.digest)
      && typeof value.name === 'string'
      && value.name.trim() !== ''
      && Number.isSafeInteger(value.bytes)
      && value.bytes >= 0
    if (!source.every(valid)) {
      throw new Error('附件描述不完整：每个条目需要 digest、name 和 bytes')
    }
    const files = normalizeFiles(source, limits.maxFilesPerSet + 1)
    if (files.length > limits.maxFilesPerSet) {
      throw new Error(`附件数量 ${files.length} 超过本机 receiver.maxFilesPerSet（${limits.maxFilesPerSet}）`)
    }
    if (files.length === 0) return files
    if (receiver.acceptFiles === false) throw new Error('本机 receiver.acceptFiles 为 false，不接受附件')
    if (blobs === undefined) throw new Error('本机没有 blob store，无法接收附件')
    let total = 0
    for (const file of files) total += file.bytes
    if (total > limits.maxFileSetBytes) {
      throw new Error(`附件合计 ${total} B 超过本机 receiver.maxFileSetBytes（${limits.maxFileSetBytes} B）`)
    }
    for (const file of files) {
      if (await blobs.getPath(guildId, file.digest) !== undefined) continue
      try {
        await guildServerTarget.downloadBlob(peer, {
          commissionId,
          digest: file.digest,
          expectedBytes: file.bytes,
          store: blobs,
          namespace: guildId,
          timeoutMs: receiver.fileTimeoutMs,
          auth: identity,
        })
      } catch (error) {
        throw new Error(`${file.digest}（${file.name}）：${String(error?.message ?? error)}`, { cause: error })
      }
    }
    return files
  }

  /**
   * End a commission whose attachments could not be fetched: the Guild Server records a
   * declined round and the commission does not hang waiting for a session that was
   * never created. The report is best effort; a second failure is logged.
   */
  async function declineRelayedQuest(peer, commissionId, round, reason) {
    const summary = `附件拉取失败：${reason}`
    ctx.logger?.warn?.(`session-guild: commission ${commissionId} from Guild Server "${peer.id}" was not accepted: ${summary}`)
    try {
      await guildServerTarget.report(peer, commissionId, {
        round: Number.isSafeInteger(round) && round > 0 ? round : 1,
        status: 'declined',
        summary,
      }, identity)
    } catch (error) {
      ctx.logger?.warn?.(`session-guild: could not report declined commission ${commissionId} to Guild Server "${peer.id}": ${String(error?.message ?? error)}`)
    }
    return true
  }

  /** Session messages for status, live first and cold second. */
  async function messagesFor(sessionId) {
    const live = await sessions.liveSession(sessionId)
    if (live !== undefined) return { messages: messagesOf(live), live }
    const controller = host.controller()
    if (controller === undefined || typeof controller.events !== 'function') {
      throw httpError(503, 'server', 'sessionController.events is not available, so the peer cannot read its own Session history')
    }
    try {
      return { messages: await coldMessages(controller, sessionId), live: undefined }
    } catch (error) {
      if (error instanceof RemoteNodeError) throw error
      throw httpError(404, 'not-found', `session ${sessionId} 不存在或不可读：${String(error?.message ?? error)}`)
    }
  }

  /**
   * One commission's current status.
   * @param {{ commissionId: string, sessionId?: string, principal: object }} request
   */
  async function statusOfQuest({ commissionId, sessionId, principal }) {
    const entry = await ledger.get(commissionId)
    if (auth.perPeer && entry !== undefined && entry.peerId !== undefined && entry.peerId !== principal.id) {
      throw httpError(403, 'forbidden', 'this commission belongs to another peer')
    }
    const id = sessionId ?? entry?.commissionSessionId
    if (typeof id !== 'string' || id === '') {
      throw httpError(404, 'not-found', `commission ${commissionId} is not known on this peer; publish it first or pass its sessionId`)
    }
    const { messages, live } = await messagesFor(id)
    const report = findReport(messages, commissionId)
    const commission = findQuest(messages, commissionId)
    if (report === undefined && commission === undefined && entry === undefined) {
      throw httpError(404, 'not-found', `commission ${commissionId} is not recorded in session ${id}`)
    }
    const state = await sessionState(host.controller(), id, commitSignal())
    let title
    if (live !== undefined) title = await sessions.sessionTitleOf(id)
    const group = commission?.group ?? (typeof entry?.group === 'string' ? entry.group : undefined)
    const access = commission?.access ?? (entry?.access !== undefined ? entry.access : undefined)
    return {
      ok: true,
      protocol: PROTOCOL_VERSION,
      commissionId,
      commissionSessionId: id,
      status: report === undefined ? 'in_progress' : report.outcome,
      round: report?.round ?? commission?.round ?? entry?.round ?? 1,
      ...(report === undefined ? {} : {
        summary: report.summary,
        outcome: report.outcome,
        ...(report.artifacts.length === 0 ? {} : { artifacts: report.artifacts }),
        ...(report.files.length === 0 ? {} : { files: report.files }),
      }),
      ...(title === undefined ? {} : { title }),
      ...(group === undefined ? {} : { group }),
      ...(access === undefined ? {} : { access }),
      archived: workspaces.archivedIds().includes(id),
      running: state?.running === true,
      active: state?.active === true,
      checkedAt: Date.now(),
    }
  }

  /** Publish one commission: create the ordinary commission session and deliver it. */
  async function acceptQuest(body, principal, options = {}) {
    const protocol = body.protocol
    if (protocol !== undefined && protocol !== PROTOCOL_VERSION) {
      throw httpError(400, 'protocol', `协议版本不匹配：本机 ${PROTOCOL_VERSION}，请求 ${String(protocol)}`)
    }
    const commissionId = typeof body.commissionId === 'string' ? body.commissionId.trim() : ''
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(commissionId)) {
      throw httpError(400, 'request', 'commissionId is required and must be a safe id')
    }
    const questText = typeof body.commission === 'string' ? body.commission.trim() : ''
    if (questText === '') throw httpError(400, 'request', 'commission must not be empty')
    // `client` is the original questClient (display and receive policy);
    // `guild` is the Guild Server that forwarded the request and whose
    // namespace receives report files. Neither is an authentication
    // credential: the principal still comes only from X-Guild-Node.
    const clientInfo = normalizeClientInfo(body.client)
    const guildInfo = normalizeGuildInfo(body.guild)
    if (guildInfo?.nodeId !== undefined && guildInfo.nodeId !== principal.id) {
      throw httpError(403, 'forbidden', `guild.nodeId "${guildInfo.nodeId}" must match the authenticated X-Guild-Node "${principal.id}"`)
    }
    const guildId = guildInfo?.nodeId ?? principal.id
    let group
    let access
    try {
      group = normalizeGroup(body.group)
      const requestedAccess = normalizeAccess(body.access)
      access = group === undefined ? accessWithoutGroup(requestedAccess) : requestedAccess
    } catch (error) {
      throw httpError(400, 'request', String(error?.message ?? error))
    }
    const requestedSandboxPermission = typeof body.sandboxPermission === 'string' && body.sandboxPermission.trim() !== ''
      ? body.sandboxPermission.trim()
      : null
    // Validate the file set before the policy check and before anything is
    // created: a missing blob or an oversized set must leave no session behind.
    const rawFiles = Array.isArray(body.files) ? body.files : []
    // Parse at most one past the local limit so "too many" is distinguishable
    // from a malformed entry, and so the cap comes from receiver config only.
    const files = normalizeFiles(rawFiles, receiver.maxFilesPerSet + 1)
    if (files.length > receiver.maxFilesPerSet) {
      throw httpError(400, 'request', `too many files: ${files.length} > receiver.maxFilesPerSet (${receiver.maxFilesPerSet})`)
    }
    if (files.length !== rawFiles.length) {
      throw httpError(400, 'request', 'files entries must each have a sha256:<hex> digest, a name, and a byte length')
    }
    let fileBytes = 0
    for (const file of files) fileBytes += file.bytes
    if (fileBytes > receiver.maxFileSetBytes) {
      throw httpError(413, 'request', `files total ${fileBytes} B > receiver.maxFileSetBytes (${receiver.maxFileSetBytes})`)
    }
    if (files.length > 0) {
      if (receiver.acceptFiles === false || blobs === undefined) {
        throw httpError(403, 'files-disabled', 'this peer does not accept file transfers (receiver.acceptFiles is false or no blob store is mounted)')
      }
      if (typeof host.fileUploads?.()?.uploadStream !== 'function') {
        throw httpError(503, 'files-unsupported', 'this peer cannot stage file attachments (fileUploads.uploadStream is missing)')
      }
      for (const file of files) {
        if (await blobs.getPath(guildId, file.digest) === undefined) {
          throw httpError(409, 'blob-missing', `file ${file.digest} (${file.name}) is not stored on this peer; upload it and retry`)
        }
      }
    }
    const workspace = await localWorkspace(body.workspace)
    const decision = await policy.evaluate({
      principal,
      action: 'publish',
      resource: { workspaceId: String(workspace.id) },
      requestedSandboxPermission,
    })
    if (!decision.allow) {
      throw httpError(decision.code === 'forbidden' || decision.code === 'over-ceiling' ? 403 : 400, decision.code ?? 'forbidden', decision.reason ?? 'permission denied')
    }

    const requestHash = createHash('sha256')
      .update(JSON.stringify({
        workspace: String(workspace.id),
        commission: questText,
        title: String(body.title ?? ''),
        sandboxPermission: requestedSandboxPermission,
        group: group ?? null,
        access,
        client: clientInfo ?? null,
        guild: guildInfo ?? null,
        files: files.map(file => ({ digest: file.digest, name: file.name, bytes: file.bytes })),
      }))
      .digest('hex')
    // A retry while the first request is still creating/prompting must join
    // that promise, not return the half-written ledger entry.
    const pending = pendingPublishes.get(commissionId)
    if (pending !== undefined) return await pending
    const existing = await ledger.get(commissionId)
    if (existing !== undefined) {
      if (typeof existing.requestHash === 'string' && existing.requestHash !== requestHash) {
        throw httpError(409, 'conflict', `commission ${commissionId} was already accepted with different content`)
      }
      return {
        ok: true,
        protocol: PROTOCOL_VERSION,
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
    }
    const promise = performAccept({
      body,
      principal,
      commissionId,
      questText,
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
      serverPeerId: options.serverPeerId,
    })
    pendingPublishes.set(commissionId, promise)
    try {
      return await promise
    } finally {
      pendingPublishes.delete(commissionId)
    }
  }

  /** The creation/delivery half of `acceptQuest`. */
  async function performAccept({
    body,
    principal,
    commissionId,
    questText,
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
    serverPeerId,
  }) {
    const controller = host.controller()
    if (controller === undefined) {
      throw httpError(503, 'server', 'sessionController is not mounted, so this peer cannot create a commission session')
    }
    const notes = [...(decision.notes ?? [])]
    const created = await controller.create({ workspaceId: workspace.id })
    const sessionId = String(created?.sessionId ?? '')
    if (sessionId === '') {
      throw httpError(500, 'server', `controller.create in "${workspace.title}" returned no session id`)
    }
    const session = await sessions.waitForSession(sessionId)
    if (session === undefined) {
      throw httpError(500, 'server', `session ${sessionId} was created in "${workspace.title}" but never became live; delete it and retry`)
    }
    const applied = await permissions.applyPermission(
      session,
      { mode: 'explicit', name: decision.grantedPermission },
      undefined,
      notes,
    )
    const label = typeof body.title === 'string' && body.title.trim() !== '' ? body.title.trim() : commissionLabel({ commission: questText })
    // The target displays and judges the commission against the original questClient
    // (`client`), while report files are stored under the Guild Server that
    // will fetch them (`guild.nodeId`). Authentication stays principal-only.
    const clientTitle = clientInfo?.title
    const remotePeerId = clientInfo?.nodeId ?? (auth.perPeer ? principal.id : 'peer')
    const remotePeerName = clientInfo?.nodeName ?? (auth.perPeer ? principal.name : 'another machine')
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
          nodeName: guildInfo.nodeName ?? (auth.perPeer ? principal.name : 'guild'),
        }
    await sessions.renameSession(sessionId, commissionSessionTitle(label, clientTitle ?? '另一台机器', settings.titleMaxBytes), notes)

    // Stage the transferred files into the new session before the requirement
    // lands, so the agent's first step already sees them.
    const fileParts = []
    const fileMetas = []
    if (files.length > 0) {
      const uploads = host.fileUploads()
      try {
        for (const file of files) {
          const path = await blobs.getPath(guildId, file.digest)
          if (path === undefined) {
            throw httpError(409, 'blob-missing', `file ${file.digest} (${file.name}) disappeared before staging; upload it and retry`)
          }
          const uploaded = await uploads.uploadStream({
            sessionId,
            data: createReadStream(path),
            name: file.name,
          })
          fileParts.push({ type: 'file', receiptId: uploaded.receiptId })
          fileMetas.push({
            name: uploaded.file.name,
            bytes: uploaded.file.bytes,
            sha256: String(uploaded.file.attachmentId),
          })
        }
      } catch (error) {
        const registry = host.registry()
        if (registry !== undefined) {
          try {
            await archiveSession(registry, sessionId)
          } catch {
            // Best effort; the error below already says the session is unusable.
          }
        }
        throw error instanceof Error && error.status !== undefined
          ? error
          : httpError(502, 'files', `session ${sessionId} was created in "${workspace.title}" but its files could not be staged: ${String(error?.message ?? error)}`)
      }
    }

    const implementation = serverPeerId === undefined ? 'remote' : 'server'
    const record = {
      id: commissionId,
      clientSessionId: clientInfo?.sessionId ?? '',
      implementation,
      commissionSessionId: sessionId,
      workspaceId: String(workspace.id),
      workspace: String(workspace.title ?? ''),
      workspacePath: String(workspace.path ?? ''),
      sandboxPermission: applied,
      ...(group === undefined ? {} : { group }),
      access,
      commission: questText,
      label,
      status: 'in_progress',
      delivery: 'remote',
      round: 1,
      ...(fileMetas.length === 0 ? {} : { files: fileMetas }),
      remote: {
        role: 'agent',
        peer: remotePeerId,
        peerName: remotePeerName,
        ...(serverPeerId === undefined ? {} : { server: String(serverPeerId) }),
        client: clientBlock,
        ...(guildBlock === undefined ? {} : { guild: guildBlock }),
        // The peer namespace the target will read/write report files under:
        // guild.nodeId when forwarded, otherwise the authenticated principal.
        namespace: guildId,
        commissionId,
      },
    }
    cache.add(record)

    const block = commissionRecord({
      commissionId,
      clientSessionId: record.clientSessionId,
      commissionSessionId: sessionId,
      workspace: record.workspace,
      workspacePath: record.workspacePath,
      sandboxPermission: applied,
      ...(group === undefined ? {} : { group }),
      access,
      delivery: 'remote',
      round: 1,
      implementation,
      ...(fileMetas.length === 0 ? {} : { files: fileMetas }),
      remote: record.remote,
    })
    const text = [
      `来自「${clientTitle ?? '另一台机器'}」的远端委托（节点「${remotePeerName}」/ ${remotePeerId}）：`,
      questText,
      '',
      '——',
      `远端执行规则（以本条为准）：本会话运行在远端节点「${receiver.nodeName}」上，questClient在另一台机器上。`,
      '先加载 guild-receive skill，按其中规则判断是否接收；该 skill 随插件安装，无需手工拷贝。若本机无法或不愿接收，直接调用 guild_report，把 outcome 设为 declined，并在 summary 里说明原因；不要开始做。',
      '若 guild-receive skill 不可用（对端插件版本较旧），不要自行套用硬规则：先问本会话的人接不接；没有人可问时，用 declined 说明缺少判断依据，不要开始做。',
      '若接收：按委托正文里的要求完成工作与回报；调用 guild_report 时，把产物在本机上的绝对路径写进 artifacts。'
        + '若要把文件本体回传给 questClient，把它们的绝对路径写进 guild_report 的 files；接收方支持时文件会跨机传输。',
      ...(fileMetas.length === 0
        ? []
        : [`随本委托附带 ${fileMetas.length} 个文件（见消息附件）：${fileMetas.map(file => file.name).join('、')}。这些是只读副本，需要修改时先复制到工作区。`]),
      ...((receiver.allowedWorkspaces ?? []).length === 0
        ? []
        : [`本机暴露给对端的工作区：${(receiver.allowedWorkspaces ?? []).join('、')}（只有名称）。`]),
      `接不接按 guild-receive skill 里的「节点 × 工作区」对应关系判断：节点「${remotePeerName}」/ ${remotePeerId} 与当前 workspace 的组合没有对应上，就拒收。`,
      `本会话权限：${applied}（本机默认值；questClient只能声明需求，不能指定执行权限；需要更高权限时由本会话的人放行，仍受本机 sandbox/approval 策略约束）。`,
      ...notes.map(note => `注意：${note}`),
    ].join('\n')

    // Publish the ownership record before the prompt: a fast or scripted
    // agent can report immediately, and a per-peer SSE subscriber filters
    // events through this entry. A delivery failure removes it again.
    await ledger.put({
      commissionId,
      commissionSessionId: sessionId,
      peerId: principal.id,
      peerName: remotePeerName,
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
    })

    try {
      await controller.prompt({
        sessionId,
        requestId: `guild-remote:${commissionId}`,
        mode: 'queue',
        content: [{ type: 'text', text }, ...fileParts, recordBlock(block)],
      }, commitSignal())
    } catch (error) {
      cache.patch(commissionId, {
        status: 'failed',
        note: `远端投递失败：${String(error?.message ?? error)}`,
      })
      await ledger.delete(commissionId)
      throw httpError(502, 'server', `session ${sessionId} was created in "${workspace.title}" but the requirement was not delivered: ${String(error?.message ?? error)}`)
    }

    return {
      ok: true,
      protocol: PROTOCOL_VERSION,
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

  /** Append a follow-up / next round to a peer's commission session. */
  async function appendQuest(body, principal) {
    const commissionId = typeof body.commissionId === 'string' ? body.commissionId : ''
    const sessionId = typeof body.commissionSessionId === 'string' ? body.commissionSessionId : ''
    const message = typeof body.message === 'string' ? body.message.trim() : ''
    if (commissionId === '' || sessionId === '' || message === '') {
      throw httpError(400, 'request', 'commissionId, commissionSessionId, and message are required')
    }
    const clientInfo = normalizeClientInfo(body.client)
    const guildInfo = normalizeGuildInfo(body.guild)
    if (guildInfo?.nodeId !== undefined && guildInfo.nodeId !== principal.id) {
      throw httpError(403, 'forbidden', `guild.nodeId "${guildInfo.nodeId}" must match the authenticated X-Guild-Node "${principal.id}"`)
    }
    const requestGuildId = guildInfo?.nodeId ?? principal.id
    const rawFiles = Array.isArray(body.files) ? body.files : []
    const files = normalizeFiles(rawFiles, receiver.maxFilesPerSet + 1)
    if (files.length > receiver.maxFilesPerSet) {
      throw httpError(400, 'request', `too many files: ${files.length} > receiver.maxFilesPerSet (${receiver.maxFilesPerSet})`)
    }
    if (files.length !== rawFiles.length) {
      throw httpError(400, 'request', 'files entries must each have a sha256:<hex> digest, a name, and a byte length')
    }
    let fileBytes = 0
    for (const file of files) fileBytes += file.bytes
    if (fileBytes > receiver.maxFileSetBytes) {
      throw httpError(413, 'request', `files total ${fileBytes} B > receiver.maxFileSetBytes (${receiver.maxFileSetBytes})`)
    }
    if (files.length > 0) {
      if (receiver.acceptFiles === false || blobs === undefined) {
        throw httpError(403, 'files-disabled', 'this peer does not accept file transfers')
      }
      if (typeof host.fileUploads?.()?.uploadStream !== 'function') {
        throw httpError(503, 'files-unsupported', 'this peer cannot stage file attachments (fileUploads.uploadStream is missing)')
      }
      for (const file of files) {
        if (await blobs.getPath(requestGuildId, file.digest) === undefined) {
          throw httpError(409, 'blob-missing', `file ${file.digest} (${file.name}) is not stored on this peer; upload it and retry`)
        }
      }
    }
    const entry = await ledger.get(commissionId)
    await authorizeQuest(entry, principal)
    if (workspaces.archivedIds().includes(sessionId)) {
      throw httpError(409, 'conflict', `session ${sessionId} is archived; call guild_resume first`)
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
    const remote = {
      role: 'agent',
      peer: entry?.clientId ?? clientInfo?.nodeId ?? entry?.peerId ?? principal.id,
      peerName: entry?.clientName ?? clientInfo?.nodeName ?? entry?.peerName ?? principal.name,
      ...(entry?.serverId === undefined ? {} : { server: entry.serverId }),
      client: {
        nodeId: entry?.clientId ?? clientInfo?.nodeId ?? entry?.peerId ?? principal.id,
        nodeName: entry?.clientName ?? clientInfo?.nodeName ?? entry?.peerName ?? principal.name,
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
    const controller = host.controller()
    if (controller === undefined) throw httpError(503, 'server', 'sessionController is not mounted')
    const block = commissionRecord({
      commissionId,
      clientSessionId: '',
      commissionSessionId: sessionId,
      workspace: entry?.workspace,
      workspacePath: entry?.path,
      sandboxPermission: entry?.sandboxPermission,
      ...(entry?.group === undefined ? {} : { group: entry.group }),
      ...(entry?.access === undefined ? {} : { access: entry.access }),
      delivery: 'remote',
      round,
      implementation: cache.byCommissionSession(sessionId)?.implementation ?? (guildNodeId === undefined ? 'remote' : 'server'),
      ...(files.length === 0 ? {} : { files: files.map(file => ({ name: file.name, bytes: file.bytes, sha256: file.digest })) }),
      remote,
    })
    const fileParts = []
    try {
      if (files.length > 0) {
        const uploads = host.fileUploads()
        for (const file of files) {
          const path = await blobs.getPath(guildId, file.digest)
          if (path === undefined) {
            throw httpError(409, 'blob-missing', `file ${file.digest} (${file.name}) disappeared before staging; upload it and retry`)
          }
          const uploaded = await uploads.uploadStream({
            sessionId,
            data: createReadStream(path),
            name: file.name,
          })
          fileParts.push({ type: 'file', receiptId: uploaded.receiptId })
        }
      }
      await controller.prompt({
        sessionId,
        requestId: `guild-remote-append:${commissionId}:${round}:${randomUUID()}`,
        mode: 'queue',
        content: [
          { type: 'text', text: `[guild append #${commissionId} round=${round}]\n${message}` },
          ...fileParts,
          recordBlock(block),
        ],
      }, commitSignal())
    } catch (error) {
      throw httpError(502, 'server', `session ${sessionId} did not receive the follow-up: ${String(error?.message ?? error)}`)
    }
    // The agent side shares this cache; reopen the round before its next
    // `guild_report`, or the report would look like a duplicate of the old one.
    const current = cache.get(commissionId)
    if (current !== undefined) {
      cache.patch(commissionId, {
        status: 'in_progress',
        round,
        outcome: undefined,
        summary: undefined,
        artifacts: undefined,
        reportedAt: undefined,
        note: undefined,
      })
    } else if (entry !== undefined) {
      cache.add({
        id: commissionId,
        clientSessionId: '',
        commissionSessionId: sessionId,
        workspaceId: entry.workspaceId,
        workspace: entry.workspace,
        workspacePath: entry.path,
        sandboxPermission: entry.sandboxPermission,
        ...(entry.group === undefined ? {} : { group: entry.group }),
        ...(entry.access === undefined ? {} : { access: entry.access }),
        commission: '',
        label: entry.title ?? commissionId,
        status: 'in_progress',
        delivery: 'remote',
        round,
        remote,
      })
    }
    if (entry !== undefined) await ledger.put({ ...entry, round })
    return { ok: true, protocol: PROTOCOL_VERSION, commissionId, commissionSessionId: sessionId, round }
  }

  /** Wake or restore a peer's commission session. */
  async function resumeQuest(body, principal) {
    const commissionId = typeof body.commissionId === 'string' ? body.commissionId : ''
    const sessionId = typeof body.commissionSessionId === 'string' ? body.commissionSessionId : ''
    if (commissionId === '' || sessionId === '') throw httpError(400, 'request', 'commissionId and commissionSessionId are required')
    const entry = await ledger.get(commissionId)
    await authorizeQuest(entry, principal)
    const controller = host.controller()
    if (controller === undefined) throw httpError(503, 'server', 'sessionController is not mounted')
    let restored = false
    if (workspaces.archivedIds().includes(sessionId)) {
      const registry = host.registry()
      if (registry !== undefined) {
        try {
          restored = await unarchiveSession(registry, sessionId)
        } catch (error) {
          throw httpError(500, 'server', `session ${sessionId} could not be unarchived: ${String(error?.message ?? error)}`)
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
          text: `[guild resume #${commissionId}]\nquestClient要求继续这条委托。请接着上一轮的工作做下去；完成或到达需要拍板的点后，调用 guild_report 汇报进度。`,
        }],
      }, commitSignal())
    } catch (error) {
      throw httpError(502, 'server', `session ${sessionId} could not be woken: ${String(error?.message ?? error)}`)
    }
    return { ok: true, protocol: PROTOCOL_VERSION, commissionId, commissionSessionId: sessionId, restored, delivered: true }
  }

  /**
   * Apply one Guild Server downlink event (`commission.assigned`, `commission.appended`,
   * `commission.resumed`, `blob.uploaded`) on the receiving node.
   *
   * The event arrived on a stream this node opened and authenticated with its
   * own key, so the Guild Server is already authenticated; there is no per-event
   * signature. `commissionId` is the only commission identifier: the session mapping
   * stays local in the ledger.
   * @param {object} peer - configured guild-server implementation that pushed the event.
   * @param {object} event - parsed event payload.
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
        ctx.logger?.info?.(`session-guild: Guild Server "${peer.id}" uploaded blob ${event.digest} (${event.name}, ${String(event.bytes ?? 0)} B)`)
        return true
      }
      return false
    }
    const commissionId = typeof event.commissionId === 'string' ? event.commissionId.trim() : ''
    if (commissionId === '') return false
    const entry = await ledger.get(commissionId)
    if (type === 'commission.assigned') {
      const guildInfo = normalizeGuildInfo(event.guild)
      if (guildInfo?.nodeId === undefined) {
        throw new Error(`Guild Server event ${type} for ${commissionId} has no guild.nodeId`)
      }
      // Attachments are pulled before the session exists: `acceptQuest` reads
      // each descriptor from the local blob store and would answer 409 for a
      // missing one. A failed pull ends the commission with a declined report
      // instead of leaving it hanging.
      let files
      try {
        files = await prefetchEventFiles(peer, commissionId, guildInfo.nodeId, event.files)
      } catch (error) {
        return await declineRelayedQuest(peer, commissionId, event.round, String(error?.message ?? error))
      }
      const principal = {
        id: guildInfo.nodeId,
        name: guildInfo.nodeName ?? guildInfo.nodeId,
        source: 'signed-request',
        scopes: ['guild'],
      }
      await acceptQuest({ ...event, files, protocol: undefined }, principal, { serverPeerId: peer.id })
      return true
    }
    if (entry === undefined) {
      throw new Error(`Guild Server event ${type} for ${commissionId} arrived before commission.assigned; the node has no commission session for it`)
    }
    const principal = {
      id: String(entry.peerId ?? entry.guildId ?? 'guild'),
      name: String(entry.peerName ?? entry.guildName ?? 'guild'),
      source: 'signed-request',
      scopes: ['guild'],
    }
    if (type === 'commission.appended') {
      // An appended round may carry attachments too; fetch them before the
      // append so the same missing-blob rule does not reject the round.
      const guildId = String(entry.guildId ?? entry.namespaceId ?? principal.id)
      let files
      try {
        files = await prefetchEventFiles(peer, commissionId, guildId, event.files)
      } catch (error) {
        return await declineRelayedQuest(peer, commissionId, event.round ?? entry.round, String(error?.message ?? error))
      }
      await appendQuest({ ...event, files, commissionId, commissionSessionId: entry.commissionSessionId }, principal)
      return true
    }
    if (type === 'commission.resumed') {
      await resumeQuest({ commissionId, commissionSessionId: entry.commissionSessionId }, principal)
      return true
    }
    return false
  }

  /** Cancel one peer commission's active turn. */
  async function cancelQuest(body, principal) {
    const commissionId = typeof body.commissionId === 'string' ? body.commissionId : ''
    const sessionId = typeof body.commissionSessionId === 'string' ? body.commissionSessionId : ''
    if (commissionId === '' || sessionId === '') throw httpError(400, 'request', 'commissionId and commissionSessionId are required')
    const entry = await ledger.get(commissionId)
    await authorizeQuest(entry, principal)
    const controller = host.controller()
    if (controller === undefined) throw httpError(503, 'server', 'sessionController is not mounted')
    controller.cancel({ sessionId })
    return { ok: true, protocol: PROTOCOL_VERSION, commissionId, commissionSessionId: sessionId, cancelled: true }
  }

  /** A peer may only touch its own accepted commissions. */
  async function authorizeQuest(entry, principal) {
    if (entry === undefined) return
    if (auth.perPeer && entry.peerId !== undefined && entry.peerId !== principal.id) {
      throw httpError(403, 'forbidden', 'this commission belongs to another peer')
    }
  }

  /** Server-sent events: `ready` first, then one frame per report. */
  function openEvents(req, res, principal) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write(`event: ready\ndata: ${JSON.stringify({ protocol: PROTOCOL_VERSION, node: nodeRef(), description: receiver.description })}\n\n`)
    const send = event => {
      try {
        res.write(`event: ${event.type ?? 'message'}\ndata: ${JSON.stringify(event)}\n\n`)
      } catch {
        // The connection is gone; the close handler unsubscribes.
      }
    }
    // A signed peer must only receive its own reports, even though the bus is
    // process-wide. A future single-trust-domain provider keeps the broadcast.
    const deliver = event => {
      if (!auth.perPeer) {
        send(event)
        return
      }
      void (async () => {
        try {
          const entry = await ledger.get(String(event?.commissionId ?? ''))
          if (entry?.peerId !== principal.id) return
          send(event)
        } catch {
          // A ledger read failure must not tear down a live stream.
        }
      })()
    }
    const unsubscribe = bus.subscribe(deliver)
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n')
      } catch {
        // The close handler will clear the interval.
      }
    }, 15000)
    const close = () => {
      clearInterval(heartbeat)
      unsubscribe()
      try {
        res.end()
      } catch {
        // Already closed.
      }
    }
    req.on('close', close)
    res.on('close', close)
    res.on('error', close)
  }

  /** Authenticate one streaming request without reading its body. */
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
   * Blob upload/download. Uploads are streamed to the peer's own namespace;
   * downloads only ever read the caller's namespace, so one trusted peer cannot
   * fetch another peer's files.
   */
  async function handleBlobRoute(req, res, rest, url) {
    if (blobs === undefined || receiver.acceptFiles === false) {
      json(res, 403, {
        ok: false,
        code: 'files-disabled',
        error: 'this peer does not accept file transfers (receiver.acceptFiles is false or no blob store is mounted)',
        protocol: PROTOCOL_VERSION,
      })
      return
    }
    const authenticated = await authenticateStream(req, url.pathname + url.search)
    if (authenticated.principal === undefined) {
      json(res, 401, {
        ok: false,
        code: authenticated.code ?? 'unauthorized',
        error: authenticated.reason ?? 'authentication failed',
        protocol: PROTOCOL_VERSION,
      })
      return
    }
    const principal = authenticated.principal

    if (req.method === 'POST' && rest === '/blobs') {
      try {
        const stored = await blobs.put(principal.id, req, { limit: receiver.maxFileBytes })
        json(res, 201, {
          ok: true,
          protocol: PROTOCOL_VERSION,
          digest: stored.digest,
          bytes: stored.bytes,
        })
      } catch (error) {
        const tooLarge = error?.code === 'blob-too-large' || error?.code === 'blob-quota'
        json(res, tooLarge ? 413 : 500, {
          ok: false,
          code: error?.code ?? 'request',
          error: String(error?.message ?? error),
          protocol: PROTOCOL_VERSION,
        })
        req.destroy()
      }
      return
    }

    let decoded = rest
    try {
      decoded = decodeURIComponent(rest)
    } catch {
      // A malformed escape cannot name a digest; the regex below rejects it.
    }
    const match = /^\/blobs\/(sha256:[a-f0-9]{64})$/u.exec(decoded)
    if (req.method === 'GET' && match !== null) {
      const digest = match[1]
      const path = await blobs.getPath(principal.id, digest)
      if (path === undefined) {
        json(res, 404, { ok: false, code: 'not-found', error: `file ${digest} is not stored for this peer`, protocol: PROTOCOL_VERSION })
        return
      }
      let size
      try {
        size = (await stat(path)).size
      } catch {
        json(res, 404, { ok: false, code: 'not-found', error: `file ${digest} disappeared`, protocol: PROTOCOL_VERSION })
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
      stream.pipe(res)
      return
    }

    json(res, 404, { ok: false, code: 'not-found', error: `unknown blob route ${req.method} ${rest}`, protocol: PROTOCOL_VERSION })
  }

  /** Route one authenticated request. */
  async function route(req, res) {
    const url = new URL(req.url ?? '/', 'http://guild.local')
    const base = receiver.path
    if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) {
      json(res, 404, { ok: false, code: 'not-found', error: 'unknown guild receiver path', protocol: PROTOCOL_VERSION })
      return
    }
    const rest = url.pathname.slice(base.length) || '/'

    // Public identity: a peer may fetch the public key before it is trusted.
    // Only the public half is ever returned.
    if (req.method === 'GET' && rest === '/identity') {
      json(res, 200, {
        ok: true,
        protocol: PROTOCOL_VERSION,
        node: nodeRef(),
        auth: receiver.auth,
        description: receiver.description,
        ...(identity?.publicKeyBase64 === undefined ? {} : { publicKey: identity.publicKeyBase64 }),
        ...(identity?.fingerprint === undefined ? {} : { fingerprint: identity.fingerprint }),
      })
      return
    }

    // File transfer routes authenticate first and stream afterwards. The
    // generic path below reads the whole body before authenticating, which must
    // never happen for a multi-megabyte upload.
    if (rest === '/blobs' || rest.startsWith('/blobs/')) {
      await handleBlobRoute(req, res, rest, url)
      return
    }

    const method = req.method ?? 'GET'
    const hasBody = method !== 'GET' && method !== 'HEAD'
    const rawBody = hasBody ? await readRequestBody(req, receiver.maxBodyBytes) : ''
    const authenticated = await auth.authenticate({
      headers: req.headers,
      method,
      path: url.pathname + url.search,
      body: rawBody,
      remoteAddress: req.socket?.remoteAddress,
    })
    if (authenticated.principal === undefined) {
      json(res, 401, {
        ok: false,
        code: authenticated.code ?? 'unauthorized',
        error: authenticated.reason ?? 'authentication failed',
        protocol: PROTOCOL_VERSION,
      })
      return
    }
    const principal = authenticated.principal
    const body = hasBody ? parseJsonBody(rawBody) : {}

    if (req.method === 'GET' && rest === '/health') {
      json(res, 200, {
        ok: true,
        protocol: PROTOCOL_VERSION,
        node: { id: receiver.nodeId, name: receiver.nodeName },
      })
      return
    }

    if (req.method === 'GET' && rest === '/workspaces') {
      const registry = host.registry()
      if (registry === undefined) {
        json(res, 503, { ok: false, code: 'server', error: 'workspaceRegistry is not mounted on this peer', protocol: PROTOCOL_VERSION })
        return
      }
      // Peers see which workspaces this machine exposes — names only, never
      // filesystem paths. The exposed set is configuration; whether a trusted
      // node may actually publish here is judged in the receiving session.
      // Exposure is configuration: peers discover names only, and only for the
      // workspaces this machine lists. Whether a given node may publish into
      // one of them is the skill's node × workspace correspondence.
      const exposed = receiver.allowedWorkspaces ?? []
      const listed = registry.list()
        .filter(workspace => exposed.length === 0 || exposed.includes(String(workspace.id)))
        .map(workspace => ({ id: String(workspace.id), title: String(workspace.title ?? '') }))
      json(res, 200, {
        ok: true,
        protocol: PROTOCOL_VERSION,
        workspaces: listed,
      })
      return
    }

    if (req.method === 'POST' && rest === '/commissions') {
      const result = await acceptQuest(body, principal)
      json(res, result.duplicate ? 200 : 201, result)
      return
    }

    if (req.method === 'GET' && rest === '/events') {
      openEvents(req, res, principal)
      return
    }

    if (req.method === 'POST' && rest === '/commissions/status') {
      const items = Array.isArray(body.commissions) ? body.commissions.slice(0, 200) : []
      const commissions = []
      for (const item of items) {
        const commissionId = typeof item?.commissionId === 'string' ? item.commissionId : ''
        if (commissionId === '') continue
        try {
          commissions.push(await statusOfQuest({
            commissionId,
            commissionSessionId: typeof item.commissionSessionId === 'string' && item.commissionSessionId !== '' ? item.commissionSessionId : undefined,
            principal,
          }))
        } catch (error) {
          commissions.push({
            ok: false,
            commissionId,
            status: 'missing',
            code: error.code ?? 'not-found',
            error: error.message,
          })
        }
      }
      json(res, 200, { ok: true, protocol: PROTOCOL_VERSION, commissions })
      return
    }

    const match = /^\/commissions\/([^/]+)(?:\/(append|resume|cancel))?$/u.exec(rest)
    if (match !== null) {
      const commissionId = decodeURIComponent(match[1])
      const suffix = match[2]
      if (req.method === 'GET' && suffix === undefined) {
        const sessionId = url.searchParams.get('commissionSessionId') ?? undefined
        json(res, 200, await statusOfQuest({ commissionId, sessionId, principal }))
        return
      }
      if (req.method === 'POST' && suffix !== undefined) {
        const payload = { ...body, commissionId }
        if (suffix === 'append') json(res, 200, await appendQuest(payload, principal))
        else if (suffix === 'resume') json(res, 200, await resumeQuest(payload, principal))
        else json(res, 200, await cancelQuest(payload, principal))
        return
      }
    }

    json(res, 404, { ok: false, code: 'not-found', error: `unknown guild receiver route ${req.method} ${rest}`, protocol: PROTOCOL_VERSION })
  }

  /** Wrap routing so a handler failure is always a JSON response. */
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
        error: String(error?.message ?? error),
        protocol: PROTOCOL_VERSION,
      })
      if (status >= 500) ctx.logger?.warn?.(`session-guild: receiver request failed: ${String(error?.stack ?? error)}`)
    }
  }

  /**
   * Start a plugin-owned listener. This is the desktop path: its host web
   * server is bound to loopback, so a published LAN address needs its own port.
   */
  function mountDedicated() {
    const listen = receiver.listen
    const host = listen.host ?? autoListenHost()
    const { port, tls } = listen
    const listener = (req, res) => { void handle(req, res) }
    let server
    try {
      server = tls === undefined
        ? http.createServer(listener)
        : https.createServer({ cert: readFileSync(tls.certFile), key: readFileSync(tls.keyFile) }, listener)
    } catch (error) {
      ctx.logger?.warn?.(`session-guild: receiver.listen could not create the listener: ${String(error)}`)
      return undefined
    }
    server.on('error', error => {
      ctx.logger?.warn?.(`session-guild: receiver.listen on ${host}:${port} failed: ${String(error)}`)
    })
    try {
      server.listen(port, host, () => {
        const address = server.address()
        const actualPort = address !== null && typeof address === 'object' ? address.port : port
        const hostText = host.includes(':') ? `[${host}]` : host
        const scheme = tls === undefined ? 'http' : 'https'
        ctx.logger?.info?.(
          `session-guild: peer receiver listener at ${scheme}://${hostText}:${actualPort}${receiver.path} `
          + `(dedicated${listen.host === undefined ? ', auto host' : ''}; node ${receiver.nodeId}, ${auth.name}, ${receiver.trustedPeers.length} trusted peer(s))`,
        )
      })
    } catch (error) {
      ctx.logger?.warn?.(`session-guild: receiver.listen could not start: ${String(error)}`)
      try {
        server.close()
      } catch {
        // Best effort.
      }
      return undefined
    }
    return () => {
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
  }

  /** Select the configured dedicated listener, or reuse the host web server. */
  function mount(scope) {
    if (receiver.listen !== undefined) return mountDedicated()
    const webServer = scope?.get?.('webServer') ?? ctx.get?.('webServer')
    if (webServer === undefined || typeof webServer.register !== 'function') {
      ctx.logger?.warn?.(
        'session-guild: receiver.enabled is true but this host has no ctx.webServer and no receiver.listen; '
        + 'the receiver route is unavailable (desktop hosts should set receiver.listen)',
      )
      return undefined
    }
    try {
      const dispose = webServer.register({
        kind: 'prefix',
        path: receiver.path,
        handler: (req, res) => { void handle(req, res) },
      })
      ctx.logger?.info?.(
        `session-guild: peer receiver route listening at ${receiver.path} (node ${receiver.nodeId}, ${auth.name}, ${receiver.trustedPeers.length} trusted peer(s))`,
      )
      return dispose
    } catch (error) {
      ctx.logger?.warn?.(`session-guild: could not register receiver route ${receiver.path}: ${String(error)}`)
      return undefined
    }
  }

  return { handle, mount, statusOfQuest, acceptQuest, acceptServerEvent, appendQuest, resumeQuest, cancelQuest }
}

/**
 * Mount the receiver route for the lifetime of the plugin's injected scope.
 * @param {{ ctx: object, scope: object, runtime: object }} deps
 */
export function mountRemoteControl({ ctx, scope, runtime }) {
  if (runtime.settings.receiver?.enabled !== true) return
  if (runtime.auth === undefined || runtime.identity === undefined) {
    ctx.logger?.warn?.('session-guild: receiver is enabled but its auth provider/identity is unavailable; the receiver route is not mounted')
    return
  }
  const handler = runtime.serverControl ?? createRemoteControl({
    ctx,
    settings: runtime.settings,
    host: runtime.host,
    workspaces: runtime.workspaces,
    sessions: runtime.sessions,
    permissions: runtime.permissions,
    cache: runtime.cache,
    ledger: runtime.ledger,
    auth: runtime.auth,
    policy: runtime.policy,
    bus: runtime.bus,
    blobs: runtime.blobs,
    identity: runtime.identity,
  })
  const effect = typeof scope?.effect === 'function' ? scope.effect.bind(scope) : ctx.effect.bind(ctx)
  effect(() => handler.mount(scope))
}
