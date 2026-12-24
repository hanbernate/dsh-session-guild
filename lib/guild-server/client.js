/**
 * Guild-server implementation operations.
 *
 * A `guildServer[]` entry is called by this node only — the server never calls
 * back — so it speaks the guild-server contract instead of the direct one:
 * `POST /availableNodes` for discovery, `POST /workspaces` to publish this
 * node's own routable workspaces, `POST /commissions/publish` to publish, jsonbom
 * `POST /commissions` for batch queries/reconcile (single-item reads use the same batch path),
 * append/resume/report for the commission lifecycle, `POST /blobs` for outbound
 * attachment bytes, and `GET /commissions/{commissionId}/blobs/{digest}` to pull the
 * attachments a downlink event references. Text (summary, artifacts) travels
 * on SSE; bytes never do. Every response is the unified
 * `{code, error, traceId, data}` envelope; the request builders never carry a
 * protocol field, a client-generated commission id, or a commission session id.
 * The plugin never requests `/commissions/status`, `/health` or
 * `/commissions/{commissionId}/cancel` from a Guild Server (see docs/remote.md §5).
 *
 * Everything shared with a direct implementation (auth headers, TLS, timeouts, typed
 * errors) lives in `../shared/client.js`; this module owns the envelope and the
 * server routes, so no other implementation has to know the guild-api shapes.
 * @module dsh-session-guild/lib/guild-server/client
 */

import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createWriteStream, readFileSync } from 'node:fs'
import { rename, unlink } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { client } from '../shared/client.js'
import { keys } from '../shared/keys.js'
import { RemoteNodeError } from '../shared/protocol.js'
import { retry } from '../shared/retry.js'
import { common } from '../shared/common.js'

/**
 * Unified Guild Server response envelope.
 * @template T
 * @typedef {import('../../types/guild-server.js').GuildServerEnvelope<T>} Envelope
 */

/**
 * @typedef {import('../../types/domain.js').NormalizedTarget} GuildServerTarget
 * @typedef {import('../../types/domain.js').RemoteErrorCode} RemoteErrorCode
 * @typedef {import('../../types/domain.js').WorkspaceDiscoveryRow} WorkspaceDiscoveryRow
 * @typedef {import('../../types/domain.js').NodeDiscoveryRow} NodeDiscoveryRow
 * @typedef {import('../../types/guild-server.js').GuildServerAvailableNodesRequest} GuildServerAvailableNodesRequest
 * @typedef {import('../../types/guild-server.js').GuildServerAvailableNodesBom} GuildServerAvailableNodesBom
 * @typedef {import('../../types/guild-server.js').GuildServerAvailableNodesData} GuildServerAvailableNodesData
 * @typedef {import('../../types/guild-server.js').GuildServerRegisterWorkspacesRequest} GuildServerRegisterWorkspacesRequest
 * @typedef {import('../../types/guild-server.js').GuildServerRegisterWorkspacesData} GuildServerRegisterWorkspacesData
 * @typedef {import('../../types/guild-server.js').GuildServerWorkspaceRegistration} GuildServerWorkspaceRegistration
 * @typedef {import('../../types/guild-server.js').GuildServerPublishRequest} GuildServerPublishRequest
 * @typedef {import('../../types/guild-server.js').GuildServerPublishData} GuildServerPublishData
 * @typedef {import('../../types/guild-server.js').GuildServerCommissionsQueryRequest} GuildServerCommissionsQueryRequest
 * @typedef {import('../../types/guild-server.js').GuildServerCommissionsQueryBom} GuildServerCommissionsQueryBom
 * @typedef {import('../../types/guild-server.js').GuildServerCommissionsQueryData} GuildServerCommissionsQueryData
 * @typedef {import('../../types/guild-server.js').GuildServerAppendRequest} GuildServerAppendRequest
 * @typedef {import('../../types/guild-server.js').GuildServerResumeRequest} GuildServerResumeRequest
 * @typedef {import('../../types/guild-server.js').GuildServerResumeData} GuildServerResumeData
 * @typedef {import('../../types/guild-server.js').GuildServerReportRequest} GuildServerReportRequest
 * @typedef {import('../../types/guild-server.js').GuildServerEmptyData} GuildServerEmptyData
 * @typedef {import('../../types/guild-server.js').GuildServerBlobUploadData} GuildServerBlobUploadData
 * @typedef {import('../../types/guild-server.js').GuildServerReadyPayload} GuildServerReadyPayload
 * @typedef {import('../../types/guild-server.js').GuildServerEventPayload} GuildServerEventPayload
 * @typedef {{
 *   nodeId?: string,
 *   privateKey?: object,
 *   fingerprint?: string,
 * }} OutboundAuth
 * @typedef {{
 *   commissionId?: string,
 *   digest?: string,
 *   expectedBytes?: number,
 *   target?: string,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   auth?: OutboundAuth,
 *   maxBytes?: number,
 * }} BlobDownloadOptions
 * @typedef {{ digest: string, bytes: number, path: string }} BlobDownloadResult
 */

/** Per-node CA cache: the file is read once per process. */
/** @type {Map<string, Buffer>} */
const caCache = new Map()

/** Maximum bytes read from one non-streaming response body. */
const MAX_RESPONSE_BODY_BYTES = 1024 * 1024

/** Maximum bytes buffered for one SSE frame before the stream is dropped. */
const MAX_SSE_BUFFER_BYTES = 1024 * 1024

/**
 * jsonbom tree: only these response fields are populated by the Guild Server.
 * BOM keys are response field names, not `@BomMapping` source paths or database
 * columns. This tree deliberately stays within the current community server's
 * `AvailableNode`/`Workspace` contract; `workspaces[].description` and
 * `workspaces[].descriptionUpdatedAt` are plugin requirements the server does
 * not expose yet (see docs/remote.md §5.3).
 * @type {GuildServerAvailableNodesBom}
 */
const AVAILABLE_NODES_BOM = Object.freeze({
  nodes: Object.freeze({
    id: '',
    name: '',
    description: '',
    groups: Object.freeze([]),
    workspaces: Object.freeze({ id: '', title: '' }),
  }),
})

/**
 * jsonbom tree for `POST /commissions`: each `data.commissions[]` element is a `Commission`
 * itself, not a nested envelope. A batch can carry a failed item as the same
 * `Commission` shape with `status: "missing"` and its own `code`/`error`.
 *
 * BOM keys are response field names, so the receiving group is `group` (never
 * `groupId`, the persistence column). This tree only requests fields the current
 * community server can fill from `CommissionView`/`Commission`; plugin
 * requirements the server does not provide yet (`reportSeq`, `acceptance`,
 * `question`, `suggestedWorkspace`, `workspaceDescriptionUpdatedAt`, `archived`,
 * `running`, `active`, `extra`) are listed in docs/remote.md §5.3 and are not
 * silently requested here.
 *
 * List fields (`artifacts`, `files`, ...) are initialized as empty lists by the
 * server and controller, so a response may still carry `[]` for a list this BOM
 * did not select. `[]` is a wire default, not evidence of selection; only
 * unselected scalars stay null/absent.
 * @type {GuildServerCommissionsQueryBom}
 */
const COMMISSION_QUERY_BOM = Object.freeze({
  commissions: Object.freeze({
    commissionId: '',
    status: '',
    outcome: '',
    summary: '',
    round: '',
    title: '',
    group: '',
    access: '',
    artifacts: Object.freeze({
      file: '',
      description: '',
    }),
    files: Object.freeze({
      digest: '',
      name: '',
      bytes: '',
    }),
    checkedAt: '',
    code: '',
    error: '',
  }),
})

/**
 * @param {GuildServerTarget} node
 * @returns {string}
 */
function label(node) {
  return `远端节点「${node.name}」(${node.id})`
}

/**
 * @param {GuildServerTarget} node
 * @returns {string}
 */
function nodeBase(node) {
  return `${String(node.url).replace(/\/+$/u, '')}${node.path ?? ''}`
}

/**
 * @param {GuildServerTarget} node
 * @param {string} route
 * @returns {string}
 */
function nodeUrl(node, route) {
  return `${nodeBase(node)}${route.startsWith('/') ? route : `/${route}`}`
}

/**
 * @param {GuildServerTarget} node
 * @returns {{ rejectUnauthorized: boolean, ca?: Buffer }}
 */
function tlsOptions(node) {
  const options = { rejectUnauthorized: node.insecure !== true }
  if (typeof node.caFile === 'string' && node.caFile !== '') {
    let ca = caCache.get(node.caFile)
    if (ca === undefined) {
      try {
        ca = readFileSync(node.caFile)
      } catch (error) {
        throw new RemoteNodeError(
          `${label(node)} 无法读取 caFile ${node.caFile}: ${common.errorText(error)}`,
          { code: 'not-configured', peer: node.id, url: node.url, cause: error },
        )
      }
      caCache.set(node.caFile, ca)
    }
    options.ca = ca
  }
  return options
}

/**
 * @param {GuildServerTarget} node
 * @param {unknown} error
 * @returns {RemoteNodeError}
 */
function networkError(node, error) {
  if (error instanceof RemoteNodeError) return error
  const detail = /** @type {{ code?: unknown, message?: unknown } | undefined} */ (/** @type {unknown} */ (error))
  const cause = detail?.code ?? detail?.message ?? String(error)
  return new RemoteNodeError(
    `${label(node)} 无法连接 ${nodeBase(node)}（${String(cause)}）。`
    + '检查远端 DSH 是否在运行、地址/端口是否正确、receiver.enabled 是否开启，以及防火墙/网段是否可达。',
    { code: 'unreachable', peer: node.id, url: node.url, cause: error },
  )
}

/**
 * @param {GuildServerTarget} node
 * @param {unknown} error
 * @returns {RemoteNodeError}
 */
function addressError(node, error) {
  return new RemoteNodeError(
    `${label(node)} 的地址不可用（${common.errorText(error)}）；检查 remote[].url 与 guildServer[].path`,
    { code: 'not-configured', peer: node.id, url: node.url, cause: error },
  )
}

/**
 * Map a stable wire code to the plugin's retry taxonomy.
 * @param {string} wireCode
 * @returns {RemoteErrorCode}
 */
function clientCodeOf(wireCode) {
  switch (wireCode) {
    case 'unauthorized':
    case 'forbidden':
      return 'unauthorized'
    case 'not-found':
      return 'not-found'
    case 'conflict':
      return 'conflict'
    case 'unreachable':
      return 'unreachable'
    case 'timeout':
      return 'timeout'
    case 'server':
      return 'server'
    default:
      return 'request'
  }
}

/**
 * Map an HTTP status to the plugin's retry taxonomy.
 * @param {number} status
 * @returns {RemoteErrorCode}
 */
function clientCodeOfStatus(status) {
  return status === 401 || status === 403
    ? 'unauthorized'
    : status === 404
      ? 'not-found'
      : status === 409
        ? 'conflict'
        : status >= 500
          ? 'server'
          : 'request'
}

/**
 * Whether a parsed JSON body has the envelope's discriminant `code`.
 * @param {unknown} payload - parsed JSON body.
 * @returns {payload is Envelope<unknown>} true for an envelope object.
 */
function isEnvelope(payload) {
  return payload !== null
    && typeof payload === 'object'
    && !Array.isArray(payload)
    && typeof /** @type {{ code?: unknown }} */ (payload).code === 'string'
}

/**
 * Unwrap the guild-server envelope. A 2xx body must be
 * `{code, error, traceId, data}` with `code === ""`; an error code in a 2xx
 * body is still a failure.
 * @template T
 * @param {GuildServerTarget} node - target node.
 * @param {unknown} payload - parsed JSON body.
 * @returns {T} `payload.data`.
 */
function unwrapEnvelope(node, payload) {
  if (!isEnvelope(payload)) {
    throw new RemoteNodeError(
      `${label(node)} 的响应不是统一信封 {code, error, traceId, data}；检查 Guild Server 版本`,
      { code: 'protocol', peer: node.id, url: node.url },
    )
  }
  if (payload.code !== '') {
    const detail = typeof payload.error === 'string' && payload.error !== '' ? payload.error : ''
    const traceId = typeof payload.traceId === 'string' && payload.traceId !== '' ? payload.traceId : undefined
    throw new RemoteNodeError(
      `${label(node)} 返回错误码 ${payload.code}${detail === '' ? '' : `：${detail}`}${traceId === undefined ? '' : `（traceId ${traceId}）`}`,
      {
        code: clientCodeOf(payload.code),
        peer: node.id,
        url: node.url,
        wireCode: payload.code,
        ...(traceId === undefined ? {} : { traceId }),
      },
    )
  }
  return /** @type {T} */ (payload.data)
}

/**
 * Send one request and unwrap the guild-server envelope. A 2xx body must be
 * `{code, error, traceId, data}` with `code === ""`; an error code in a 2xx
 * body is still a failure.
 * @template T
 * @param {GuildServerTarget} node - target node.
 * @param {object} options - request options.
 * @returns {Promise<T>} unwrapped response data.
 */
async function serverRequest(node, options) {
  return /** @type {T} */ (unwrapEnvelope(node, await client.requestJson(node, options)))
}

/**
 * Read a small response body as text, capped at `limit` bytes.
 * @param {GuildServerTarget} node - target node.
 * @param {import('node:http').IncomingMessage} response - response stream.
 * @param {number} limit - maximum bytes buffered before the body is rejected.
 * @param {string} [what] - body description used in the error message.
 * @param {RemoteErrorCode} [limitCode] - retry taxonomy code for an oversized body.
 * @returns {Promise<string>} the response body as text.
 */
function readLimitedText(node, response, limit, what = ' blob 响应', limitCode = 'protocol') {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = []
    let size = 0
    let settled = false
    const fail = error => {
      if (settled) return
      settled = true
      reject(error)
    }
    const succeed = text => {
      if (settled) return
      settled = true
      resolve(text)
    }
    response.on('data', chunk => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        fail(new RemoteNodeError(
          `${label(node)} 的${what}超过 ${limit} 字节`,
          { code: limitCode, peer: node.id, url: node.url },
        ))
        response.destroy()
        return
      }
      chunks.push(chunk)
    })
    response.on('error', error => fail(networkError(node, error)))
    response.on('end', () => succeed(Buffer.concat(chunks).toString('utf8')))
    response.on('close', () => {
      if (!response.complete) fail(networkError(node, new Error('响应在完整读取前关闭')))
    })
  })
}

/**
 * Typed error for a non-2xx blob upload response (body is an envelope).
 * @param {GuildServerTarget} node
 * @param {number} status
 * @param {string} text
 * @returns {RemoteNodeError}
 */
function uploadHttpError(node, status, text) {
  let payload
  try {
    payload = text === '' ? undefined : JSON.parse(text)
  } catch {
    payload = undefined
  }
  const wireCode = payload !== null && typeof payload === 'object'
    && typeof payload.code === 'string' && payload.code !== ''
    ? payload.code
    : undefined
  const traceId = payload !== null && typeof payload === 'object'
    && typeof payload.traceId === 'string' && payload.traceId !== ''
    ? payload.traceId
    : undefined
  const detail = payload !== null && typeof payload === 'object' && typeof payload.error === 'string'
    ? payload.error
    : text.trim().slice(0, 300)
  const context = [
    wireCode === undefined ? undefined : `code ${wireCode}`,
    traceId === undefined ? undefined : `traceId ${traceId}`,
  ].filter(value => value !== undefined).join('，')
  return new RemoteNodeError(
    `${label(node)} 返回 HTTP ${status}${context === '' ? '' : `（${context}）`}${detail === '' ? '' : `：${detail}`}`,
    {
      code: clientCodeOfStatus(status),
      status,
      peer: node.id,
      url: node.url,
      ...(wireCode === undefined ? {} : { wireCode }),
      ...(traceId === undefined ? {} : { traceId }),
    },
  )
}

/**
 * Split one SSE block into event name and data.
 * @param {string} block
 * @returns {{ event: string, data: string }}
 */
function parseEventBlock(block) {
  let event = 'message'
  const data = []
  for (const line of block.split('\n')) {
    if (line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /u, '')
    if (field === 'event') event = value
    else if (field === 'data') data.push(value)
  }
  return { event, data: data.join('\n') }
}

/**
 * Open one Guild Server server-sent event connection and drive it until it
 * closes. The returned promise resolves when the stream ends normally
 * (including an abort) and rejects with a typed error otherwise.
 * @param {GuildServerTarget} node - normalized guild-server implementation.
 * @param {{
 *   signal?: AbortSignal,
 *   onReady?: (payload: GuildServerReadyPayload) => void,
 *   onEvent?: (name: string, payload: GuildServerEventPayload) => void,
 *   onComment?: () => void,
 *   auth?: OutboundAuth,
 * }} [handlers] - stream callbacks.
 * @returns {Promise<void>} settles when the stream ends.
 */
async function connectEvents(node, { signal, onReady, onEvent, onComment, auth } = {}) {
  let url
  try {
    url = new URL(nodeUrl(node, '/events'))
  } catch (error) {
    throw addressError(node, error)
  }
  const isHttps = url.protocol === 'https:'
  const transport = isHttps ? https : http
  const options = isHttps ? tlsOptions(node) : {}
  const headers = {
    accept: 'text/event-stream',
    ...authHeaders(node, auth, 'GET', url.pathname + url.search, ''),
    'cache-control': 'no-cache',
  }
  const connectTimeoutMs = node.connectTimeoutMs ?? 10000
  const idleTimeoutMs = node.idleTimeoutMs ?? 60000

  return await new Promise((resolve, reject) => {
    let settled = false
    let connected = false
    let idleTimer
    let connectTimer
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(connectTimer)
      clearTimeout(idleTimer)
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      if (error !== undefined) reject(error)
      else resolve()
    }
    const onAbort = () => {
      request.destroy()
      finish()
    }
    const resetIdle = () => {
      if (!connected) return
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        finish(new RemoteNodeError(
          `${label(node)} 的事件流 ${idleTimeoutMs}ms 没有收到完整事件，按心跳超时断开并重连`,
          { code: 'timeout', peer: node.id, url: node.url },
        ))
        request.destroy()
      }, idleTimeoutMs)
    }
    const request = transport.request(url, { method: 'GET', headers, ...options }, response => {
      connected = true
      clearTimeout(connectTimer)
      const status = response.statusCode ?? 0
      if (status < 200 || status >= 300) {
        readLimitedText(
          node,
          response,
          MAX_RESPONSE_BODY_BYTES,
          `错误响应体（HTTP ${status}）`,
          clientCodeOfStatus(status),
        ).then(
          text => finish(uploadHttpError(node, status, text)),
          error => {
            finish(error)
            request.destroy()
          },
        )
        return
      }
      resetIdle()
      let buffer = ''
      let bufferBytes = 0
      response.setEncoding('utf8')
      const dispatch = () => {
        let index
        let progressed = false
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const consumed = buffer.slice(0, index + 2)
          const block = buffer.slice(0, index).replace(/\r/gu, '')
          buffer = buffer.slice(index + 2)
          bufferBytes = Math.max(0, bufferBytes - Buffer.byteLength(consumed))
          if (block.trim() === '') continue
          progressed = true
          if (block.split('\n').every(line => line.startsWith(':') || line.trim() === '')) {
            onComment?.()
            continue
          }
          const { event, data } = parseEventBlock(block)
          /** @type {unknown} */
          let payload = {}
          if (data.trim() !== '') {
            try {
              payload = JSON.parse(data)
            } catch {
              payload = { type: event, text: data }
            }
          }
          if (event === 'ready') onReady?.(/** @type {GuildServerReadyPayload} */ (payload))
          else onEvent?.(event, /** @type {GuildServerEventPayload} */ (payload))
        }
        // An idle connection is one that has not produced a complete SSE
        // event (an event block or a comment/heartbeat). Bytes that never form
        // a block must not keep the stream alive forever.
        if (progressed) resetIdle()
      }
      response.on('data', chunk => {
        buffer += chunk
        bufferBytes += Buffer.byteLength(chunk)
        dispatch()
        if (settled) return
        if (bufferBytes > MAX_SSE_BUFFER_BYTES) {
          finish(new RemoteNodeError(
            `${label(node)} 的事件流单帧超过 ${MAX_SSE_BUFFER_BYTES} 字节仍未结束，断开连接并重连`,
            { code: 'request', peer: node.id, url: node.url },
          ))
          request.destroy()
        }
      })
      response.on('end', () => finish())
      response.on('close', () => finish())
      response.on('error', error => finish(networkError(node, error)))
    })
    connectTimer = setTimeout(() => {
      request.destroy()
      finish(new RemoteNodeError(
        `${label(node)} 事件流连接超时（${connectTimeoutMs}ms）：${nodeUrl(node, '/events')}`,
        { code: 'timeout', peer: node.id, url: node.url },
      ))
    }, connectTimeoutMs)
    request.on('error', error => {
      if (settled) return
      finish(networkError(node, error))
    })
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    request.end()
  })
}

/**
 * Headers that identify THIS node on an outbound blob upload.
 * @param {GuildServerTarget} node - target node (for error text).
 * @param {OutboundAuth | undefined} auth - this node's identity.
 * @param {string} method - HTTP method.
 * @param {string} path - request path with query.
 * @param {string} [body] - request body text.
 * @returns {Record<string, string>} signed auth headers.
 */
function authHeaders(node, auth, method, path, body) {
  const nodeId = typeof auth?.nodeId === 'string' ? auth.nodeId.trim() : ''
  if (nodeId === '') {
    throw new RemoteNodeError(
      `${label(node)} 出站身份未配置：设置本机 receiver.nodeId`,
      { code: 'not-configured', peer: node.id, url: node.url },
    )
  }
  if (auth?.privateKey === undefined) {
    throw new RemoteNodeError(
      `${label(node)} 出站签名身份未加载：检查 receiver.privateKeyFile`,
      { code: 'not-configured', peer: node.id, url: node.url },
    )
  }
  return keys.signRequest({
    nodeId,
    privateKey: auth.privateKey,
    method,
    path,
    body,
  })
}

/**
 * Upload one file stream to a Guild Server.
 *
 * The guild-server blob response is the same envelope as every other route
 * (`data: {digest, bytes}`), while the shared `uploadBlob` expects a raw
 * `{digest, bytes}` body. This wrapper keeps the envelope shape inside this
 * module, verifies the digest the server computed against the bytes actually
 * sent, and returns the same `{digest, bytes}` the target tools use.
 * @param {GuildServerTarget} node - normalized target config.
 * @param {{
 *   source?: AsyncIterable<Uint8Array>,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   auth?: OutboundAuth,
 * }} [options]
 * @returns {Promise<GuildServerBlobUploadData>}
 */
async function uploadBlobEnvelope(node, { source, signal, timeoutMs, auth } = {}) {
  let url
  try {
    url = new URL(nodeUrl(node, '/blobs'))
  } catch (error) {
    throw addressError(node, error)
  }
  const transport = url.protocol === 'https:' ? https : http
  const options = url.protocol === 'https:' ? tlsOptions(node) : {}
  const headers = {
    accept: 'application/json',
    'content-type': 'application/octet-stream',
    ...authHeaders(node, auth, 'POST', url.pathname + url.search, ''),
  }
  const limit = timeoutMs ?? node.timeoutMs ?? 15000

  const hasher = createHash('sha256')
  let uploaded = 0

  return await new Promise((resolve, reject) => {
    let settled = false
    let timer
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      if (error !== undefined) reject(error)
      else resolve(value)
    }
    const onAbort = () => {
      request?.destroy()
      finish(new RemoteNodeError(`${label(node)} 的文件上传已取消`, { code: 'request', peer: node.id, url: node.url }))
    }
    let request
    try {
      request = transport.request(url, { method: 'POST', headers, ...options }, async response => {
        const status = response.statusCode ?? 0
        let text
        try {
          text = await readLimitedText(node, response, MAX_RESPONSE_BODY_BYTES)
        } catch (error) {
          finish(error)
          return
        }
        if (status < 200 || status >= 300) {
          finish(uploadHttpError(node, status, text))
          return
        }
        let payload
        try {
          payload = text === '' ? {} : JSON.parse(text)
        } catch (error) {
          finish(new RemoteNodeError(
            `${label(node)} 的 blob 响应不是 JSON（${common.errorText(error)}）`,
            { code: 'protocol', peer: node.id, url: node.url, cause: error },
          ))
          return
        }
        /** @type {{ digest?: unknown, bytes?: unknown }} */
        let data
        try {
          data = /** @type {{ digest?: unknown, bytes?: unknown }} */ (unwrapEnvelope(node, payload))
        } catch (error) {
          finish(error)
          return
        }
        const digest = typeof data?.digest === 'string' ? data.digest : ''
        const bytes = Number(data?.bytes)
        if (!/^sha256:[a-f0-9]{64}$/u.test(digest) || !Number.isSafeInteger(bytes) || bytes < 0) {
          finish(new RemoteNodeError(
            `${label(node)} 的 blob 响应缺少有效 digest/bytes`,
            { code: 'protocol', peer: node.id, url: node.url },
          ))
          return
        }
        const expected = `sha256:${hasher.digest('hex')}`
        if (digest !== expected || bytes !== uploaded) {
          finish(new RemoteNodeError(
            `${label(node)} 收到的文件校验不一致（本地 ${expected}/${uploaded} B，节点 ${digest}/${bytes} B）`,
            { code: 'protocol', peer: node.id, url: node.url },
          ))
          return
        }
        finish(undefined, { digest, bytes })
      })
      request.on('error', error => {
        if (settled) return
        finish(error instanceof RemoteNodeError ? error : networkError(node, error))
      })
      timer = setTimeout(() => {
        request.destroy()
        finish(new RemoteNodeError(
          `${label(node)} 文件上传超时（${limit}ms）。检查网络与节点负载，必要时调大 receiver.fileTimeoutMs。`,
          { code: 'timeout', peer: node.id, url: node.url },
        ))
      }, limit)
      if (signal !== undefined) {
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      void writeSource()
    } catch (error) {
      clearTimeout(timer)
      reject(networkError(node, error))
      return
    }

    async function writeSource() {
      try {
        for await (const chunk of source) {
          if (settled) return
          signal?.throwIfAborted()
          const buffer = Buffer.from(chunk)
          hasher.update(buffer)
          uploaded += buffer.byteLength
          if (!request.write(buffer)) await once(request, 'drain')
        }
        request.end()
      } catch (error) {
        request.destroy()
        finish(error instanceof RemoteNodeError ? error : networkError(node, error))
      }
    }
  })
}

/**
 * Error for a non-2xx blob download. A 410 is the Guild Server's "the attachment
 * retention has passed" answer: permanent, so it is classified as `not-found`
 * while the wire code keeps saying `blob-expired` for the model-facing text.
 */
/**
 * @param {GuildServerTarget} node
 * @param {number} status
 * @param {string} text
 * @returns {RemoteNodeError}
 */
function blobDownloadError(node, status, text) {
  const error = uploadHttpError(node, status, text)
  if (status === 410) error.code = 'not-found'
  return error
}

/**
 * One download attempt: stream the Guild Server's response into a temporary
 * target file, verifying the descriptor digest and byte length before the file
 * becomes visible. Nothing is buffered whole, and the node keeps no durable
 * local blob copy of the server's cache.
 * @param {GuildServerTarget} node
 * @param {BlobDownloadOptions} [options]
 * @returns {Promise<BlobDownloadResult>}
 */
async function downloadBlobOnce(node, {
  commissionId,
  digest,
  expectedBytes,
  target,
  signal,
  timeoutMs,
  auth,
  maxBytes,
} = {}) {
  const commission = String(commissionId ?? '').trim()
  if (commission === '') {
    throw new RemoteNodeError(
      `${label(node)} 的附件下载缺少 commissionId`,
      { code: 'request', peer: node.id, url: node.url },
    )
  }
  if (!/^sha256:[a-f0-9]{64}$/u.test(String(digest))) {
    throw new RemoteNodeError(
      `${label(node)} 的附件 digest 无效：${String(digest)}`,
      { code: 'request', peer: node.id, url: node.url },
    )
  }
  if (typeof target !== 'string' || target === '') {
    throw new RemoteNodeError(
      `${label(node)} 的附件下载缺少临时目标路径`,
      { code: 'not-configured', peer: node.id, url: node.url },
    )
  }
  let url
  try {
    // The digest is `sha256:<hex>`; both characters are legal in a path
    // segment, and the Guild Server matches the literal value, so it is not encoded.
    url = new URL(nodeUrl(node, `/commissions/${encodeURIComponent(commission)}/blobs/${digest}`))
  } catch (error) {
    throw addressError(node, error)
  }
  const transport = url.protocol === 'https:' ? https : http
  const options = url.protocol === 'https:' ? tlsOptions(node) : {}
  const headers = {
    accept: 'application/octet-stream',
    ...authHeaders(node, auth, 'GET', url.pathname + url.search, ''),
  }
  const limit = timeoutMs ?? node.timeoutMs ?? 15000
  const temp = `${target}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`

  return await new Promise((resolve, reject) => {
    let settled = false
    let timer
    let request
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      if (error !== undefined) {
        void unlink(temp).catch(() => {})
        reject(error)
      } else resolve(value)
    }
    const onAbort = () => {
      request?.destroy()
      finish(new RemoteNodeError(
        `${label(node)} 的附件下载已取消`,
        { code: 'request', peer: node.id, url: node.url },
      ))
    }
    try {
      request = transport.request(url, { method: 'GET', headers, ...options }, response => {
        const status = response.statusCode ?? 0
        if (status < 200 || status >= 300) {
          void readLimitedText(node, response, MAX_RESPONSE_BODY_BYTES).then(
            text => finish(blobDownloadError(node, status, text)),
            error => finish(error),
          )
          return
        }
        const declaredLength = Number(response.headers['content-length'])
        const headerDigest = typeof response.headers['x-guild-digest'] === 'string'
          ? response.headers['x-guild-digest']
          : ''
        if (headerDigest !== '' && headerDigest !== digest) {
          response.destroy()
          finish(new RemoteNodeError(
            `${label(node)} 的附件头 digest 不一致（请求 ${digest}，响应 ${headerDigest}）`,
            { code: 'protocol', peer: node.id, url: node.url },
          ))
          return
        }
        if (Number.isSafeInteger(expectedBytes) && Number.isFinite(declaredLength) && declaredLength !== expectedBytes) {
          response.destroy()
          finish(new RemoteNodeError(
            `${label(node)} 的附件长度与描述不一致（描述 ${expectedBytes} B，响应头 ${declaredLength} B）`,
            { code: 'protocol', peer: node.id, url: node.url },
          ))
          return
        }
        if (Number.isSafeInteger(maxBytes) && Number.isFinite(declaredLength) && declaredLength > maxBytes) {
          response.destroy()
          finish(new RemoteNodeError(
            `${label(node)} 的附件超过本机单文件上限 ${maxBytes} B`,
            { code: 'request', peer: node.id, url: node.url },
          ))
          return
        }
        const hash = createHash('sha256')
        let bytes = 0
        const verifier = new Transform({
          transform(chunk, _encoding, callback) {
            bytes += chunk.length
            if (Number.isSafeInteger(maxBytes) && bytes > maxBytes) {
              callback(new RemoteNodeError(
                `${label(node)} 的附件超过本机单文件上限 ${maxBytes} B`,
                { code: 'request', peer: node.id, url: node.url },
              ))
              return
            }
            if (Number.isSafeInteger(expectedBytes) && bytes > expectedBytes) {
              callback(new RemoteNodeError(
                `${label(node)} 的附件长度超过描述（描述 ${expectedBytes} B）`,
                { code: 'protocol', peer: node.id, url: node.url },
              ))
              return
            }
            hash.update(chunk)
            callback(null, chunk)
          },
          flush(callback) {
            if (Number.isSafeInteger(expectedBytes) && bytes !== expectedBytes) {
              callback(new RemoteNodeError(
                `${label(node)} 的附件长度与描述不一致（描述 ${expectedBytes} B，收到 ${bytes} B）`,
                { code: 'protocol', peer: node.id, url: node.url },
              ))
              return
            }
            const actual = `sha256:${hash.digest('hex')}`
            if (actual !== digest) {
              callback(new RemoteNodeError(
                `${label(node)} 的附件校验不一致（期望 ${digest}，收到 ${actual}）`,
                { code: 'protocol', peer: node.id, url: node.url },
              ))
              return
            }
            callback()
          },
        })
        void pipeline(response, verifier, createWriteStream(temp, { mode: 0o600 })).then(async () => {
          try {
            await rename(temp, target)
          } catch (error) {
            finish(new RemoteNodeError(
              `${label(node)} 的附件无法写入临时目标 ${target}：${common.errorText(error)}`,
              { code: 'request', peer: node.id, url: node.url, cause: error },
            ))
            return
          }
          finish(undefined, { digest, bytes, path: target })
        }, error => {
          finish(error instanceof RemoteNodeError
            ? error
            : new RemoteNodeError(
                `${label(node)} 的附件无法写入临时文件：${common.errorText(error)}`,
                { code: 'request', peer: node.id, url: node.url, cause: error },
              ))
        })
      })
      request.on('error', error => {
        if (settled) return
        finish(error instanceof RemoteNodeError ? error : networkError(node, error))
      })
      timer = setTimeout(() => {
        request.destroy()
        finish(new RemoteNodeError(
          `${label(node)} 附件下载超时（${limit}ms）。检查网络与节点负载，必要时调大 receiver.fileTimeoutMs。`,
          { code: 'timeout', peer: node.id, url: node.url },
        ))
      }, limit)
      if (signal !== undefined) {
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      request.end()
    } catch (error) {
      clearTimeout(timer)
      reject(networkError(node, error))
    }
  })
}

/**
 * Download one commission attachment to a temporary target file.
 *
 * Retries only 5xx/timeout/network failures, three attempts with exponential
 * backoff. A 401/403/404/410 is returned immediately: the answer will not
 * change by asking again.
 * @param {GuildServerTarget} node - normalized guild-server implementation.
 * @param {BlobDownloadOptions} [options]
 * @returns {Promise<BlobDownloadResult>}
 */
async function downloadBlobEnvelope(node, options = {}) {
  return await retry.withRetry(
    () => downloadBlobOnce(node, options),
    { attempts: 3, baseDelayMs: 200, maxDelayMs: 2000, signal: options.signal },
  )
}

/** The guild-server operations. */
export const guildServerClient = Object.freeze({
  kind: 'server',

  /**
   * `POST /availableNodes` — nodes and their nested workspaces (jsonbom).
   * @param {GuildServerTarget} node - guild-server implementation.
   * @param {OutboundAuth} auth - this node's outbound identity.
   * @param {{ group?: string }} [options] - optional node-group filter.
   * @returns {Promise<{ workspaces: WorkspaceDiscoveryRow[], nodes: NodeDiscoveryRow[] }>}
   */
  async listWorkspaces(node, auth, { group } = {}) {
    const filter = typeof group === 'string' ? group.trim() : ''
    /** @type {GuildServerAvailableNodesRequest} */
    const request = {
      ...(filter === '' ? {} : { group: filter }),
      bom: AVAILABLE_NODES_BOM,
    }
    const body = /** @type {GuildServerAvailableNodesData} */ (await serverRequest(node, {
      method: 'POST',
      route: '/availableNodes',
      body: request,
      auth,
    }))
    if (!Array.isArray(body?.nodes)) {
      throw new RemoteNodeError(
        `${label(node)} 的 /availableNodes 响应缺少 nodes 数组；检查 Guild Server 版本`,
        { code: 'protocol', peer: node.id, url: node.url },
      )
    }
    /** @type {WorkspaceDiscoveryRow[]} */
    const workspaces = []
    /** @type {NodeDiscoveryRow[]} */
    const nodes = []
    for (const node of body.nodes) {
      if (node === null || typeof node !== 'object') continue
      const nodeId = typeof node.id === 'string' ? node.id : ''
      const nodeName = typeof node.name === 'string' ? node.name : ''
      const description = typeof node.description === 'string' ? node.description : ''
      /** @type {string[]} */
      const groups = Array.isArray(node.groups)
        ? /** @type {string[]} */ (node.groups.filter(value => typeof value === 'string' && value !== ''))
        : []
      const nested = Array.isArray(node.workspaces) ? node.workspaces : []
      nodes.push({
        id: nodeId,
        name: nodeName,
        ...(description === '' ? {} : { description }),
        groups,
      })
      for (const workspace of nested) {
        if (workspace === null || typeof workspace !== 'object') continue
        const routingId = String(workspace.id ?? '')
        const prefix = nodeId === '' ? '' : `${nodeId}/`
        const id = prefix !== '' && routingId.startsWith(prefix)
          ? routingId.slice(prefix.length)
          : routingId
        workspaces.push({
          id,
          title: String(workspace.title ?? ''),
          description: typeof workspace.description === 'string' ? workspace.description : '',
          ...(typeof workspace.descriptionUpdatedAt === 'string' && workspace.descriptionUpdatedAt !== ''
            ? { descriptionUpdatedAt: workspace.descriptionUpdatedAt }
            : {}),
          routingId,
        })
      }
    }
    return { workspaces, nodes }
  },

  /**
   * `POST /commissions/publish` — publish one commission (server resolves the group).
   * @param {GuildServerTarget} node - guild-server implementation.
   * @param {GuildServerPublishRequest} payload - publish request body.
   * @param {OutboundAuth} auth - this node's outbound identity.
   * @returns {Promise<GuildServerPublishData>} created commission facts.
   */
  async publish(node, payload, auth) {
    return /** @type {GuildServerPublishData} */ (await serverRequest(node, { method: 'POST', route: '/commissions/publish', body: payload, auth }))
  },

  /**
   * `POST /workspaces` — replace the full set of workspaces this node exposes.
   * The Guild Server replaces the caller's previous snapshot, so an empty array means
   * "this node currently exposes nothing". The response data is `{count}`.
   * @param {GuildServerTarget} node - guild-server implementation.
   * @param {GuildServerWorkspaceRegistration[]} workspaces - full set, no paths.
   * @param {OutboundAuth} auth - this node's outbound identity.
   * @returns {Promise<GuildServerRegisterWorkspacesData>}
   */
  async registerWorkspaces(node, workspaces, auth) {
    const list = (Array.isArray(workspaces) ? workspaces : []).slice(0, 500).map(workspace => ({
      id: String(workspace.id),
      title: String(workspace.title ?? ''),
      description: String(workspace.description ?? ''),
      ...(typeof workspace.descriptionUpdatedAt === 'string' && workspace.descriptionUpdatedAt !== ''
        ? { descriptionUpdatedAt: workspace.descriptionUpdatedAt }
        : {}),
    }))
    /** @type {GuildServerRegisterWorkspacesRequest} */
    const request = { workspaces: list }
    const body = /** @type {GuildServerRegisterWorkspacesData} */ (await serverRequest(node, {
      method: 'POST',
      route: '/workspaces',
      body: request,
      auth,
    }))
    const count = Number(body?.count)
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new RemoteNodeError(
        `${label(node)} 的 /workspaces 响应缺少有效 count；检查 Guild Server 版本`,
        { code: 'protocol', peer: node.id, url: node.url },
      )
    }
    return { count }
  },

  /**
   * `POST /blobs` — upload one file stream. The response envelope carries
   * `{digest, bytes}`, unlike the direct implementation's raw blob response.
   * @param {GuildServerTarget} node - guild-server implementation.
   * @param {{
   *   source: AsyncIterable<Uint8Array>,
   *   signal?: AbortSignal,
   *   timeoutMs?: number,
   *   auth?: OutboundAuth,
   * }} options - stream and request options.
   * @returns {Promise<GuildServerBlobUploadData>} verified digest and byte count.
   */
  async uploadBlob(node, options) {
    return await uploadBlobEnvelope(node, options)
  },

  /**
   * `GET /commissions/{commissionId}/blobs/{digest}` — pull one attachment the Guild Server is
   * relaying. Bytes are streamed to the caller's temporary target file, never
   * buffered whole and never copied into a node-local blob store.
   * @param {GuildServerTarget} node - guild-server implementation.
   * @param {BlobDownloadOptions} options - download options.
   * @returns {Promise<BlobDownloadResult>} written file facts.
   */
  async downloadBlob(node, options) {
    return await downloadBlobEnvelope(node, options)
  },

  /**
   * `GET /events` — open the Guild Server event stream. Reconnect and event
   * dispatch are owned by the guild-server `link` module.
   * @param {GuildServerTarget} node - guild-server implementation.
   * @param {Parameters<typeof connectEvents>[1]} options - stream callbacks.
   * @returns {Promise<void>} settles when the stream ends.
   */
  async connectEvents(node, options) {
    return await connectEvents(node, options)
  },

  /**
   * `POST /commissions` with `commissionIds` — batch reconcile (jsonbom, max 200).
   * An empty list sends no request and resolves to an empty result. Item-level
   * failures are returned in `commissions` (same `Commission` shape) for the caller to
   * skip; they never fail the batch.
   * @param {GuildServerTarget} node - guild-server implementation.
   * @param {Array<{ commissionId?: string }>} items - commission ids to read.
   * @param {OutboundAuth} auth - this node's outbound identity.
   * @returns {Promise<GuildServerCommissionsQueryData>} status rows.
   */
  async reconcile(node, items, auth) {
    const commissionIds = items
      .map(item => String(item.commissionId ?? '').trim())
      .filter(id => id !== '')
      .slice(0, 200)
    if (commissionIds.length === 0) return { commissions: [] }
    /** @type {GuildServerCommissionsQueryRequest} */
    const request = { commissionIds, bom: COMMISSION_QUERY_BOM }
    const body = /** @type {GuildServerCommissionsQueryData} */ (await serverRequest(node, {
      method: 'POST',
      route: '/commissions',
      body: request,
      timeoutMs: node.timeoutMs,
      auth,
    }))
    return { commissions: Array.isArray(body?.commissions) ? body.commissions : [] }
  },

  /**
   * `POST /commissions/{commissionId}/append` — deliver a follow-up or open a round.
   * The request carries no session id and the response data is `{}`; the
   * receiver resolves the commission session from the commission id and reports the
   * round via `commission.reported` / `POST /commissions/{commissionId}/report`.
   * @param {GuildServerTarget} node - guild-server implementation.
   * @param {string} commissionId - commission to append to.
   * @param {GuildServerAppendRequest} body - append request body.
   * @param {OutboundAuth} auth - this node's outbound identity.
   * @returns {Promise<GuildServerEmptyData>} empty acknowledgement data.
   */
  async append(node, commissionId, body, auth) {
    return /** @type {GuildServerEmptyData} */ (await serverRequest(node, {
      method: 'POST',
      route: `/commissions/${encodeURIComponent(String(commissionId))}/append`,
      body,
      auth,
    }))
  },

  /**
   * `POST /commissions/{commissionId}/resume` — wake or restore the agent.
   * @param {GuildServerTarget} node - guild-server implementation.
   * @param {string} commissionId - commission to resume.
   * @param {GuildServerResumeRequest} body - resume request body.
   * @param {OutboundAuth} auth - this node's outbound identity.
   * @returns {Promise<GuildServerResumeData>} restore/delivery facts.
   */
  async resume(node, commissionId, body, auth) {
    return /** @type {GuildServerResumeData} */ (await serverRequest(node, {
      method: 'POST',
      route: `/commissions/${encodeURIComponent(String(commissionId))}/resume`,
      body,
      auth,
    }))
  },

  /**
   * `POST /commissions/{commissionId}/report` — the receiving node reports one round.
   * The body carries `{round, reportSeq, status, summary, artifacts?, files?,
   * suggestedWorkspace?, workspaceDescriptionUpdatedAt?}` and no session id; the
   * response data is `{}`. `status` is `ask | accepted | declined | completed`.
   * `ask`/`accepted` are in-round events that must not settle the round; only
   * `completed`/`declined` are terminal. The Guild Server records the report and
   * emits `commission.reported` to the initiating node.
   * @param {GuildServerTarget} node - guild-server implementation.
   * @param {string} commissionId - reported commission.
   * @param {GuildServerReportRequest} body - report request body (`{round, reportSeq, status, summary, artifacts?, files?, suggestedWorkspace?, workspaceDescriptionUpdatedAt?}`;
   *   `status` is `ask | accepted | declined | completed`; `ask`/`accepted` must not settle the round).
   * @param {OutboundAuth} auth - this node's outbound identity.
   * @returns {Promise<GuildServerEmptyData>} empty acknowledgement data.
   */
  async report(node, commissionId, body, auth) {
    return /** @type {GuildServerEmptyData} */ (await serverRequest(node, {
      method: 'POST',
      route: `/commissions/${encodeURIComponent(String(commissionId))}/report`,
      body,
      auth,
    }))
  },
})
