/**
 * Receiver-side control route.
 *
 * The route is registered on the peer's existing `ctx.webServer`, or, when
 * `control.listen` is configured, on a dedicated HTTP(S) listener owned by the
 * plugin (a desktop host's own web server is loopback-only). Neither is a
 * second session system. Each request is handled as
 * `authn -> permission policy -> operation`:
 * - the auth provider maps the bearer token to a principal;
 * - the policy decides whether the principal may publish to that workspace and
 *   which preset the contractor gets;
 * - the operation creates an ordinary Session through `sessionController`,
 *   exactly like a local `guild_publish_quest`.
 *
 * Reports are pushed on the `/events` server-sent event stream the initiator
 * opens. If no initiator is connected, the report stays in the contractor
 * Session's own history and the initiator reconciles it later.
 * @module dsh-session-guild/lib/remote/server
 */

import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import http from 'node:http'
import https from 'node:https'
import { PROTOCOL_VERSION, RemoteNodeError } from './protocol.js'
import { messagesOf, machineRecord, QUEST, REPORT, questLabel, questRecord, recordBlock } from '../records.js'
import { reportingDiscipline, questMode, isQuestMode } from '../quest-mode.js'
import { questSessionTitle } from '../sessions.js'
import { commitSignal } from '../signals.js'

/**
 * Pick a bind address when `control.listen.host` is omitted: the first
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
        reject(httpError(413, 'request', `请求体超过 ${limit} 字节上限；缩小委托或调大 control.maxBodyBytes`))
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
/** Highest-round report block for one quest, from model-visible messages. */
function findReport(messages, questId) {
  let found
  for (const message of messages ?? []) {
    const report = machineRecord(message, REPORT)
    if (report === undefined || String(report.questId) !== String(questId)) continue
    const round = Number.isSafeInteger(report.round) && report.round > 0 ? report.round : 1
    if (found !== undefined && round < found.round) continue
    found = {
      round,
      summary: typeof report.summary === 'string' ? report.summary : '',
      outcome: report.outcome === 'declined' ? 'declined' : 'completed',
      artifacts: Array.isArray(report.artifacts) ? report.artifacts : [],
    }
  }
  return found
}

/** Highest-round quest block for one quest, from model-visible messages. */
function findQuest(messages, questId) {
  let found
  for (const message of messages ?? []) {
    const quest = machineRecord(message, QUEST)
    if (quest === undefined || String(quest.questId) !== String(questId)) continue
    const round = Number.isSafeInteger(quest.round) && quest.round > 0 ? quest.round : 1
    if (found !== undefined && round < found.round) continue
    found = { round, workspace: quest.workspace, permission: quest.permission, mode: quest.mode }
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
 * Build the receiver control handler.
 * @param {{
 *   ctx: object,
 *   settings: object,
 *   host: object,
 *   workspaces: object,
 *   sessions: object,
 *   permissions: object,
 *   models: object,
 *   cache: object,
 *   ledger: object,
 *   auth: object,
 *   policy: object,
 *   bus: object,
 *   identity?: object,
 * }} deps
 */
export function createRemoteControl(deps) {
  const { ctx, settings, host, workspaces, sessions, permissions, models, cache, ledger, auth, policy, bus, identity } = deps
  const control = settings.control
  /** questId -> in-flight publish promise (a retry while the first is running joins it). */
  const pendingPublishes = new Map()

  /** Resolve the workspace on this peer, rejecting with the local list on a miss. */
  async function localWorkspace(selector) {
    try {
      return await workspaces.matchWorkspace(selector)
    } catch (error) {
      throw httpError(400, 'request', String(error?.message ?? error))
    }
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
   * One quest's current status.
   * @param {{ questId: string, sessionId?: string, principal: object }} request
   */
  async function statusOfQuest({ questId, sessionId, principal }) {
    const entry = await ledger.get(questId)
    if (auth.perPeer && entry !== undefined && entry.peerId !== undefined && entry.peerId !== principal.id) {
      throw httpError(403, 'forbidden', 'this quest belongs to another peer')
    }
    const id = sessionId ?? entry?.sessionId
    if (typeof id !== 'string' || id === '') {
      throw httpError(404, 'not-found', `quest ${questId} is not known on this peer; publish it first or pass its sessionId`)
    }
    const { messages, live } = await messagesFor(id)
    const report = findReport(messages, questId)
    const quest = findQuest(messages, questId)
    if (report === undefined && quest === undefined && entry === undefined) {
      throw httpError(404, 'not-found', `quest ${questId} is not recorded in session ${id}`)
    }
    const controller = host.controller()
    const state = controller === undefined
      ? undefined
      : await host.adapter().state(controller, id, commitSignal())
    let title
    if (live !== undefined) title = await sessions.sessionTitleOf(id)
    return {
      ok: true,
      protocol: PROTOCOL_VERSION,
      questId,
      sessionId: id,
      status: report === undefined ? 'in_progress' : report.outcome,
      round: report?.round ?? quest?.round ?? entry?.round ?? 1,
      ...(report === undefined ? {} : {
        summary: report.summary,
        outcome: report.outcome,
        ...(report.artifacts.length === 0 ? {} : { artifacts: report.artifacts }),
      }),
      ...(title === undefined ? {} : { title }),
      archived: workspaces.archivedIds().includes(id),
      running: state?.running === true,
      active: state?.active === true,
      checkedAt: Date.now(),
    }
  }

  /** Publish one quest: create the ordinary contractor session and deliver it. */
  async function acceptQuest(body, principal) {
    const protocol = body.protocol
    if (protocol !== undefined && protocol !== PROTOCOL_VERSION) {
      throw httpError(400, 'protocol', `协议版本不匹配：本机 ${PROTOCOL_VERSION}，请求 ${String(protocol)}`)
    }
    const questId = typeof body.questId === 'string' ? body.questId.trim() : ''
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(questId)) {
      throw httpError(400, 'request', 'questId is required and must be a safe id')
    }
    const questText = typeof body.quest === 'string' ? body.quest.trim() : ''
    if (questText === '') throw httpError(400, 'request', 'quest must not be empty')
    const mode = body.mode === undefined ? 'review' : body.mode
    if (!isQuestMode(mode)) throw httpError(400, 'request', 'mode must be "review" or "unattended"')
    const requestedPermission = typeof body.permission === 'string' && body.permission.trim() !== ''
      ? body.permission.trim()
      : null
    const workspace = await localWorkspace(body.workspace)
    const decision = await policy.evaluate({
      principal,
      action: 'publish',
      resource: { workspaceId: String(workspace.id) },
      requestedPermission,
    })
    if (!decision.allow) {
      throw httpError(decision.code === 'forbidden' || decision.code === 'over-ceiling' ? 403 : 400, decision.code ?? 'forbidden', decision.reason ?? 'permission denied')
    }

    const requestHash = createHash('sha256')
      .update(JSON.stringify({
        workspace: String(workspace.id),
        quest: questText,
        title: String(body.title ?? ''),
        mode,
        permission: requestedPermission,
        selection: body.selection ?? null,
        initiator: body.initiator?.nodeId ?? null,
      }))
      .digest('hex')
    // A retry while the first request is still creating/prompting must join
    // that promise, not return the half-written ledger entry.
    const pending = pendingPublishes.get(questId)
    if (pending !== undefined) return await pending
    const existing = await ledger.get(questId)
    if (existing !== undefined) {
      if (typeof existing.requestHash === 'string' && existing.requestHash !== requestHash) {
        throw httpError(409, 'conflict', `quest ${questId} was already accepted with different content`)
      }
      return {
        ok: true,
        protocol: PROTOCOL_VERSION,
        questId,
        sessionId: existing.sessionId,
        title: existing.title,
        workspace: { id: existing.workspaceId, title: existing.workspace, path: existing.path },
        permission: existing.permission,
        mode: existing.mode,
        duplicate: true,
        notes: ['该委托此前已被本机接收（幂等返回原会话）'],
      }
    }
    const promise = performAccept({ body, principal, questId, questText, mode, requestedPermission, workspace, decision, requestHash })
    pendingPublishes.set(questId, promise)
    try {
      return await promise
    } finally {
      pendingPublishes.delete(questId)
    }
  }

  /** The creation/delivery half of `acceptQuest`. */
  async function performAccept({ body, principal, questId, questText, mode, requestedPermission, workspace, decision, requestHash }) {
    const controller = host.controller()
    if (controller === undefined) {
      throw httpError(503, 'server', 'sessionController is not mounted, so this peer cannot create a contractor session')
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
    if (body.selection !== undefined && body.selection !== null) {
      try {
        await models.apply(sessionId, normalizeSelection(body.selection), notes)
      } catch (error) {
        throw httpError(400, 'request', `session ${sessionId} was created but the requested model is unavailable on this peer: ${String(error?.message ?? error)}`)
      }
    }
    const label = typeof body.title === 'string' && body.title.trim() !== '' ? body.title.trim() : questLabel({ quest: questText })
    const clientTitle = typeof body.client?.title === 'string' && body.client.title.trim() !== '' ? body.client.title.trim() : undefined
    const remotePeerId = typeof body.initiator?.nodeId === 'string' && body.initiator.nodeId.trim() !== ''
      ? body.initiator.nodeId.trim()
      : (auth.perPeer ? principal.id : 'peer')
    const remotePeerName = typeof body.initiator?.nodeName === 'string' && body.initiator.nodeName.trim() !== ''
      ? body.initiator.nodeName.trim()
      : (auth.perPeer ? principal.name : 'another machine')
    await sessions.renameSession(sessionId, questSessionTitle(label, clientTitle ?? '另一台机器', settings.titleMaxBytes), notes)

    const record = {
      id: questId,
      clientSessionId: typeof body.client?.sessionId === 'string' ? body.client.sessionId : '',
      contractorSessionId: sessionId,
      workspaceId: String(workspace.id),
      workspace: String(workspace.title ?? ''),
      workspacePath: String(workspace.path ?? ''),
      permission: applied,
      mode,
      quest: questText,
      label,
      status: 'in_progress',
      delivery: 'remote',
      round: 1,
      remote: {
        role: 'contractor',
        peer: remotePeerId,
        peerName: remotePeerName,
        questId,
      },
    }
    cache.add(record)

    const block = questRecord({
      questId,
      clientSessionId: record.clientSessionId,
      contractorSessionId: sessionId,
      workspace: record.workspace,
      workspacePath: record.workspacePath,
      permission: applied,
      mode,
      delivery: 'remote',
      round: 1,
      remote: record.remote,
    })
    const text = [
      `来自「${clientTitle ?? '另一台机器'}」的远端委托（节点「${remotePeerName}」）：`,
      questText,
      '',
      reportingDiscipline(mode),
      '',
      '——',
      `远端执行规则（以本条为准）：本会话运行在远端节点「${control.nodeName}」上，委托方在另一台机器上，只能收到回报文本，收不到文件。`,
      '先加载 guild-receive skill，按其中规则判断是否接收。若本机无法或不愿接收，直接调用 guild_report，把 outcome 设为 declined，并在 summary 里说明原因；不要开始做。',
      '若接收：完成后调用 guild_report（outcome 省略或 completed），把产物在本机上的绝对路径写进 artifacts；文件不会跨机传输。',
      `本会话权限：${applied}（由发起端请求，经本机策略核定；仍受本机 sandbox/approval 策略约束）。`,
      ...notes.map(note => `注意：${note}`),
    ].join('\n')

    // Publish the ownership record before the prompt: a fast or scripted
    // contractor can report immediately, and a per-peer SSE subscriber filters
    // events through this entry. A delivery failure removes it again.
    await ledger.put({
      questId,
      sessionId,
      peerId: principal.id,
      peerName: remotePeerName,
      workspaceId: String(workspace.id),
      workspace: String(workspace.title ?? ''),
      path: String(workspace.path ?? ''),
      permission: applied,
      mode,
      round: 1,
      requestHash,
      title: record.label,
      acceptedAt: Date.now(),
    })

    try {
      await controller.prompt({
        sessionId,
        requestId: `guild-remote:${questId}`,
        mode: 'queue',
        content: [{ type: 'text', text }, recordBlock(block)],
      }, commitSignal())
    } catch (error) {
      cache.patch(questId, {
        status: 'failed',
        note: `远端投递失败：${String(error?.message ?? error)}`,
      })
      await ledger.delete(questId)
      throw httpError(502, 'server', `session ${sessionId} was created in "${workspace.title}" but the requirement was not delivered: ${String(error?.message ?? error)}`)
    }

    return {
      ok: true,
      protocol: PROTOCOL_VERSION,
      questId,
      sessionId,
      title: record.label,
      workspace: { id: record.workspaceId, title: record.workspace, path: record.workspacePath },
      permission: applied,
      mode,
      duplicate: false,
      notes,
    }
  }

  /** Append a follow-up / next round to a peer's contractor session. */
  async function appendQuest(body, principal) {
    const questId = typeof body.questId === 'string' ? body.questId : ''
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const message = typeof body.message === 'string' ? body.message.trim() : ''
    if (questId === '' || sessionId === '' || message === '') {
      throw httpError(400, 'request', 'questId, sessionId, and message are required')
    }
    const entry = await ledger.get(questId)
    await authorizeQuest(entry, principal)
    if (workspaces.archivedIds().includes(sessionId)) {
      throw httpError(409, 'conflict', `session ${sessionId} is archived; call guild_resume first`)
    }
    const round = Number.isSafeInteger(body.round) && body.round > 0 ? body.round : 1
    const mode = isQuestMode(body.mode) ? body.mode : questMode(entry?.mode)
    const controller = host.controller()
    if (controller === undefined) throw httpError(503, 'server', 'sessionController is not mounted')
    const block = questRecord({
      questId,
      clientSessionId: '',
      contractorSessionId: sessionId,
      workspace: entry?.workspace,
      workspacePath: entry?.path,
      permission: entry?.permission,
      mode,
      delivery: 'remote',
      round,
      remote: {
        role: 'contractor',
        peer: entry?.peerId ?? principal.id,
        peerName: entry?.peerName ?? principal.name,
        questId,
      },
    })
    try {
      await controller.prompt({
        sessionId,
        requestId: `guild-remote-append:${questId}:${round}:${randomUUID()}`,
        mode: 'queue',
        content: [
          { type: 'text', text: `[guild append #${questId} round=${round}]\n${message}` },
          recordBlock(block),
        ],
      }, commitSignal())
    } catch (error) {
      throw httpError(502, 'server', `session ${sessionId} did not receive the follow-up: ${String(error?.message ?? error)}`)
    }
    // The contractor side shares this cache; reopen the round before its next
    // `guild_report`, or the report would look like a duplicate of the old one.
    const current = cache.get(questId)
    if (current !== undefined) {
      cache.patch(questId, {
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
        id: questId,
        clientSessionId: '',
        contractorSessionId: sessionId,
        workspaceId: entry.workspaceId,
        workspace: entry.workspace,
        workspacePath: entry.path,
        permission: entry.permission,
        mode,
        quest: '',
        label: entry.title ?? questId,
        status: 'in_progress',
        delivery: 'remote',
        round,
        remote: { role: 'contractor', peer: entry.peerId, peerName: entry.peerName, questId },
      })
    }
    if (entry !== undefined) await ledger.put({ ...entry, round })
    return { ok: true, protocol: PROTOCOL_VERSION, questId, sessionId, round }
  }

  /** Wake or restore a peer's contractor session. */
  async function resumeQuest(body, principal) {
    const questId = typeof body.questId === 'string' ? body.questId : ''
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    if (questId === '' || sessionId === '') throw httpError(400, 'request', 'questId and sessionId are required')
    const entry = await ledger.get(questId)
    await authorizeQuest(entry, principal)
    const controller = host.controller()
    if (controller === undefined) throw httpError(503, 'server', 'sessionController is not mounted')
    let restored = false
    if (workspaces.archivedIds().includes(sessionId)) {
      const registry = host.registry()
      if (registry !== undefined) {
        try {
          restored = await host.adapter().unarchive(registry, sessionId)
        } catch (error) {
          throw httpError(500, 'server', `session ${sessionId} could not be unarchived: ${String(error?.message ?? error)}`)
        }
      }
    }
    try {
      await controller.prompt({
        sessionId,
        requestId: `guild-remote-resume:${questId}:${randomUUID()}`,
        mode: 'queue',
        content: [{
          type: 'text',
          text: `[guild resume #${questId}]\n委托方要求继续这条委托。请接着上一轮的工作做下去；完成或到达需要拍板的点后，调用 guild_report 汇报进度。`,
        }],
      }, commitSignal())
    } catch (error) {
      throw httpError(502, 'server', `session ${sessionId} could not be woken: ${String(error?.message ?? error)}`)
    }
    return { ok: true, protocol: PROTOCOL_VERSION, questId, sessionId, restored, delivered: true }
  }

  /** Cancel one peer quest's active turn. */
  async function cancelQuest(body, principal) {
    const questId = typeof body.questId === 'string' ? body.questId : ''
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    if (questId === '' || sessionId === '') throw httpError(400, 'request', 'questId and sessionId are required')
    const entry = await ledger.get(questId)
    await authorizeQuest(entry, principal)
    const controller = host.controller()
    if (controller === undefined) throw httpError(503, 'server', 'sessionController is not mounted')
    controller.cancel({ sessionId })
    return { ok: true, protocol: PROTOCOL_VERSION, questId, sessionId, cancelled: true }
  }

  /** A per-peer token may only touch its own accepted quests. */
  async function authorizeQuest(entry, principal) {
    if (entry === undefined) return
    if (auth.perPeer && entry.peerId !== undefined && entry.peerId !== principal.id) {
      throw httpError(403, 'forbidden', 'this quest belongs to another peer')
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
    res.write(`event: ready\ndata: ${JSON.stringify({ protocol: PROTOCOL_VERSION, node: { id: control.nodeId, name: control.nodeName } })}\n\n`)
    const send = event => {
      try {
        res.write(`event: ${event.type ?? 'message'}\ndata: ${JSON.stringify(event)}\n\n`)
      } catch {
        // The connection is gone; the close handler unsubscribes.
      }
    }
    // A per-peer token must only receive its own reports, even though the bus
    // is process-wide. The shared-token deployment has one trust domain, so it
    // keeps the simple broadcast.
    const deliver = event => {
      if (!auth.perPeer) {
        send(event)
        return
      }
      void (async () => {
        try {
          const entry = await ledger.get(String(event?.questId ?? ''))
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

  /** Route one authenticated request. */
  async function route(req, res) {
    const url = new URL(req.url ?? '/', 'http://guild.local')
    const base = control.path
    if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) {
      json(res, 404, { ok: false, code: 'not-found', error: 'unknown guild control path', protocol: PROTOCOL_VERSION })
      return
    }
    const rest = url.pathname.slice(base.length) || '/'

    // Public identity: a peer may fetch the public key before it is trusted.
    // Only the public half is ever returned.
    if (req.method === 'GET' && rest === '/identity') {
      json(res, 200, {
        ok: true,
        protocol: PROTOCOL_VERSION,
        node: { id: control.nodeId, name: control.nodeName },
        auth: control.auth,
        ...(identity?.publicKeyBase64 === undefined ? {} : { publicKey: identity.publicKeyBase64 }),
        ...(identity?.fingerprint === undefined ? {} : { fingerprint: identity.fingerprint }),
      })
      return
    }

    const method = req.method ?? 'GET'
    const hasBody = method !== 'GET' && method !== 'HEAD'
    const rawBody = hasBody ? await readRequestBody(req, control.maxBodyBytes) : ''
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
      }, control.auth === 'static' ? { 'www-authenticate': 'Bearer' } : {})
      return
    }
    const principal = authenticated.principal
    const body = hasBody ? parseJsonBody(rawBody) : {}

    if (req.method === 'GET' && rest === '/health') {
      json(res, 200, {
        ok: true,
        protocol: PROTOCOL_VERSION,
        node: { id: control.nodeId, name: control.nodeName },
        plugin: 'session-guild',
        capabilities: {
          os: process.platform,
          arch: process.arch,
        },
      })
      return
    }

    if (req.method === 'GET' && rest === '/workspaces') {
      const registry = host.registry()
      if (registry === undefined) {
        json(res, 503, { ok: false, code: 'server', error: 'workspaceRegistry is not mounted on this peer', protocol: PROTOCOL_VERSION })
        return
      }
      const listed = registry.list()
        .filter(workspace => policy.exposesWorkspace(workspace))
        .map(workspace => ({ id: String(workspace.id), title: String(workspace.title ?? ''), path: String(workspace.path ?? '') }))
      json(res, 200, {
        ok: true,
        protocol: PROTOCOL_VERSION,
        node: { id: control.nodeId, name: control.nodeName },
        workspaces: listed,
      })
      return
    }

    if (req.method === 'POST' && rest === '/quests') {
      const result = await acceptQuest(body, principal)
      json(res, result.duplicate ? 200 : 201, result)
      return
    }

    if (req.method === 'GET' && rest === '/events') {
      openEvents(req, res, principal)
      return
    }

    if (req.method === 'POST' && rest === '/quests/status') {
      const items = Array.isArray(body.quests) ? body.quests.slice(0, 200) : []
      const quests = []
      for (const item of items) {
        const questId = typeof item?.questId === 'string' ? item.questId : ''
        if (questId === '') continue
        try {
          quests.push(await statusOfQuest({
            questId,
            sessionId: typeof item.sessionId === 'string' && item.sessionId !== '' ? item.sessionId : undefined,
            principal,
          }))
        } catch (error) {
          quests.push({
            ok: false,
            questId,
            status: 'missing',
            code: error.code ?? 'not-found',
            error: error.message,
          })
        }
      }
      json(res, 200, { ok: true, protocol: PROTOCOL_VERSION, quests })
      return
    }

    const match = /^\/quests\/([^/]+)(?:\/(append|resume|cancel))?$/u.exec(rest)
    if (match !== null) {
      const questId = decodeURIComponent(match[1])
      const suffix = match[2]
      if (req.method === 'GET' && suffix === undefined) {
        const sessionId = url.searchParams.get('sessionId') ?? undefined
        json(res, 200, await statusOfQuest({ questId, sessionId, principal }))
        return
      }
      if (req.method === 'POST' && suffix !== undefined) {
        const payload = { ...body, questId }
        if (suffix === 'append') json(res, 200, await appendQuest(payload, principal))
        else if (suffix === 'resume') json(res, 200, await resumeQuest(payload, principal))
        else json(res, 200, await cancelQuest(payload, principal))
        return
      }
    }

    json(res, 404, { ok: false, code: 'not-found', error: `unknown guild control route ${req.method} ${rest}`, protocol: PROTOCOL_VERSION })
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
      if (status >= 500) ctx.logger?.warn?.(`session-guild: control request failed: ${String(error?.stack ?? error)}`)
    }
  }

  /**
   * Start a plugin-owned listener. This is the desktop path: its host web
   * server is bound to loopback, so a published LAN address needs its own port.
   */
  function mountDedicated() {
    const listen = control.listen
    const host = listen.host ?? autoListenHost()
    const { port, tls } = listen
    const listener = (req, res) => { void handle(req, res) }
    let server
    try {
      server = tls === undefined
        ? http.createServer(listener)
        : https.createServer({ cert: readFileSync(tls.certFile), key: readFileSync(tls.keyFile) }, listener)
    } catch (error) {
      ctx.logger?.warn?.(`session-guild: control.listen could not create the listener: ${String(error)}`)
      return undefined
    }
    server.on('error', error => {
      ctx.logger?.warn?.(`session-guild: control.listen on ${host}:${port} failed: ${String(error)}`)
    })
    try {
      server.listen(port, host, () => {
        const address = server.address()
        const actualPort = address !== null && typeof address === 'object' ? address.port : port
        const hostText = host.includes(':') ? `[${host}]` : host
        const scheme = tls === undefined ? 'http' : 'https'
        ctx.logger?.info?.(
          `session-guild: peer control listener at ${scheme}://${hostText}:${actualPort}${control.path} `
          + `(dedicated${listen.host === undefined ? ', auto host' : ''}; node ${control.nodeId}, ${auth.name}, ${control.trustedPeers.length} trusted peer(s))`,
        )
      })
    } catch (error) {
      ctx.logger?.warn?.(`session-guild: control.listen could not start: ${String(error)}`)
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
    if (control.listen !== undefined) return mountDedicated()
    const webServer = scope?.get?.('webServer') ?? ctx.get?.('webServer')
    if (webServer === undefined || typeof webServer.register !== 'function') {
      ctx.logger?.warn?.(
        'session-guild: control.enabled is true but this host has no ctx.webServer and no control.listen; '
        + 'the control route is unavailable (desktop hosts should set control.listen)',
      )
      return undefined
    }
    try {
      const dispose = webServer.register({
        kind: 'prefix',
        path: control.path,
        handler: (req, res) => { void handle(req, res) },
      })
      ctx.logger?.info?.(
        `session-guild: peer control route listening at ${control.path} (node ${control.nodeId}, ${auth.name}, ${control.trustedPeers.length} trusted peer(s))`,
      )
      return dispose
    } catch (error) {
      ctx.logger?.warn?.(`session-guild: could not register control route ${control.path}: ${String(error)}`)
      return undefined
    }
  }

  return { handle, mount, statusOfQuest, acceptQuest, appendQuest, resumeQuest, cancelQuest }
}

/** Only a complete `{provider, model}` selection is forwarded. */
function normalizeSelection(selection) {
  const provider = typeof selection?.provider === 'string' ? selection.provider.trim() : ''
  const model = typeof selection?.model === 'string' ? selection.model.trim() : ''
  if (provider === '' || model === '') throw new Error('provider and model must both be set')
  return {
    provider,
    model,
    ...(typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== ''
      ? { reasoningEffort: selection.reasoningEffort }
      : {}),
  }
}

/**
 * Mount the control route for the lifetime of the plugin's injected scope.
 * @param {{ ctx: object, scope: object, runtime: object }} deps
 */
export function mountRemoteControl({ ctx, scope, runtime }) {
  if (runtime.settings.control?.enabled !== true) return
  if (runtime.auth === undefined || runtime.identity === undefined) {
    ctx.logger?.warn?.('session-guild: control is enabled but its auth provider/identity is unavailable; the receiver route is not mounted')
    return
  }
  const control = createRemoteControl({
    ctx,
    settings: runtime.settings,
    host: runtime.host,
    workspaces: runtime.workspaces,
    sessions: runtime.sessions,
    permissions: runtime.permissions,
    models: runtime.models,
    cache: runtime.cache,
    ledger: runtime.ledger,
    auth: runtime.auth,
    policy: runtime.policy,
    bus: runtime.bus,
    identity: runtime.identity,
  })
  const effect = typeof scope?.effect === 'function' ? scope.effect.bind(scope) : ctx.effect.bind(ctx)
  effect(() => control.mount(scope))
}
