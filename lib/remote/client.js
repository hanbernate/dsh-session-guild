/**
 * HTTP transport to one guild peer.
 *
 * Two calls exist:
 * - `requestJson` for unary operations (discovery, publish, status, append,
 *   resume, cancel).
 * - `connectEvents` for the long-lived server-sent event stream the publisher
 *   opens after it configures a peer. Reports arrive on that stream, so the
 *   peer never needs to reach the publisher.
 *
 * Only Node builtins are used. HTTPS keeps normal certificate verification;
 * `peer.caFile` supplies a private CA and `peer.insecure` (explicitly warned in
 * config) disables verification for a lab setup.
 * @module dsh-session-guild/lib/remote/client
 */

import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, createWriteStream, readFileSync } from 'node:fs'
import { rename, unlink } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { signRequest } from './keys.js'
import { RemoteNodeError, isTerminalRemoteError } from './protocol.js'

/** Per-peer CA cache: the file is read once per process. */
const caCache = new Map()

/** Human label used in every error message. */
export function peerLabel(peer) {
  return `远端节点「${peer?.name ?? peer?.id ?? '?'}」`
}

/** Root URL of a peer's receiver route (no trailing slash). */
export function peerBase(peer) {
  return `${String(peer.url).replace(/\/+$/u, '')}${peer.path ?? ''}`
}

/** Absolute URL for one receiver route. */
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

/** Map a stable wire error code to the plugin's retry taxonomy. */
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
      // The contract requires unknown codes to be treated as `request`.
      return 'request'
  }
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
 * @param {object} peer - target peer.
 * @param {number} status - HTTP status.
 * @param {string | object | undefined} body - raw text or parsed body.
 */
function httpError(peer, status, body) {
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
    `${peerLabel(peer)} 返回 HTTP ${status}${context === '' ? '' : `（${context}）`}${detail === '' ? '' : `：${detail}`}`,
    { code, status, peer: peer.id, url: peer.url, ...(wireCode === undefined ? {} : { wireCode }), ...(traceId === undefined ? {} : { traceId }) },
  )
}

/**
 * Read the business payload from a successful envelope, or turn a success
 * response that carries an error code into a typed failure.
 * @param {object} peer - target peer.
 * @param {number} status - HTTP status (200/201).
 * @param {unknown} payload - parsed body.
 * @returns {unknown} `payload.data`.
 */
function envelopeData(peer, status, payload) {
  if (!isEnvelope(payload)) {
    throw new RemoteNodeError(
      `${peerLabel(peer)} 的响应不是统一信封 {code, error, traceId, data}；检查 guild server 版本`,
      { code: 'protocol', status, peer: peer.id, url: peer.url },
    )
  }
  if (payload.code !== '') {
    const detail = typeof payload.error === 'string' && payload.error !== '' ? payload.error : ''
    const traceId = typeof payload.traceId === 'string' && payload.traceId !== '' ? payload.traceId : undefined
    throw new RemoteNodeError(
      `${peerLabel(peer)} 返回错误码 ${payload.code}${detail === '' ? '' : `：${detail}`}${traceId === undefined ? '' : `（traceId ${traceId}）`}`,
      {
        code: clientCodeOf(payload.code),
        status,
        peer: peer.id,
        url: peer.url,
        wireCode: payload.code,
        ...(traceId === undefined ? {} : { traceId }),
      },
    )
  }
  return payload.data
}

/** Map a socket error to a typed remote error. */
function networkError(peer, error) {
  if (error instanceof RemoteNodeError) return error
  const cause = error?.code ?? error?.message ?? String(error)
  return new RemoteNodeError(
    `${peerLabel(peer)} 无法连接 ${peerBase(peer)}（${String(cause)}）。`
    + '检查远端 DSH 是否在运行、地址/端口是否正确、receiver.enabled 是否开启，以及防火墙/网段是否可达。',
    { code: 'unreachable', peer: peer.id, url: peer.url, cause: error },
  )
}

/** TypeError from `new URL` or a bad base. */
function addressError(peer, error) {
  return new RemoteNodeError(
    `${peerLabel(peer)} 的地址不可用（${String(error?.message ?? error)}）；检查 remote[].url 与 remote[].path`,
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
 *   auth?: { nodeId?: string, privateKey?: object, fingerprint?: string },
 *   envelope?: boolean,
 * }} options - request. `envelope` unwraps the guild-server
 *   `{code, error, traceId, data}` response. Direct plugin peers keep their
 *   legacy response shape, so it is opted into per target.
 * @returns {Promise<object>} parsed response body, or the envelope's `data`.
 */
export async function requestJson(peer, { method = 'GET', route, body, signal, timeoutMs, auth, envelope = false }) {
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
        + '检查网络、远端负载，必要时调大 remote[].timeoutMs（guildServer 目标同字段）。',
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
        if (envelope) {
          try {
            finish(undefined, envelopeData(peer, status, payload))
          } catch (error) {
            finish(error)
          }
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
 * Headers that identify THIS node on an outbound call. The peer looks up this
 * node's public key and verifies the single signed token; no secret and no
 * per-peer credential is sent.
 * @param {object} peer - target peer (for error text).
 * @param {{ nodeId?: string, privateKey?: object, fingerprint?: string } | undefined} auth - this node's Ed25519 identity.
 * @returns {Record<string, string>} `X-Guild-Node` + `X-Guild-Auth`.
 */
function authHeaders(peer, auth, method, path, body) {
  const nodeId = typeof auth?.nodeId === 'string' ? auth.nodeId.trim() : ''
  if (nodeId === '') {
    throw new RemoteNodeError(
      `${peerLabel(peer)} 出站身份未配置：设置本机 receiver.nodeId`,
      { code: 'not-configured', peer: peer.id, url: peer.url },
    )
  }
  if (auth?.privateKey === undefined || typeof auth?.fingerprint !== 'string' || auth.fingerprint === '') {
    throw new RemoteNodeError(
      `${peerLabel(peer)} 出站签名身份未加载：检查 receiver.privateKeyFile`,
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
 *   auth?: { nodeId?: string, privateKey?: object, fingerprint?: string },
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

/** Collect a small JSON blob response with a hard cap. */
function readJsonResponse(peer, response, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    response.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        response.destroy()
        reject(new RemoteNodeError(`${peerLabel(peer)} 的 blob 响应超过 ${limit} 字节`, { code: 'protocol', peer: peer.id, url: peer.url }))
        return
      }
      chunks.push(chunk)
    })
    response.on('error', error => reject(networkError(peer, error)))
    response.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      try {
        resolve(text === '' ? {} : JSON.parse(text))
      } catch (error) {
        reject(new RemoteNodeError(
          `${peerLabel(peer)} 的 blob 响应不是 JSON（${String(error?.message ?? error)}）`,
          { code: 'protocol', peer: peer.id, url: peer.url, cause: error },
        ))
      }
    })
  })
}

/**
 * Upload one file stream to a peer. The digest is computed from the bytes on
 * this side and checked against the digest the peer computed; a mismatch means
 * a proxy or a broken peer altered the content.
 *
 * The request is signed with an empty body: the signature binds the method,
 * path, timestamp and nonce, and the content hash travels in the response.
 * The peer authenticates before consuming this body, so an unauthenticated
 * caller cannot make it buffer an upload.
 * @param {object} peer - normalized peer config.
 * @param {{
 *   source: AsyncIterable<Uint8Array>,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   auth?: object,
 *   envelope?: boolean,
 * }} options
 * @returns {Promise<{ digest: string, bytes: number }>}
 */
export async function uploadBlob(peer, { source, signal, timeoutMs, auth, envelope = false }) {
  let url
  try {
    url = new URL(peerUrl(peer, '/blobs'))
  } catch (error) {
    throw addressError(peer, error)
  }
  const transport = url.protocol === 'https:' ? https : http
  const options = url.protocol === 'https:' ? tlsOptions(peer) : {}
  const headers = {
    accept: 'application/json',
    'content-type': 'application/octet-stream',
    ...authHeaders(peer, auth, 'POST', url.pathname + url.search, ''),
  }
  const limit = timeoutMs ?? peer.timeoutMs ?? 15000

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
      finish(new RemoteNodeError(`${peerLabel(peer)} 的文件上传已取消`, { code: 'request', peer: peer.id, url: peer.url }))
    }
    let request
    try {
      request = transport.request(url, { method: 'POST', headers, ...options }, async response => {
        const status = response.statusCode ?? 0
        try {
          const payload = await readJsonResponse(peer, response, 1024 * 1024)
          if (status < 200 || status >= 300) {
            finish(httpError(peer, status, JSON.stringify(payload)))
            return
          }
          let body = payload
          if (envelope) {
            try {
              body = envelopeData(peer, status, payload)
            } catch (error) {
              finish(error)
              return
            }
          }
          const digest = typeof body?.digest === 'string' ? body.digest : ''
          const bytes = Number(body?.bytes)
          if (!/^sha256:[a-f0-9]{64}$/u.test(digest) || !Number.isSafeInteger(bytes) || bytes < 0) {
            finish(new RemoteNodeError(`${peerLabel(peer)} 的 blob 响应缺少有效 digest/bytes`, { code: 'protocol', peer: peer.id, url: peer.url }))
            return
          }
          const expected = `sha256:${hasher.digest('hex')}`
          if (digest !== expected || bytes !== uploaded) {
            finish(new RemoteNodeError(
              `${peerLabel(peer)} 收到的文件校验不一致（本地 ${expected}/${uploaded} B，对端 ${digest}/${bytes} B）`,
              { code: 'protocol', peer: peer.id, url: peer.url },
            ))
            return
          }
          finish(undefined, { digest, bytes })
        } catch (error) {
          finish(error)
        }
      })
      request.on('error', error => {
        if (settled) return
        finish(error instanceof RemoteNodeError ? error : networkError(peer, error))
      })
      timer = setTimeout(() => {
        request.destroy()
        finish(new RemoteNodeError(
          `${peerLabel(peer)} 文件上传超时（${limit}ms）。检查网络与对端负载，必要时调大 receiver.fileTimeoutMs。`,
          { code: 'timeout', peer: peer.id, url: peer.url },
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
      reject(networkError(peer, error))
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
        finish(error instanceof RemoteNodeError ? error : networkError(peer, error))
      }
    }
  })
}

/**
 * Download one stored file to a local path, verifying its digest while it is
 * written. The file appears only after the digest matches.
 * @param {object} peer - normalized peer config.
 * @param {{
 *   digest: string,
 *   target: string,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   auth?: object,
 *   maxBytes?: number,
 * }} options
 * @returns {Promise<{ digest: string, bytes: number, path: string }>}
 */
export async function downloadBlobToFile(peer, { digest, target, signal, timeoutMs, auth, maxBytes }) {
  let url
  try {
    // The digest uses `:` and lowercase hex only; encoding it would change the
    // path the receiver matches.
    url = new URL(peerUrl(peer, `/blobs/${digest}`))
  } catch (error) {
    throw addressError(peer, error)
  }
  const transport = url.protocol === 'https:' ? https : http
  const options = url.protocol === 'https:' ? tlsOptions(peer) : {}
  const headers = {
    accept: 'application/octet-stream',
    ...authHeaders(peer, auth, 'GET', url.pathname + url.search, ''),
  }
  const limit = timeoutMs ?? peer.timeoutMs ?? 15000
  const temp = `${target}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`

  return await new Promise((resolve, reject) => {
    let settled = false
    let timer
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
      finish(new RemoteNodeError(`${peerLabel(peer)} 的文件下载已取消`, { code: 'request', peer: peer.id, url: peer.url }))
    }
    let request
    try {
      request = transport.request(url, { method: 'GET', headers, ...options }, response => {
        const status = response.statusCode ?? 0
        const declared = Number(response.headers['content-length'])
        if (Number.isSafeInteger(maxBytes) && Number.isFinite(declared) && declared > maxBytes) {
          response.destroy()
          finish(new RemoteNodeError(
            `${peerLabel(peer)} 的文件超过本机单文件上限 ${maxBytes} B`,
            { code: 'request', peer: peer.id, url: peer.url },
          ))
          return
        }
        if (status < 200 || status >= 300) {
          void readJsonResponse(peer, response, 1024 * 1024).then(payload => {
            finish(httpError(peer, status, JSON.stringify(payload)))
          }, error => finish(error))
          return
        }
        const hash = createHash('sha256')
        let bytes = 0
        const hasher = new Transform({
          transform(chunk, _encoding, callback) {
            bytes += chunk.length
            if (Number.isSafeInteger(maxBytes) && bytes > maxBytes) {
              callback(new RemoteNodeError(
                `${peerLabel(peer)} 的文件超过本机单文件上限 ${maxBytes} B`,
                { code: 'request', peer: peer.id, url: peer.url },
              ))
              return
            }
            hash.update(chunk)
            callback(null, chunk)
          },
        })
        void pipeline(response, hasher, createWriteStream(temp, { mode: 0o600 })).then(async () => {
          const actual = `sha256:${hash.digest('hex')}`
          if (actual !== digest) {
            finish(new RemoteNodeError(
              `${peerLabel(peer)} 的文件校验不一致（期望 ${digest}，收到 ${actual}）`,
              { code: 'protocol', peer: peer.id, url: peer.url },
            ))
            return
          }
          try {
            await rename(temp, target)
            finish(undefined, { digest, bytes, path: target })
          } catch (error) {
            finish(new RemoteNodeError(`${peerLabel(peer)} 的文件无法写入 ${target}: ${String(error?.message ?? error)}`, { code: 'request', peer: peer.id, url: peer.url, cause: error }))
          }
        }, error => finish(networkError(peer, error)))
      })
      request.on('error', error => {
        if (settled) return
        finish(error instanceof RemoteNodeError ? error : networkError(peer, error))
      })
      timer = setTimeout(() => {
        request.destroy()
        finish(new RemoteNodeError(
          `${peerLabel(peer)} 文件下载超时（${limit}ms）。检查网络与对端负载，必要时调大 receiver.fileTimeoutMs。`,
          { code: 'timeout', peer: peer.id, url: peer.url },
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
      reject(networkError(peer, error))
    }
  })
}

export { isTerminalRemoteError }
