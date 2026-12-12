/**
 * HTTP transport to one guild peer.
 *
 * Two calls exist:
 * - `requestJson` for unary operations (discovery, publish, status, append,
 *   resume, cancel).
 * - `connectEvents` for the long-lived server-sent event stream the initiator
 *   opens after it configures a peer. Reports arrive on that stream, so the
 *   peer never needs to reach the initiator.
 *
 * Only Node builtins are used. HTTPS keeps normal certificate verification;
 * `peer.caFile` supplies a private CA and `peer.insecure` (explicitly warned in
 * config) disables verification for a lab setup.
 * @module dsh-session-guild/lib/remote/client
 */

import { readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { signRequest } from './keys.js'
import { PROTOCOL_VERSION, RemoteNodeError, isTerminalRemoteError } from './protocol.js'

/** Per-peer CA cache: the file is read once per process. */
const caCache = new Map()

/** Human label used in every error message. */
export function peerLabel(peer) {
  return `远端节点「${peer?.name ?? peer?.id ?? '?'}」`
}

/** Root URL of a peer's control route (no trailing slash). */
export function peerBase(peer) {
  return `${String(peer.url).replace(/\/+$/u, '')}${peer.path ?? ''}`
}

/** Absolute URL for one control route. */
export function peerUrl(peer, route) {
  return `${peerBase(peer)}${route.startsWith('/') ? route : `/${route}`}`
}

/** TLS options for one peer, reading a configured CA once. */
function tlsOptions(peer) {
  const options = { rejectUnauthorized: peer.insecure !== true }
  if (typeof peer.caFile === 'string' && peer.caFile !== '') {
    let ca = caCache.get(peer.caFile)
    if (ca === undefined) {
      try {
        ca = readFileSync(peer.caFile)
      } catch (error) {
        throw new RemoteNodeError(
          `${peerLabel(peer)} 无法读取 caFile ${peer.caFile}: ${String(error?.message ?? error)}`,
          { code: 'not-configured', peer: peer.id, url: peer.url, cause: error },
        )
      }
      caCache.set(peer.caFile, ca)
    }
    options.ca = ca
  }
  return options
}

/** Map a non-2xx response to a typed remote error. */
function httpError(peer, status, text) {
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    payload = undefined
  }
  const code = status === 401 || status === 403
    ? 'unauthorized'
    : status === 404
      ? 'not-found'
      : status === 409
        ? 'conflict'
        : status >= 500
          ? 'server'
          : 'request'
  const detail = typeof payload?.error === 'string' && payload.error !== ''
    ? payload.error
    : typeof text === 'string' && text.trim() !== ''
      ? text.trim().slice(0, 300)
      : ''
  return new RemoteNodeError(
    `${peerLabel(peer)} 返回 HTTP ${status}${detail === '' ? '' : `：${detail}`}`,
    { code, status, peer: peer.id, url: peer.url },
  )
}

/** Map a socket error to a typed remote error. */
function networkError(peer, error) {
  if (error instanceof RemoteNodeError) return error
  const cause = error?.code ?? error?.message ?? String(error)
  return new RemoteNodeError(
    `${peerLabel(peer)} 无法连接 ${peerBase(peer)}（${String(cause)}）。`
    + '检查远端 DSH 是否在运行、地址/端口是否正确、control.enabled 是否开启，以及防火墙/网段是否可达。',
    { code: 'unreachable', peer: peer.id, url: peer.url, cause: error },
  )
}

/** TypeError from `new URL` or a bad base. */
function addressError(peer, error) {
  return new RemoteNodeError(
    `${peerLabel(peer)} 的地址不可用（${String(error?.message ?? error)}）；检查 peers[].url 与 peers[].path`,
    { code: 'not-configured', peer: peer.id, url: peer.url, cause: error },
  )
}

/**
 * Send one JSON request and parse the JSON response.
 * @param {object} peer - normalized peer config.
 * @param {{
 *   method?: string,
 *   route: string,
 *   body?: unknown,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   auth?: { mode?: 'static' | 'ed25519', nodeId?: string, token?: string, privateKey?: object, fingerprint?: string },
 * }} options - request.
 * @returns {Promise<object>} parsed response body.
 */
export async function requestJson(peer, { method = 'GET', route, body, signal, timeoutMs, auth }) {
  let url
  try {
    url = new URL(peerUrl(peer, route))
  } catch (error) {
    throw addressError(peer, error)
  }
  const isHttps = url.protocol === 'https:'
  const transport = isHttps ? https : http
  let options
  try {
    options = isHttps ? tlsOptions(peer) : {}
  } catch (error) {
    throw error
  }
  const text = body === undefined ? undefined : JSON.stringify(body)
  const headers = {
    accept: 'application/json',
    ...authHeaders(peer, auth, method, url.pathname + url.search, text),
    ...(text === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }),
  }
  const limit = timeoutMs ?? peer.timeoutMs ?? 15000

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
      finish(new RemoteNodeError(`${peerLabel(peer)} 的请求已取消`, { code: 'request', peer: peer.id, url: peer.url }))
    }
    const timer = setTimeout(() => {
      request?.destroy()
      finish(new RemoteNodeError(
        `${peerLabel(peer)} 请求超时（${limit}ms）：${url.pathname}。`
        + '检查网络、远端负载，必要时调大 peers[].timeoutMs。',
        { code: 'timeout', peer: peer.id, url: peer.url },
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
          finish(new RemoteNodeError(`${peerLabel(peer)} 的响应超过 8MB`, { code: 'request', peer: peer.id, url: peer.url }))
          return
        }
        chunks.push(chunk)
      })
      response.on('error', error => finish(networkError(peer, error)))
      response.on('end', () => {
        const payloadText = Buffer.concat(chunks).toString('utf8')
        if (status < 200 || status >= 300) {
          finish(httpError(peer, status, payloadText))
          return
        }
        let payload
        try {
          payload = payloadText === '' ? {} : JSON.parse(payloadText)
        } catch (error) {
          finish(new RemoteNodeError(
            `${peerLabel(peer)} 返回了无法解析的响应（${String(error?.message ?? error)}）`,
            { code: 'protocol', peer: peer.id, url: peer.url, cause: error },
          ))
          return
        }
        if (payload !== null && typeof payload === 'object' && 'protocol' in payload && payload.protocol !== PROTOCOL_VERSION) {
          finish(new RemoteNodeError(
            `${peerLabel(peer)} 的 guild 协议版本是 ${String(payload.protocol)}，本机是 ${PROTOCOL_VERSION}；两端升级到同一版本`,
            { code: 'protocol', peer: peer.id, url: peer.url },
          ))
          return
        }
        finish(undefined, payload)
      })
    })
    request.on('error', error => {
      if (settled) return
      // A destroy for timeout/abort already settled with the better message.
      finish(error instanceof RemoteNodeError ? error : networkError(peer, error))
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
      reject(networkError(peer, error))
    }
  })
}

/**
 * Headers that identify THIS node on an outbound call. The peer verifies the
 * node id and token against its trusted peers; a peer's token is never sent
 * back to that peer.
 * @param {object} peer - target peer (for error text).
 * @param {{ nodeId?: string, token?: string } | undefined} auth - this node's identity.
 * @returns {Record<string, string>} auth headers.
 */
function authHeaders(peer, auth, method, path, body) {
  const nodeId = typeof auth?.nodeId === 'string' ? auth.nodeId.trim() : ''
  if (nodeId === '') {
    throw new RemoteNodeError(
      `${peerLabel(peer)} 出站身份未配置：设置本机 control.nodeId`,
      { code: 'not-configured', peer: peer.id, url: peer.url },
    )
  }
  if (auth.mode === 'ed25519') {
    if (auth.privateKey === undefined || auth.fingerprint === undefined) {
      throw new RemoteNodeError(
        `${peerLabel(peer)} 出站 Ed25519 身份未加载：检查 control.privateKeyFile`,
        { code: 'not-configured', peer: peer.id, url: peer.url },
      )
    }
    return signRequest({
      nodeId,
      privateKey: auth.privateKey,
      fingerprint: auth.fingerprint,
      method,
      path,
      body,
    })
  }
  const token = typeof auth?.token === 'string' ? auth.token.trim() : ''
  if (token === '') {
    throw new RemoteNodeError(
      `${peerLabel(peer)} 出站身份未配置：设置本机 control.token（本机身份 token），对端把这两项登记到它的 peers[].id/token`,
      { code: 'not-configured', peer: peer.id, url: peer.url },
    )
  }
  return {
    authorization: `Bearer ${token}`,
    'x-guild-node': nodeId,
  }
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
 * @param {object} peer - normalized peer config.
 * @param {{
 *   signal?: AbortSignal,
 *   onReady?: (payload: object) => void,
 *   onEvent?: (name: string, payload: object) => void,
 *   onComment?: () => void,
 *   auth?: { mode?: 'static' | 'ed25519', nodeId?: string, token?: string, privateKey?: object, fingerprint?: string },
 * }} handlers - stream callbacks.
 * @returns {Promise<void>} settles when the stream ends.
 */
export async function connectEvents(peer, { signal, onReady, onEvent, onComment, auth } = {}) {
  let url
  try {
    url = new URL(peerUrl(peer, '/events'))
  } catch (error) {
    throw addressError(peer, error)
  }
  const isHttps = url.protocol === 'https:'
  const transport = isHttps ? https : http
  const options = isHttps ? tlsOptions(peer) : {}
  const headers = {
    accept: 'text/event-stream',
    ...authHeaders(peer, auth, 'GET', url.pathname + url.search, ''),
    'cache-control': 'no-cache',
  }
  const connectTimeoutMs = peer.connectTimeoutMs ?? 10000
  const idleTimeoutMs = peer.idleTimeoutMs ?? 60000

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
          `${peerLabel(peer)} 的事件流 ${idleTimeoutMs}ms 没有数据，按心跳超时断开并重连`,
          { code: 'timeout', peer: peer.id, url: peer.url },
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
          finish(httpError(peer, status, Buffer.concat(chunks).toString('utf8')))
        })
        response.on('error', error => finish(networkError(peer, error)))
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
      response.on('error', error => finish(networkError(peer, error)))
    })
    connectTimer = setTimeout(() => {
      request.destroy()
      finish(new RemoteNodeError(
        `${peerLabel(peer)} 事件流连接超时（${connectTimeoutMs}ms）：${peerBase(peer)}/events`,
        { code: 'timeout', peer: peer.id, url: peer.url },
      ))
    }, connectTimeoutMs)
    request.on('error', error => {
      if (settled) return
      finish(networkError(peer, error))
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

export { isTerminalRemoteError }
