/**
 * HTTP transport to one guild node.
 *
 * Two calls exist:
 * - `requestJson` for unary operations (discovery, publish, status, append,
 *   resume, cancel).
 * - `connectEvents` for the long-lived server-sent event stream the publisher
 *   opens after it configures a node. Reports arrive on that stream, so the
 *   node never needs to reach the publisher.
 *
 * Only Node builtins are used. HTTPS keeps normal certificate verification;
 * `node.caFile` supplies a private CA and `node.insecure` (explicitly warned in
 * config) disables verification for a lab setup.
 * @module dsh-session-guild/lib/shared/client
 */

import { readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { keys } from './keys.js'
import { RemoteNodeError } from './protocol.js'

/** Per-node CA cache: the file is read once per process. */
const caCache = new Map()

/** Human label used in every error message. */
function nodeLabel(node) {
  return `远端节点「${node?.name ?? node?.id ?? '?'}」`
}

/** Root URL of a node's receiver route (no trailing slash). */
function nodeBase(node) {
  return `${String(node.url).replace(/\/+$/u, '')}${node.path ?? ''}`
}

/** Absolute URL for one receiver route. */
function nodeUrl(node, route) {
  return `${nodeBase(node)}${route.startsWith('/') ? route : `/${route}`}`
}

/** TLS options for one node, reading a configured CA once. */
function tlsOptions(node) {
  const options = { rejectUnauthorized: node.insecure !== true }
  if (typeof node.caFile === 'string' && node.caFile !== '') {
    let ca = caCache.get(node.caFile)
    if (ca === undefined) {
      try {
        ca = readFileSync(node.caFile)
      } catch (error) {
        throw new RemoteNodeError(
          `${nodeLabel(node)} 无法读取 caFile ${node.caFile}: ${String(error?.message ?? error)}`,
          { code: 'not-configured', peer: node.id, url: node.url, cause: error },
        )
      }
      caCache.set(node.caFile, ca)
    }
    options.ca = ca
  }
  return options
}

/** Parse one JSON body, or undefined when it is not JSON. */
function parseJsonText(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * Whether a parsed body is the guild-server envelope
 * `{code, error, traceId, data}`.
 * @param {unknown} payload - parsed JSON body.
 * @returns {boolean} true for an envelope object.
 */
function isEnvelope(payload) {
  return payload !== null
    && typeof payload === 'object'
    && !Array.isArray(payload)
    && typeof payload.code === 'string'
}

/** Map an HTTP status to the plugin's retry taxonomy (unchanged semantics). */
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
 * Map a non-2xx response to a typed remote error. The body is read as the
 * unified envelope when it is one; the HTTP status keeps deciding the retry
 * class so a wrong/unknown wire code cannot downgrade a terminal failure.
 * @param {object} node - target node.
 * @param {number} status - HTTP status.
 * @param {string | object | undefined} body - raw text or parsed body.
 */
function httpError(node, status, body) {
  const text = typeof body === 'string' ? body : ''
  const payload = typeof body === 'string' ? parseJsonText(body) : body
  const wire = isEnvelope(payload)
  const wireCode = wire && payload.code !== '' ? String(payload.code) : undefined
  const traceId = wire && typeof payload.traceId === 'string' && payload.traceId !== ''
    ? payload.traceId
    : undefined
  const code = clientCodeOfStatus(status)
  const detail = typeof payload?.error === 'string' && payload.error.trim() !== ''
    ? payload.error
    : !wire && text.trim() !== ''
      ? text.trim().slice(0, 300)
      : ''
  const context = [
    wireCode === undefined ? undefined : `code ${wireCode}`,
    traceId === undefined ? undefined : `traceId ${traceId}`,
  ].filter(value => value !== undefined).join('，')
  return new RemoteNodeError(
    `${nodeLabel(node)} 返回 HTTP ${status}${context === '' ? '' : `（${context}）`}${detail === '' ? '' : `：${detail}`}`,
    { code, status, peer: node.id, url: node.url, ...(wireCode === undefined ? {} : { wireCode }), ...(traceId === undefined ? {} : { traceId }) },
  )
}

/** Map a socket error to a typed remote error. */
function networkError(node, error) {
  if (error instanceof RemoteNodeError) return error
  const cause = error?.code ?? error?.message ?? String(error)
  return new RemoteNodeError(
    `${nodeLabel(node)} 无法连接 ${nodeBase(node)}（${String(cause)}）。`
    + '检查远端 DSH 是否在运行、地址/端口是否正确、receiver.enabled 是否开启，以及防火墙/网段是否可达。',
    { code: 'unreachable', peer: node.id, url: node.url, cause: error },
  )
}

/** TypeError from `new URL` or a bad base. */
function addressError(node, error) {
  return new RemoteNodeError(
    `${nodeLabel(node)} 的地址不可用（${String(error?.message ?? error)}）；检查 remote[].url 与 remote[].path`,
    { code: 'not-configured', peer: node.id, url: node.url, cause: error },
  )
}

/**
 * Send one JSON request and parse the JSON response.
 * @param {object} node - normalized node config.
 * @param {{
 *   method?: string,
 *   route: string,
 *   body?: unknown,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   auth?: { nodeId?: string, privateKey?: object, fingerprint?: string },
 * }} options - request.
 * @returns {Promise<object>} parsed response body.
 */
async function requestJson(node, { method = 'GET', route, body, signal, timeoutMs, auth }) {
  let url
  try {
    url = new URL(nodeUrl(node, route))
  } catch (error) {
    throw addressError(node, error)
  }
  const isHttps = url.protocol === 'https:'
  const transport = isHttps ? https : http
  let options
  try {
    options = isHttps ? tlsOptions(node) : {}
  } catch (error) {
    throw error
  }
  const text = body === undefined ? undefined : JSON.stringify(body)
  const headers = {
    accept: 'application/json',
    ...authHeaders(node, auth, method, url.pathname + url.search, text),
    ...(text === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }),
  }
  const limit = timeoutMs ?? node.timeoutMs ?? 15000

  return await new Promise((resolve, reject) => {
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      if (error !== undefined) reject(error)
      else resolve(value)
    }
    const onAbort = () => {
      request.destroy()
      finish(new RemoteNodeError(`${nodeLabel(node)} 的请求已取消`, { code: 'request', peer: node.id, url: node.url }))
    }
    const timer = setTimeout(() => {
      request?.destroy()
      finish(new RemoteNodeError(
        `${nodeLabel(node)} 请求超时（${limit}ms）：${url.pathname}。`
        + '检查网络、远端负载，必要时调大 remote[].timeoutMs（guildServer 实现同字段）。',
        { code: 'timeout', peer: node.id, url: node.url },
      ))
    }, limit)
    let request
    try {
      request = transport.request(url, { method, headers, ...options }, response => {
      const status = response.statusCode ?? 0
      const chunks = []
      let size = 0
      response.on('data', chunk => {
        size += chunk.length
        if (size > 8 * 1024 * 1024) {
          response.destroy()
          finish(new RemoteNodeError(`${nodeLabel(node)} 的响应超过 8MB`, { code: 'request', peer: node.id, url: node.url }))
          return
        }
        chunks.push(chunk)
      })
      response.on('error', error => finish(networkError(node, error)))
      response.on('end', () => {
        const payloadText = Buffer.concat(chunks).toString('utf8')
        if (status < 200 || status >= 300) {
          finish(httpError(node, status, payloadText))
          return
        }
        let payload
        try {
          payload = payloadText === '' ? {} : JSON.parse(payloadText)
        } catch (error) {
          finish(new RemoteNodeError(
            `${nodeLabel(node)} 返回了无法解析的响应（${String(error?.message ?? error)}）`,
            { code: 'protocol', peer: node.id, url: node.url, cause: error },
          ))
          return
        }
        finish(undefined, payload)
      })
    })
    request.on('error', error => {
      if (settled) return
      // A destroy for timeout/abort already settled with the better message.
      finish(error instanceof RemoteNodeError ? error : networkError(node, error))
    })
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    if (text !== undefined) request.write(text)
    request.end()
    } catch (error) {
      clearTimeout(timer)
      reject(networkError(node, error))
    }
  })
}

/**
 * Headers that identify THIS node on an outbound call. The node looks up this
 * node's public key and verifies the single signed token; no secret and no
 * per-node credential is sent.
 * @param {object} node - target node (for error text).
 * @param {{ nodeId?: string, privateKey?: object, fingerprint?: string } | undefined} auth - this node's Ed25519 identity.
 * @returns {Record<string, string>} `X-Guild-Node` + `X-Guild-Auth`.
 */
function authHeaders(node, auth, method, path, body) {
  const nodeId = typeof auth?.nodeId === 'string' ? auth.nodeId.trim() : ''
  if (nodeId === '') {
    throw new RemoteNodeError(
      `${nodeLabel(node)} 出站身份未配置：设置本机 receiver.nodeId`,
      { code: 'not-configured', peer: node.id, url: node.url },
    )
  }
  if (auth?.privateKey === undefined || typeof auth?.fingerprint !== 'string' || auth.fingerprint === '') {
    throw new RemoteNodeError(
      `${nodeLabel(node)} 出站签名身份未加载：检查 receiver.privateKeyFile`,
      { code: 'not-configured', peer: node.id, url: node.url },
    )
  }
  return keys.signRequest({
    nodeId,
    privateKey: auth.privateKey,
    fingerprint: auth.fingerprint,
    method,
    path,
    body,
  })
}

/** Split one SSE block into event name and data. */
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
 * Open one server-sent event connection and drive it until it closes.
 *
 * The returned promise resolves when the stream ends normally (including an
 * abort); it rejects with a typed error when the connection cannot be
 * established. The caller decides how to reconnect.
 *
 * @param {object} node - normalized node config.
 * @param {{
 *   signal?: AbortSignal,
 *   onReady?: (payload: object) => void,
 *   onEvent?: (name: string, payload: object) => void,
 *   onComment?: () => void,
 *   auth?: { nodeId?: string, privateKey?: object, fingerprint?: string },
 * }} handlers - stream callbacks.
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
        request.destroy()
        finish(new RemoteNodeError(
          `${nodeLabel(node)} 的事件流 ${idleTimeoutMs}ms 没有数据，按心跳超时断开并重连`,
          { code: 'timeout', peer: node.id, url: node.url },
        ))
      }, idleTimeoutMs)
    }
    const request = transport.request(url, { method: 'GET', headers, ...options }, response => {
      connected = true
      clearTimeout(connectTimer)
      const status = response.statusCode ?? 0
      if (status !== 200) {
        const chunks = []
        response.on('data', chunk => chunks.push(chunk))
        response.on('end', () => {
          finish(httpError(node, status, Buffer.concat(chunks).toString('utf8')))
        })
        response.on('error', error => finish(networkError(node, error)))
        return
      }
      resetIdle()
      let buffer = ''
      response.setEncoding('utf8')
      const dispatch = () => {
        let index
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, index).replace(/\r/gu, '')
          buffer = buffer.slice(index + 2)
          if (block.trim() === '') continue
          if (block.split('\n').every(line => line.startsWith(':') || line.trim() === '')) {
            onComment?.()
            continue
          }
          const { event, data } = parseEventBlock(block)
          let payload = {}
          if (data.trim() !== '') {
            try {
              payload = JSON.parse(data)
            } catch {
              payload = { type: event, text: data }
            }
          }
          if (event === 'ready') onReady?.(payload)
          else onEvent?.(event, payload)
        }
      }
      response.on('data', chunk => {
        resetIdle()
        buffer += chunk
        dispatch()
      })
      response.on('end', () => finish())
      response.on('close', () => finish())
      response.on('error', error => finish(networkError(node, error)))
    })
    connectTimer = setTimeout(() => {
      request.destroy()
      finish(new RemoteNodeError(
        `${nodeLabel(node)} 事件流连接超时（${connectTimeoutMs}ms）：${nodeBase(node)}/events`,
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

/** Public helpers and constants for this module. */
export const client = Object.freeze({
  nodeLabel,
  requestJson,
  connectEvents,
})
