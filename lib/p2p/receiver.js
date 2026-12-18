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
import { records, recordExtra } from '../shared/records.js'
import { p2pExtra } from './extra.js'
import { remoteHelper } from '../shared/remote-helper.js'
import { reportHelper } from '../shared/report-helper.js'
import { sessions as sharedSessions } from '../shared/sessions.js'
import { signals } from '../shared/signals.js'
import { compat } from '../shared/compat.js'
import { guildServerClient } from '../guild-server/client.js'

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
    const report = records.machineRecord(message, records.RECORD_KIND.Report)
    if (report === undefined || String(report.commissionId) !== String(commissionId)) continue
    const round = Number.isSafeInteger(report.round) && report.round > 0 ? report.round : 1
    if (found !== undefined && round < found.round) continue
    const reportResult = reportHelper.reportOf(report)
    found = {
      round,
      summary: typeof report.summary === 'string' ? report.summary : '',
      outcome: report.outcome === 'declined' ? 'declined' : 'completed',
      artifacts: Array.isArray(report.artifacts) ? report.artifacts : [],
      // The status route hands the publisher the same file references the
      // report carried; the receiver resolves each location through its
      // registered protocol.
      files: (records.fileRecords(report.files) ?? []),
      ...(reportResult === undefined ? {} : { extra: { report: reportResult } }),
    }
  }
  return found
}

/** Highest-round commission block for one commission, from model-visible messages. */
function findCommission(messages, commissionId) {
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
 *   settings: object,
 *   logger?: object,
 *   controller?: object,
 *   registry?: object,
 *   fileUploads?: object,
 *   attachments?: object,
 *   fs?: object,
 *   webServer?: object,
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
    bus,
    blobs,
    identity,
    fileProtocols,
  } = deps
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
   * Text travels on SSE; bytes do not. Each file reference is resolved through
   * the registered file protocol (the bundled `guild-server` protocol pulls
   * from `GET /commissions/{commissionId}/blobs/{digest}`) before
   * `acceptCommission`/`appendCommission` runs, so a failed location does not create an
   * agent session. A failure rejects with the file name, digest and reason; the
   * caller turns it into a declined report.
   * @param {object} peer - configured guild-server implementation.
   * @param {string} commissionId - commission the event belongs to.
   * @param {string} guildId - Guild Server blob namespace.
   * @param {unknown} rawFiles - event `files` array.
   * @returns {Promise<Array<object>>} normalized file references.
   */
  async function prefetchEventFiles(peer, commissionId, guildId, rawFiles) {
    const limits = sharedFiles.fileLimitsOf(receiver)
    const source = Array.isArray(rawFiles) ? rawFiles : []
    const files = sharedProtocol.normalizeFiles(source, limits.maxFilesPerSet + 1)
    if (files.length > limits.maxFilesPerSet) {
      throw new Error(`附件数量 ${files.length} 超过本机 receiver.maxFilesPerSet（${limits.maxFilesPerSet}）`)
    }
    if (files.length !== source.length) {
      throw new Error('附件描述不完整：每个条目需要 name 和 location.protocol')
    }
    if (files.length === 0) return files
    if (receiver.acceptFiles === false) throw new Error('本机 receiver.acceptFiles 为 false，不接受附件')
    let total = 0
    for (const file of files) if (Number.isSafeInteger(file.bytes)) total += file.bytes
    if (total > limits.maxFileSetBytes) {
      throw new Error(`附件合计 ${total} B 超过本机 receiver.maxFileSetBytes（${limits.maxFileSetBytes} B）`)
    }
    const request = { peerId: peer.id, commissionId, namespace: guildId, sameNode: false, limits }
    for (const file of files) {
      try {
        const pull = await fileFlow.pullFileSource({
          protocols: fileProtocols,
          file,
          request,
          signal: signals.commitSignal(),
        })
        await pull.cleanup?.()
      } catch (error) {
        const digest = file.location?.extra?.digest
        const label = typeof digest === 'string' && digest !== ''
          ? `${file.name}（${digest}）`
          : file.name
        throw new Error(`${label}：${String(error?.message ?? error)}`, { cause: error })
      }
    }
    return files
  }

  /**
   * End a commission whose attachments could not be fetched: the Guild Server records a
   * declined round and the commission does not hang waiting for a session that was
   * never created. The report is best effort; a second failure is logged.
   */
  async function declineRelayedCommission(peer, commissionId, round, reason) {
    const summary = `附件拉取失败：${reason}`
    logger?.warn?.(`session-guild: 来自 Guild Server「${peer.id}」的委托 ${commissionId} 未被接收：${summary}`)
    try {
      await guildServerClient.report(peer, commissionId, {
        round: Number.isSafeInteger(round) && round > 0 ? round : 1,
        status: records.RECORD_STATUS.Declined,
        summary,
      }, identity)
    } catch (error) {
      logger?.warn?.(`session-guild: 无法向 Guild Server「${peer.id}」回报已拒绝的委托 ${commissionId}：${String(error?.message ?? error)}`)
    }
    return true
  }

  /** Session messages for status, live first and cold second. */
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
      throw httpError(404, 'not-found', `session ${sessionId} 不存在或不可读：${String(error?.message ?? error)}`)
    }
  }

  /**
   * One commission's current status.
   * @param {{ commissionId: string, sessionId?: string, principal: object }} request
   */
  async function statusOfCommission({ commissionId, sessionId, principal }) {
    const entry = await ledger.get(commissionId)
    if (auth.perNode && entry !== undefined && entry.nodeId !== undefined && entry.nodeId !== principal.id) {
      throw httpError(403, 'forbidden', '该委托属于另一个节点')
    }
    const id = entry?.commissionSessionId ?? sessionId
    if (typeof id !== 'string' || id === '') {
      throw httpError(404, 'not-found', `本机台账中没有委托 ${commissionId} 的 commissionSession；请先发布它`)
    }
    const { messages, live } = await messagesFor(id)
    const report = findReport(messages, commissionId)
    const commission = findCommission(messages, commissionId)
    if (report === undefined && commission === undefined && entry === undefined) {
      throw httpError(404, 'not-found', `会话 ${id} 中没有委托 ${commissionId} 的记录`)
    }
    const state = await compat.sessionState(controller, id, signals.commitSignal())
    let title
    if (live !== undefined) title = await sessions.sessionTitleOf(id)
    const group = commission?.group ?? (typeof entry?.group === 'string' ? entry.group : undefined)
    const access = commission?.access ?? (entry?.access !== undefined ? entry.access : undefined)
    return {
      ok: true,
      protocol: sharedProtocol.PROTOCOL_VERSION,
      commissionId,
      commissionSessionId: id,
      status: report === undefined ? records.RECORD_STATUS.InProgress : report.outcome,
      round: report?.round ?? commission?.round ?? entry?.round ?? 1,
      ...(report === undefined ? {} : {
        summary: report.summary,
        outcome: report.outcome,
        ...(report.artifacts.length === 0 ? {} : { artifacts: report.artifacts }),
        ...(report.files.length === 0 ? {} : { files: report.files }),
        ...(report.extra === undefined ? {} : { extra: report.extra }),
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
  async function acceptCommission(body, principal, options = {}) {
    const protocol = body.protocol
    if (protocol !== undefined && protocol !== sharedProtocol.PROTOCOL_VERSION) {
      throw httpError(400, 'protocol', `协议版本不匹配：本机 ${sharedProtocol.PROTOCOL_VERSION}，请求 ${String(protocol)}`)
    }
    const commissionId = typeof body.commissionId === 'string' ? body.commissionId.trim() : ''
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(commissionId)) {
      throw httpError(400, 'request', 'commissionId 必填，且必须是安全的 id')
    }
    const commissionText = typeof body.commission === 'string' ? body.commission.trim() : ''
    if (commissionText === '') throw httpError(400, 'request', 'commission 不能为空')
    // `client` is the original commissionClient (display and receive policy);
    // `guild` is the Guild Server that forwarded the request and whose
    // namespace receives report files. Neither is an authentication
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
      throw httpError(400, 'request', String(error?.message ?? error))
    }
    const requestedSandboxPermission = typeof body.sandboxPermission === 'string' && body.sandboxPermission.trim() !== ''
      ? body.sandboxPermission.trim()
      : null
    // Validate the file-reference envelopes before policy and creation; each
    // referenced location is pulled later through its registered protocol.
    const rawFiles = Array.isArray(body.files) ? body.files : []
    // Parse at most one past the local limit so "too many" is distinguishable
    // from a malformed entry, and so the cap comes from receiver config only.
    const files = sharedProtocol.normalizeFiles(rawFiles, receiver.maxFilesPerSet + 1)
    if (files.length > receiver.maxFilesPerSet) {
      throw httpError(400, 'request', `文件过多：${files.length} > receiver.maxFilesPerSet（${receiver.maxFilesPerSet}）`)
    }
    if (files.length !== rawFiles.length) {
      throw httpError(400, 'request', 'files 的每个条目都必须有 name 和 location.protocol')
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
        files,
      }))
      .digest('hex')
    // A retry while the first request is still creating/prompting must join
    // that promise, not return the half-written ledger entry.
    const pending = pendingPublishes.get(commissionId)
    if (pending !== undefined) return await pending
    const existing = await ledger.get(commissionId)
    if (existing !== undefined) {
      if (typeof existing.requestHash === 'string' && existing.requestHash !== requestHash) {
        throw httpError(409, 'conflict', `委托 ${commissionId} 已被接受，但内容不同`)
      }
      return {
        ok: true,
        protocol: sharedProtocol.PROTOCOL_VERSION,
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
      serverPeerId: options.serverPeerId,
      fileContext: options.fileContext ?? { principalId: principal.id },
    })
    pendingPublishes.set(commissionId, promise)
    try {
      return await promise
    } finally {
      pendingPublishes.delete(commissionId)
    }
  }

  /** The creation/delivery half of `acceptCommission`. */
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
    serverPeerId,
    fileContext,
  }) {
    if (controller === undefined) {
      throw httpError(503, 'server', '未挂载 sessionController，本节点无法创建 commissionSession')
    }
    const notes = [...(decision.notes ?? [])]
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
        throw error instanceof Error && error.status !== undefined
          ? error
          : httpError(502, 'files', `会话 ${sessionId} 已在「${workspace.title}」中创建，但文件无法暂存：${String(error?.message ?? error)}`)
      }
    }

    const implementation = serverPeerId === undefined ? 'p2p' : 'server'
    const remote = {
      role: 'agent',
      node: remotePeerId,
      nodeName: remotePeerName,
      ...(serverPeerId === undefined ? {} : { server: String(serverPeerId) }),
      client: clientBlock,
      ...(guildBlock === undefined ? {} : { guild: guildBlock }),
      // The peer namespace the target will read/write report files under:
      // guild.nodeId when forwarded, otherwise the authenticated principal.
      namespace: guildId,
      commissionId,
    }
    const extra = p2pExtra.compose({ remote, group, access })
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
    const text = [
      `来自「${clientTitle ?? '另一台机器'}」的远端委托（节点「${remotePeerName}」/ ${remotePeerId}）：`,
      commissionText,
      '',
      '——',
      `远端执行规则（以本条为准）：本会话运行在远端节点「${receiver.nodeName}」上，commissionClient 在另一台机器上。`,
      '先加载 guild-receive skill，按其中规则判断是否接收；该 skill 随插件安装，无需手工拷贝。若本机无法或不愿接收，直接调用 guild_report，把 outcome 设为 declined，并在 summary 里说明原因；不要开始做。',
      '若 guild-receive skill 不可用（节点插件版本较旧），不要自行套用硬规则：先问本会话的人接不接；没有人可问时，用 declined 说明缺少判断依据，不要开始做。',
      '若接收：按委托正文里的要求完成工作与回报；调用 guild_report 时，把产物在本机上的绝对路径写进 artifacts。'
        + '若要把文件本体回传给 commissionClient，把它们的绝对路径写进 guild_report 的 files；接收方支持时文件会跨机传输。',
      ...(fileMetas.length === 0
        ? []
        : [`随本委托附带 ${fileMetas.length} 个文件（见消息附件）：${fileMetas.map(file => file.name).join('、')}。这些是只读副本，需要修改时先复制到工作区。`]),
      ...((receiver.allowedWorkspaces ?? []).length === 0
        ? []
        : [`本机暴露给节点的工作区：${(receiver.allowedWorkspaces ?? []).join('、')}（只有名称）。`]),
      `接不接按 guild-receive skill 里的「节点 × 工作区」对应关系判断：节点「${remotePeerName}」/ ${remotePeerId} 与当前 workspace 的组合没有对应上，就拒收。`,
      `本会话权限：${applied}（本机默认值；commissionClient 只能声明需求，不能指定执行权限；需要更高权限时由本会话的人放行，仍受本机 sandbox/approval 策略约束）。`,
      ...notes.map(note => `注意：${note}`),
    ].join('\n')

    // Publish the ownership record before the prompt: a fast or scripted
    // agent can report immediately, and a per-peer SSE subscriber filters
    // events through this entry. A delivery failure removes it again.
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
        note: `远端投递失败：${String(error?.message ?? error)}`,
      })
      await ledger.delete(commissionId)
      throw httpError(502, 'server', `会话 ${sessionId} 已在「${workspace.title}」中创建，但委托内容未送达：${String(error?.message ?? error)}`)
    }

    return {
      ok: true,
      protocol: sharedProtocol.PROTOCOL_VERSION,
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
    const files = sharedProtocol.normalizeFiles(rawFiles, receiver.maxFilesPerSet + 1)
    if (files.length > receiver.maxFilesPerSet) {
      throw httpError(400, 'request', `文件过多：${files.length} > receiver.maxFilesPerSet（${receiver.maxFilesPerSet}）`)
    }
    if (files.length !== rawFiles.length) {
      throw httpError(400, 'request', 'files 的每个条目都必须有 name 和 location.protocol')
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
    const entry = await ledger.get(commissionId)
    await authorizeCommission(entry, principal)
    // `commissionId` alone identifies the commission on the wire; the session
    // mapping stays local in the ledger (an old caller's session id is only a
    // compatibility fallback when the ledger has no entry).
    const requestedSessionId = typeof body.commissionSessionId === 'string' ? body.commissionSessionId : ''
    const sessionId = typeof entry?.commissionSessionId === 'string' && entry.commissionSessionId !== ''
      ? entry.commissionSessionId
      : requestedSessionId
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
      throw httpError(502, 'server', `会话 ${sessionId} 未收到追加：${String(error?.message ?? error)}`)
    }
    // The agent side shares this cache; reopen the round before its next
    // `guild_report`, or the report would look like a duplicate of the old one.
    const current = cache.get(commissionId)
    if (current !== undefined) {
      cache.patch(commissionId, {
        status: records.RECORD_STATUS.InProgress,
        round,
        outcome: undefined,
        summary: undefined,
        artifacts: undefined,
        reportedAt: undefined,
        note: undefined,
      })
    } else if (entry !== undefined) {
      const extra = p2pExtra.compose({ remote, group: entry.group, access: entry.access })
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
        extra,
      })
    }
    if (entry !== undefined) await ledger.put({ ...entry, round })
    return { ok: true, protocol: sharedProtocol.PROTOCOL_VERSION, commissionId, commissionSessionId: sessionId, round }
  }

  /** Wake or restore a peer's commission session. */
  async function resumeCommission(body, principal) {
    const commissionId = typeof body.commissionId === 'string' ? body.commissionId : ''
    if (commissionId === '') throw httpError(400, 'request', 'commissionId 必填')
    const entry = await ledger.get(commissionId)
    await authorizeCommission(entry, principal)
    const requestedSessionId = typeof body.commissionSessionId === 'string' ? body.commissionSessionId : ''
    const sessionId = typeof entry?.commissionSessionId === 'string' && entry.commissionSessionId !== ''
      ? entry.commissionSessionId
      : requestedSessionId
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
          throw httpError(500, 'server', `会话 ${sessionId} 无法取消归档：${String(error?.message ?? error)}`)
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
      throw httpError(502, 'server', `会话 ${sessionId} 无法唤醒：${String(error?.message ?? error)}`)
    }
    return { ok: true, protocol: sharedProtocol.PROTOCOL_VERSION, commissionId, commissionSessionId: sessionId, restored, delivered: true }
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
      try {
        files = await prefetchEventFiles(peer, commissionId, guildInfo.nodeId, event.files)
      } catch (error) {
        return await declineRelayedCommission(peer, commissionId, event.round, String(error?.message ?? error))
      }
      const principal = {
        id: guildInfo.nodeId,
        name: guildInfo.nodeName ?? guildInfo.nodeId,
        source: 'signed-request',
        scopes: ['guild'],
      }
      await acceptCommission({ ...event, files, protocol: undefined }, principal, {
        serverPeerId: peer.id,
        fileContext: { peerId: peer.id, namespace: guildInfo.nodeId },
      })
      return true
    }
    if (entry === undefined) {
      throw new Error(`Guild Server 事件 ${type}（委托 ${commissionId}）早于 commission.assigned 到达；本节点没有对应的 commissionSession`)
    }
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
      try {
        files = await prefetchEventFiles(peer, commissionId, guildId, event.files)
      } catch (error) {
        return await declineRelayedCommission(peer, commissionId, event.round ?? entry.round, String(error?.message ?? error))
      }
      await appendCommission(
        { ...event, files, commissionId },
        principal,
        { fileContext: { peerId: peer.id, namespace: guildId } },
      )
      return true
    }
    if (type === 'commission.resumed') {
      await resumeCommission({ commissionId }, principal)
      return true
    }
    return false
  }

  /** Cancel one peer commission's active turn. */
  async function cancelCommission(body, principal) {
    const commissionId = typeof body.commissionId === 'string' ? body.commissionId : ''
    if (commissionId === '') throw httpError(400, 'request', 'commissionId 必填')
    const entry = await ledger.get(commissionId)
    await authorizeCommission(entry, principal)
    const requestedSessionId = typeof body.commissionSessionId === 'string' ? body.commissionSessionId : ''
    const sessionId = typeof entry?.commissionSessionId === 'string' && entry.commissionSessionId !== ''
      ? entry.commissionSessionId
      : requestedSessionId
    if (sessionId === '') {
      throw httpError(404, 'not-found', `本机台账中没有委托 ${commissionId} 的 commissionSession；请先发布它`)
    }
    if (controller === undefined) throw httpError(503, 'server', '未挂载 sessionController')
    controller.cancel({ sessionId })
    return { ok: true, protocol: sharedProtocol.PROTOCOL_VERSION, commissionId, commissionSessionId: sessionId, cancelled: true }
  }

  /** A peer may only touch its own accepted commissions. */
  async function authorizeCommission(entry, principal) {
    if (entry === undefined) return
    if (auth.perNode && entry.nodeId !== undefined && entry.nodeId !== principal.id) {
      throw httpError(403, 'forbidden', '该委托属于另一个节点')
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
    res.write(`event: ready\ndata: ${JSON.stringify({ protocol: sharedProtocol.PROTOCOL_VERSION, node: nodeRef(), description: receiver.description })}\n\n`)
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
      if (!auth.perNode) {
        send(event)
        return
      }
      void (async () => {
        try {
          const entry = await ledger.get(String(event?.commissionId ?? ''))
          if (entry?.nodeId !== principal.id) return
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
        error: '本节点不接受文件传输（receiver.acceptFiles 为 false，或未挂载 blob store）',
        protocol: sharedProtocol.PROTOCOL_VERSION,
      })
      return
    }
    const authenticated = await authenticateStream(req, url.pathname + url.search)
    if (authenticated.principal === undefined) {
      json(res, 401, {
        ok: false,
        code: authenticated.code ?? 'unauthorized',
        error: authenticated.reason ?? '认证失败',
        protocol: sharedProtocol.PROTOCOL_VERSION,
      })
      return
    }
    const principal = authenticated.principal

    if (req.method === 'POST' && rest === '/blobs') {
      try {
        const stored = await blobs.put(principal.id, req, { limit: receiver.maxFileBytes })
        json(res, 201, {
          ok: true,
          protocol: sharedProtocol.PROTOCOL_VERSION,
          digest: stored.digest,
          bytes: stored.bytes,
        })
      } catch (error) {
        const tooLarge = error?.code === 'blob-too-large' || error?.code === 'blob-quota'
        json(res, tooLarge ? 413 : 500, {
          ok: false,
          code: error?.code ?? 'request',
          error: String(error?.message ?? error),
          protocol: sharedProtocol.PROTOCOL_VERSION,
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
        json(res, 404, { ok: false, code: 'not-found', error: `文件 ${digest} 未存储在本节点名下`, protocol: sharedProtocol.PROTOCOL_VERSION })
        return
      }
      let size
      try {
        size = (await stat(path)).size
      } catch {
        json(res, 404, { ok: false, code: 'not-found', error: `文件 ${digest} 已不存在`, protocol: sharedProtocol.PROTOCOL_VERSION })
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

    json(res, 404, { ok: false, code: 'not-found', error: `未知的 blob 路由 ${req.method} ${rest}`, protocol: sharedProtocol.PROTOCOL_VERSION })
  }

  /** Route one authenticated request. */
  async function route(req, res) {
    const url = new URL(req.url ?? '/', 'http://guild.local')
    const base = receiver.path
    if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) {
      json(res, 404, { ok: false, code: 'not-found', error: '未知的 guild 接收器路径', protocol: sharedProtocol.PROTOCOL_VERSION })
      return
    }
    const rest = url.pathname.slice(base.length) || '/'

    // Public identity: a peer may fetch the public key before it is trusted.
    // Only the public half is ever returned.
    if (req.method === 'GET' && rest === '/identity') {
      json(res, 200, {
        ok: true,
        protocol: sharedProtocol.PROTOCOL_VERSION,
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
        error: authenticated.reason ?? '认证失败',
        protocol: sharedProtocol.PROTOCOL_VERSION,
      })
      return
    }
    const principal = authenticated.principal
    const body = hasBody ? parseJsonBody(rawBody) : {}

    if (req.method === 'GET' && rest === '/health') {
      json(res, 200, {
        ok: true,
        protocol: sharedProtocol.PROTOCOL_VERSION,
        node: { id: receiver.nodeId, name: receiver.nodeName },
      })
      return
    }

    if (req.method === 'GET' && rest === '/workspaces') {
      if (registry === undefined) {
        json(res, 503, { ok: false, code: 'server', error: '本节点未挂载 workspaceRegistry', protocol: sharedProtocol.PROTOCOL_VERSION })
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
        protocol: sharedProtocol.PROTOCOL_VERSION,
        workspaces: listed,
      })
      return
    }

    if (req.method === 'POST' && rest === '/commissions') {
      const result = await acceptCommission(body, principal)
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
          commissions.push(await statusOfCommission({
            commissionId,
            sessionId: typeof item.commissionSessionId === 'string' && item.commissionSessionId !== '' ? item.commissionSessionId : undefined,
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
      json(res, 200, { ok: true, protocol: sharedProtocol.PROTOCOL_VERSION, commissions })
      return
    }

    const match = /^\/commissions\/([^/]+)(?:\/(append|resume|cancel))?$/u.exec(rest)
    if (match !== null) {
      const commissionId = decodeURIComponent(match[1])
      const suffix = match[2]
      if (req.method === 'GET' && suffix === undefined) {
        const sessionId = url.searchParams.get('commissionSessionId') ?? undefined
        json(res, 200, await statusOfCommission({ commissionId, sessionId, principal }))
        return
      }
      if (req.method === 'POST' && suffix !== undefined) {
        const payload = { ...body, commissionId }
        if (suffix === 'append') json(res, 200, await appendCommission(payload, principal))
        else if (suffix === 'resume') json(res, 200, await resumeCommission(payload, principal))
        else json(res, 200, await cancelCommission(payload, principal))
        return
      }
    }

    json(res, 404, { ok: false, code: 'not-found', error: `未知的 guild 接收器路由 ${req.method} ${rest}`, protocol: sharedProtocol.PROTOCOL_VERSION })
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
        protocol: sharedProtocol.PROTOCOL_VERSION,
      })
      if (status >= 500) logger?.warn?.(`session-guild: 接收器请求失败：${String(error?.stack ?? error)}`)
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
      logger?.warn?.(`session-guild: receiver.listen 无法创建监听器：${String(error)}`)
      return undefined
    }
    server.on('error', error => {
      logger?.warn?.(`session-guild: receiver.listen 在 ${host}:${port} 上失败：${String(error)}`)
    })
    try {
      server.listen(port, host, () => {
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
      logger?.warn?.(`session-guild: receiver.listen 无法启动：${String(error)}`)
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
    const server = scope?.get?.('webServer') ?? webServer
    if (server === undefined || typeof server.register !== 'function') {
      logger?.warn?.(
        'session-guild: receiver.enabled 为 true，但该宿主没有 webServer 且未配置 receiver.listen；'
        + '接收器路由不可用（桌面宿主应配置 receiver.listen）',
      )
      return undefined
    }
    try {
      const dispose = server.register({
        kind: 'prefix',
        path: receiver.path,
        // The guild route authenticates requests itself (X-Guild-Node /
        // X-Guild-Auth); /identity is intentionally public for key exchange.
        auth: 'anonymous',
        handler: (req, res) => { void handle(req, res) },
      })
      logger?.info?.(
        `session-guild: 节点接收器路由监听于 ${receiver.path}（节点 ${receiver.nodeId}，${auth.name}，${receiver.trustedNodes.length} 个受信节点）`,
      )
      return dispose
    } catch (error) {
      logger?.warn?.(`session-guild: 无法注册接收器路由 ${receiver.path}：${String(error)}`)
      return undefined
    }
  }

  return { handle, mount, statusOfCommission, acceptCommission, acceptServerEvent, appendCommission, resumeCommission, cancelCommission }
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
    bus: runtime.bus,
    blobs: runtime.blobs,
    identity: runtime.identity,
    fileProtocols: runtime.fileProtocols,
  })
  const effect = typeof scope?.effect === 'function' ? scope.effect.bind(scope) : ctx.effect.bind(ctx)
  effect(() => handler.mount(scope))
}

export const receiver = Object.freeze({ createRemoteControl, mountRemoteControl })
