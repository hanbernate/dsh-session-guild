/**
 * HTTP transport to one guild node.
 *
 * The only call is `requestJson` for unary operations (discovery, publish,
 * status, append, resume, cancel). The Guild Server SSE stream lives in the
 * guild-server implementation (`lib/guild-server/client.js`).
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
import { common } from './common.js'

/** @typedef {import('../../types/domain.js').NormalizedTarget} NormalizedTarget */
/** @typedef {import('../../types/domain.js').RemoteErrorCode} RemoteErrorCode */

/** Per-node CA cache: the file is read once per process. */
/** @type {Map<string, Buffer>} */
const caCache = new Map()

/**
 * Human label used in every error message.
 * @param {NormalizedTarget | undefined} node - target node.
 * @returns {string}
 */
function nodeLabel(node) {
  return `远端节点「${node?.name ?? node?.id ?? '?'}」`
}

/**
 * Root URL of a node's receiver route (no trailing slash).
 * @param {NormalizedTarget} node - target node.
 * @returns {string}
 */
function nodeBase(node) {
  return `${String(node.url).replace(/\/+$/u, '')}${node.path ?? ''}`
}

/**
 * Absolute URL for one receiver route.
 * @param {NormalizedTarget} node - target node.
 * @param {string} route - receiver route.
 * @returns {string}
 */
function nodeUrl(node, route) {
  return `${nodeBase(node)}${route.startsWith('/') ? route : `/${route}`}`
}

/**
 * TLS options for one node, reading a configured CA once.
 * @param {NormalizedTarget} node - target node.
 * @returns {{ rejectUnauthorized: boolean, ca?: Buffer }}
 */
function tlsOptions(node) {
  /** @type {{ rejectUnauthorized: boolean, ca?: Buffer }} */
  const options = { rejectUnauthorized: node.insecure !== true }
  if (typeof node.caFile === 'string' && node.caFile !== '') {
    let ca = caCache.get(node.caFile)
    if (ca === undefined) {
      try {
        ca = readFileSync(node.caFile)
      } catch (error) {
        throw new RemoteNodeError(
          `${nodeLabel(node)} 无法读取 caFile ${node.caFile}: ${common.errorText(error)}`,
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
 * Whether a parsed body is the guild-server envelope
 * `{code, error, traceId, data}`.
 * @param {unknown} payload - parsed JSON body.
 * @returns {payload is Record<string, unknown> & { code: string }} true for an envelope object.
 */
function isEnvelope(payload) {
  return common.isObject(payload) && typeof payload.code === 'string'
}

/**
 * Map an HTTP status to the plugin's retry taxonomy (unchanged semantics).
 * @param {number} status - HTTP status.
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
 * Map a non-2xx response to a typed remote error. The body is read as the
 * unified envelope when it is one; the HTTP status keeps deciding the retry
 * class so a wrong/unknown wire code cannot downgrade a terminal failure.
 * @param {NormalizedTarget} node - target node.
 * @param {number} status - HTTP status.
 * @param {string | object | undefined} body - raw text or parsed body.
 * @returns {RemoteNodeError}
 */
function httpError(node, status, body) {
  const text = typeof body === 'string' ? body : ''
  const payload = typeof body === 'string' ? common.parseJsonText(body) : body
  const payloadRecord = payload !== null && typeof payload === 'object'
    ? /** @type {Record<string, unknown>} */ (payload)
    : undefined
  const wire = isEnvelope(payload)
  const wireCode = wire && payloadRecord !== undefined && payloadRecord.code !== ''
    ? String(payloadRecord.code)
    : undefined
  const traceId = wire && payloadRecord !== undefined
    && typeof payloadRecord.traceId === 'string' && payloadRecord.traceId !== ''
    ? payloadRecord.traceId
    : undefined
  const code = clientCodeOfStatus(status)
  const wireError = payloadRecord?.error
  const detail = typeof wireError === 'string' && wireError.trim() !== ''
    ? wireError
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

/**
 * Map a socket error to a typed remote error.
 * @param {NormalizedTarget} node - target node.
 * @param {unknown} error - caught failure.
 * @returns {RemoteNodeError}
 */
function networkError(node, error) {
  if (error instanceof RemoteNodeError) return error
  const failure = /** @type {{ code?: unknown, message?: unknown }} */ (error)
  const cause = failure?.code ?? failure?.message ?? String(error)
  return new RemoteNodeError(
    `${nodeLabel(node)} 无法连接 ${nodeBase(node)}（${String(cause)}）。`
    + '检查远端 DSH 是否在运行、地址/端口是否正确、receiver.enabled 是否开启，以及防火墙/网段是否可达。',
    { code: 'unreachable', peer: node.id, url: node.url, cause: error },
  )
}

/**
 * TypeError from `new URL` or a bad base.
 * @param {NormalizedTarget} node - target node.
 * @param {unknown} error - caught failure.
 * @returns {RemoteNodeError}
 */
function addressError(node, error) {
  return new RemoteNodeError(
    `${nodeLabel(node)} 的地址不可用（${common.errorText(error)}）；检查 remote[].url 与 remote[].path`,
    { code: 'not-configured', peer: node.id, url: node.url, cause: error },
  )
}

/**
 * Send one JSON request and parse the JSON response.
 * @param {NormalizedTarget} node - normalized node config.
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
            `${nodeLabel(node)} 返回了无法解析的响应（${common.errorText(error)}）`,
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
 * node's public key and verifies the signature; no secret and no per-node
 * credential is sent.
 * @param {NormalizedTarget} node - target node (for error text).
 * @param {{ nodeId?: string, privateKey?: object } | undefined} auth - this node's identity.
 * @param {string} method - HTTP method.
 * @param {string} path - request path.
 * @param {string | undefined} body - request body text.
 * @returns {Record<string, string>} `X-Guild-Node` + `X-Guild-Auth` + `X-Guild-Signature`.
 */
function authHeaders(node, auth, method, path, body) {
  const nodeId = typeof auth?.nodeId === 'string' ? auth.nodeId.trim() : ''
  if (nodeId === '') {
    throw new RemoteNodeError(
      `${nodeLabel(node)} 出站身份未配置：设置本机 receiver.nodeId`,
      { code: 'not-configured', peer: node.id, url: node.url },
    )
  }
  if (auth?.privateKey === undefined) {
    throw new RemoteNodeError(
      `${nodeLabel(node)} 出站签名身份未加载：检查 receiver.privateKeyFile`,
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

/** Public helpers and constants for this module. */
export const client = Object.freeze({
  nodeLabel,
  requestJson,
})
