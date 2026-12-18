/**
 * Guild-server implementation operations.
 *
 * A `guildServer[]` entry is called by this node only — the server never calls
 * back — so it speaks the guild-server contract instead of the direct one:
 * `POST /availableNodes` for discovery, `POST /workspaces` to publish this
 * node's own routable workspaces, `POST /commissions/publish` to publish, jsonbom
 * `POST /commissions` for both single-status reads and batch reconcile,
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
import { readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { Transform } from 'node:stream'
import { client } from '../shared/client.js'
import { keys } from '../shared/keys.js'
import { RemoteNodeError } from '../shared/protocol.js'
import { retry } from '../shared/retry.js'

/** Per-peer CA cache: the file is read once per process. */
const caCache = new Map()

/** jsonbom tree: only these response fields are populated by the Guild Server. */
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
    access: Object.freeze({ owner: '', group: '', other: '' }),
    artifacts: Object.freeze({
      path: '',
      description: '',
      exists: '',
      bytes: '',
      isDirectory: '',
    }),
    archived: '',
    running: '',
    active: '',
    checkedAt: '',
    code: '',
    error: '',
  }),
})

/** Human label used in model-facing errors. */
function label(peer) {
  return `远端节点「${peer.name}」(${peer.id})`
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
          `${label(peer)} 无法读取 caFile ${peer.caFile}: ${String(error?.message ?? error)}`,
          { code: 'not-configured', peer: peer.id, url: peer.url, cause: error },
        )
      }
      caCache.set(peer.caFile, ca)
    }
    options.ca = ca
  }
  return options
}

/** Map a socket failure to a typed remote error. */
function networkError(peer, error) {
  if (error instanceof RemoteNodeError) return error
  const cause = error?.code ?? error?.message ?? String(error)
  return new RemoteNodeError(
    `${label(peer)} 无法连接 ${client.peerBase(peer)}（${String(cause)}）。`
    + '检查远端 DSH 是否在运行、地址/端口是否正确、receiver.enabled 是否开启，以及防火墙/网段是否可达。',
    { code: 'unreachable', peer: peer.id, url: peer.url, cause: error },
  )
}

/** TypeError from `new URL` or a bad base. */
function addressError(peer, error) {
  return new RemoteNodeError(
    `${label(peer)} 的地址不可用（${String(error?.message ?? error)}）；检查 remote[].url 与 guildServer[].path`,
    { code: 'not-configured', peer: peer.id, url: peer.url, cause: error },
  )
}

/** Map a stable wire code to the plugin's retry taxonomy. */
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

/** Map an HTTP status to the plugin's retry taxonomy. */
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
 * Unwrap the guild-server envelope. A 2xx body must be
 * `{code, error, traceId, data}` with `code === ""`; an error code in a 2xx
 * body is still a failure.
 * @param {object} peer - target peer.
 * @param {unknown} payload - parsed JSON body.
 * @returns {unknown} `payload.data`.
 */
function unwrapEnvelope(peer, payload) {
  if (payload === null
    || typeof payload !== 'object'
    || Array.isArray(payload)
    || typeof payload.code !== 'string') {
    throw new RemoteNodeError(
      `${label(peer)} 的响应不是统一信封 {code, error, traceId, data}；检查 Guild Server 版本`,
      { code: 'protocol', peer: peer.id, url: peer.url },
    )
  }
  if (payload.code !== '') {
    const detail = typeof payload.error === 'string' && payload.error !== '' ? payload.error : ''
    const traceId = typeof payload.traceId === 'string' && payload.traceId !== '' ? payload.traceId : undefined
    throw new RemoteNodeError(
      `${label(peer)} 返回错误码 ${payload.code}${detail === '' ? '' : `：${detail}`}${traceId === undefined ? '' : `（traceId ${traceId}）`}`,
      {
        code: clientCodeOf(payload.code),
        peer: peer.id,
        url: peer.url,
        wireCode: payload.code,
        ...(traceId === undefined ? {} : { traceId }),
      },
    )
  }
  return payload.data
}

/**
 * Send one request and unwrap the guild-server envelope. A 2xx body must be
 * `{code, error, traceId, data}` with `code === ""`; an error code in a 2xx
 * body is still a failure.
 */
async function serverRequest(peer, options) {
  return unwrapEnvelope(peer, await client.requestJson(peer, options))
}

/** Read a small response body as text, capped at `limit` bytes. */
function readLimitedText(peer, response, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    response.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        response.destroy()
        reject(new RemoteNodeError(
          `${label(peer)} 的 blob 响应超过 ${limit} 字节`,
          { code: 'protocol', peer: peer.id, url: peer.url },
        ))
        return
      }
      chunks.push(chunk)
    })
    response.on('error', error => reject(networkError(peer, error)))
    response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

/** Typed error for a non-2xx blob upload response (body is an envelope). */
function uploadHttpError(peer, status, text) {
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
    `${label(peer)} 返回 HTTP ${status}${context === '' ? '' : `（${context}）`}${detail === '' ? '' : `：${detail}`}`,
    {
      code: clientCodeOfStatus(status),
      status,
      peer: peer.id,
      url: peer.url,
      ...(wireCode === undefined ? {} : { wireCode }),
      ...(traceId === undefined ? {} : { traceId }),
    },
  )
}

/**
 * Headers that identify THIS node on an outbound blob upload.
 * @param {object} peer - target peer (for error text).
 * @param {{ nodeId?: string, privateKey?: object, fingerprint?: string } | undefined} auth - this node's identity.
 * @returns {Record<string, string>} signed auth headers.
 */
function authHeaders(peer, auth, method, path, body) {
  const nodeId = typeof auth?.nodeId === 'string' ? auth.nodeId.trim() : ''
  if (nodeId === '') {
    throw new RemoteNodeError(
      `${label(peer)} 出站身份未配置：设置本机 receiver.nodeId`,
      { code: 'not-configured', peer: peer.id, url: peer.url },
    )
  }
  if (auth?.privateKey === undefined || typeof auth?.fingerprint !== 'string' || auth.fingerprint === '') {
    throw new RemoteNodeError(
      `${label(peer)} 出站签名身份未加载：检查 receiver.privateKeyFile`,
      { code: 'not-configured', peer: peer.id, url: peer.url },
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

/**
 * Upload one file stream to a Guild Server.
 *
 * The guild-server blob response is the same envelope as every other route
 * (`data: {digest, bytes}`), while the shared `uploadBlob` expects a raw
 * `{digest, bytes}` body. This wrapper keeps the envelope shape inside this
 * module, verifies the digest the server computed against the bytes actually
 * sent, and returns the same `{digest, bytes}` the target tools use.
 * @param {object} peer - normalized target config.
 * @param {{
 *   source: AsyncIterable<Uint8Array>,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   auth?: object,
 * }} options
 * @returns {Promise<{ digest: string, bytes: number }>}
 */
async function uploadBlobEnvelope(peer, { source, signal, timeoutMs, auth } = {}) {
  let url
  try {
    url = new URL(client.peerUrl(peer, '/blobs'))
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
      finish(new RemoteNodeError(`${label(peer)} 的文件上传已取消`, { code: 'request', peer: peer.id, url: peer.url }))
    }
    let request
    try {
      request = transport.request(url, { method: 'POST', headers, ...options }, async response => {
        const status = response.statusCode ?? 0
        let text
        try {
          text = await readLimitedText(peer, response, 1024 * 1024)
        } catch (error) {
          finish(error)
          return
        }
        if (status < 200 || status >= 300) {
          finish(uploadHttpError(peer, status, text))
          return
        }
        let payload
        try {
          payload = text === '' ? {} : JSON.parse(text)
        } catch (error) {
          finish(new RemoteNodeError(
            `${label(peer)} 的 blob 响应不是 JSON（${String(error?.message ?? error)}）`,
            { code: 'protocol', peer: peer.id, url: peer.url, cause: error },
          ))
          return
        }
        let data
        try {
          data = unwrapEnvelope(peer, payload)
        } catch (error) {
          finish(error)
          return
        }
        const digest = typeof data?.digest === 'string' ? data.digest : ''
        const bytes = Number(data?.bytes)
        if (!/^sha256:[a-f0-9]{64}$/u.test(digest) || !Number.isSafeInteger(bytes) || bytes < 0) {
          finish(new RemoteNodeError(
            `${label(peer)} 的 blob 响应缺少有效 digest/bytes`,
            { code: 'protocol', peer: peer.id, url: peer.url },
          ))
          return
        }
        const expected = `sha256:${hasher.digest('hex')}`
        if (digest !== expected || bytes !== uploaded) {
          finish(new RemoteNodeError(
            `${label(peer)} 收到的文件校验不一致（本地 ${expected}/${uploaded} B，节点 ${digest}/${bytes} B）`,
            { code: 'protocol', peer: peer.id, url: peer.url },
          ))
          return
        }
        finish(undefined, { digest, bytes })
      })
      request.on('error', error => {
        if (settled) return
        finish(error instanceof RemoteNodeError ? error : networkError(peer, error))
      })
      timer = setTimeout(() => {
        request.destroy()
        finish(new RemoteNodeError(
          `${label(peer)} 文件上传超时（${limit}ms）。检查网络与节点负载，必要时调大 receiver.fileTimeoutMs。`,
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
 * Error for a non-2xx blob download. A 410 is the Guild Server's "the attachment
 * retention has passed" answer: permanent, so it is classified as `not-found`
 * while the wire code keeps saying `blob-expired` for the model-facing text.
 */
function blobDownloadError(peer, status, text) {
  const error = uploadHttpError(peer, status, text)
  if (status === 410) error.code = 'not-found'
  return error
}

/**
 * One download attempt: stream the Guild Server's response into the local blob store,
 * verifying the descriptor digest and byte length before the file becomes
 * visible. Nothing is buffered whole.
 */
async function downloadBlobOnce(peer, {
  commissionId,
  digest,
  expectedBytes,
  store,
  namespace,
  signal,
  timeoutMs,
  auth,
  maxBytes,
} = {}) {
  const commission = String(commissionId ?? '').trim()
  if (commission === '') {
    throw new RemoteNodeError(
      `${label(peer)} 的附件下载缺少 commissionId`,
      { code: 'request', peer: peer.id, url: peer.url },
    )
  }
  if (!/^sha256:[a-f0-9]{64}$/u.test(String(digest))) {
    throw new RemoteNodeError(
      `${label(peer)} 的附件 digest 无效：${String(digest)}`,
      { code: 'request', peer: peer.id, url: peer.url },
    )
  }
  if (store === undefined || typeof store.put !== 'function') {
    throw new RemoteNodeError(
      `${label(peer)} 的附件无法落库：本机 blob store 不可用`,
      { code: 'not-configured', peer: peer.id, url: peer.url },
    )
  }
  let url
  try {
    // The digest is `sha256:<hex>`; both characters are legal in a path
    // segment, and the Guild Server matches the literal value, so it is not encoded.
    url = new URL(client.peerUrl(peer, `/commissions/${encodeURIComponent(commission)}/blobs/${digest}`))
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

  return await new Promise((resolve, reject) => {
    let settled = false
    let timer
    let verifier
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      if (error !== undefined) {
        verifier?.destroy()
        reject(error)
      } else resolve(value)
    }
    const onAbort = () => {
      request?.destroy()
      finish(new RemoteNodeError(
        `${label(peer)} 的附件下载已取消`,
        { code: 'request', peer: peer.id, url: peer.url },
      ))
    }
    let request
    try {
      request = transport.request(url, { method: 'GET', headers, ...options }, response => {
        const status = response.statusCode ?? 0
        if (status < 200 || status >= 300) {
          void readLimitedText(peer, response, 1024 * 1024).then(
            text => finish(blobDownloadError(peer, status, text)),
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
            `${label(peer)} 的附件头 digest 不一致（请求 ${digest}，响应 ${headerDigest}）`,
            { code: 'protocol', peer: peer.id, url: peer.url },
          ))
          return
        }
        if (Number.isSafeInteger(expectedBytes) && Number.isFinite(declaredLength) && declaredLength !== expectedBytes) {
          response.destroy()
          finish(new RemoteNodeError(
            `${label(peer)} 的附件长度与描述不一致（描述 ${expectedBytes} B，响应头 ${declaredLength} B）`,
            { code: 'protocol', peer: peer.id, url: peer.url },
          ))
          return
        }
        if (Number.isSafeInteger(maxBytes) && Number.isFinite(declaredLength) && declaredLength > maxBytes) {
          response.destroy()
          finish(new RemoteNodeError(
            `${label(peer)} 的附件超过本机单文件上限 ${maxBytes} B`,
            { code: 'request', peer: peer.id, url: peer.url },
          ))
          return
        }
        const hash = createHash('sha256')
        let bytes = 0
        verifier = new Transform({
          transform(chunk, _encoding, callback) {
            bytes += chunk.length
            if (Number.isSafeInteger(maxBytes) && bytes > maxBytes) {
              callback(new RemoteNodeError(
                `${label(peer)} 的附件超过本机单文件上限 ${maxBytes} B`,
                { code: 'request', peer: peer.id, url: peer.url },
              ))
              return
            }
            if (Number.isSafeInteger(expectedBytes) && bytes > expectedBytes) {
              callback(new RemoteNodeError(
                `${label(peer)} 的附件长度超过描述（描述 ${expectedBytes} B）`,
                { code: 'protocol', peer: peer.id, url: peer.url },
              ))
              return
            }
            hash.update(chunk)
            callback(null, chunk)
          },
          flush(callback) {
            if (Number.isSafeInteger(expectedBytes) && bytes !== expectedBytes) {
              callback(new RemoteNodeError(
                `${label(peer)} 的附件长度与描述不一致（描述 ${expectedBytes} B，收到 ${bytes} B）`,
                { code: 'protocol', peer: peer.id, url: peer.url },
              ))
              return
            }
            const actual = `sha256:${hash.digest('hex')}`
            if (actual !== digest) {
              callback(new RemoteNodeError(
                `${label(peer)} 的附件校验不一致（期望 ${digest}，收到 ${actual}）`,
                { code: 'protocol', peer: peer.id, url: peer.url },
              ))
              return
            }
            callback()
          },
        })
        response.on('error', error => verifier.destroy(networkError(peer, error)))
        // `store.put` consumes the transform through `for await`, which
        // surfaces its errors there, but an EventEmitter error with no
        // listener would still be unhandled. Route it through the same finish.
        verifier.on('error', error => finish(error))
        response.pipe(verifier)
        void store.put(namespace, verifier, {
          signal,
          ...(Number.isSafeInteger(maxBytes) ? { limit: maxBytes } : {}),
        }).then(stored => {
          if (stored.digest !== digest) {
            finish(new RemoteNodeError(
              `${label(peer)} 的附件落库 digest 不一致（期望 ${digest}，写入 ${stored.digest}）`,
              { code: 'protocol', peer: peer.id, url: peer.url },
            ))
            return
          }
          finish(undefined, stored)
        }, error => {
          finish(error instanceof RemoteNodeError
            ? error
            : new RemoteNodeError(
                `${label(peer)} 的附件无法写入本机 blob store：${String(error?.message ?? error)}`,
                { code: 'request', peer: peer.id, url: peer.url, cause: error },
              ))
        })
      })
      request.on('error', error => {
        if (settled) return
        finish(error instanceof RemoteNodeError ? error : networkError(peer, error))
      })
      timer = setTimeout(() => {
        request.destroy()
        finish(new RemoteNodeError(
          `${label(peer)} 附件下载超时（${limit}ms）。检查网络与节点负载，必要时调大 receiver.fileTimeoutMs。`,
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

/**
 * Download one commission attachment into the local blob store.
 *
 * Retries only 5xx/timeout/network failures, three attempts with exponential
 * backoff. A 401/403/404/410 is returned immediately: the answer will not
 * change by asking again.
 * @param {object} peer - normalized guild-server implementation.
 * @param {{
 *   commissionId: string,
 *   digest: string,
 *   expectedBytes?: number,
 *   store: object,
 *   namespace: string,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   auth?: object,
 *   maxBytes?: number,
 * }} options
 * @returns {Promise<{ digest: string, bytes: number, path: string }>}
 */
async function downloadBlobEnvelope(peer, options = {}) {
  return await retry.withRetry(
    () => downloadBlobOnce(peer, options),
    { attempts: 3, baseDelayMs: 200, maxDelayMs: 2000, signal: options.signal },
  )
}

/** The guild-server operations. */
export const guildServerClient = Object.freeze({
  kind: 'server',

  /**
   * `POST /availableNodes` — nodes and their nested workspaces (jsonbom).
   * @param {{ group?: string }} [options] - optional node-group filter.
   * @returns {Promise<{ workspaces: object[], nodes: object[] }>}
   */
  async listWorkspaces(peer, auth, { group } = {}) {
    const filter = typeof group === 'string' ? group.trim() : ''
    const body = await serverRequest(peer, {
      method: 'POST',
      route: '/availableNodes',
      body: {
        ...(filter === '' ? {} : { group: filter }),
        bom: AVAILABLE_NODES_BOM,
      },
      auth,
    })
    if (!Array.isArray(body?.nodes)) {
      throw new RemoteNodeError(
        `${label(peer)} 的 /availableNodes 响应缺少 nodes 数组；检查 Guild Server 版本`,
        { code: 'protocol', peer: peer.id, url: peer.url },
      )
    }
    const workspaces = []
    const nodes = []
    for (const node of body.nodes) {
      if (node === null || typeof node !== 'object') continue
      const nodeId = typeof node.id === 'string' ? node.id : ''
      const nodeName = typeof node.name === 'string' ? node.name : ''
      const description = typeof node.description === 'string' ? node.description : ''
      const groups = Array.isArray(node.groups)
        ? node.groups.filter(value => typeof value === 'string' && value !== '')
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
          routingId,
        })
      }
    }
    return { workspaces, nodes }
  },

  /** `POST /commissions/publish` — publish one commission (server resolves the group). */
  async publish(peer, payload, auth) {
    return await serverRequest(peer, { method: 'POST', route: '/commissions/publish', body: payload, auth })
  },

  /**
   * `POST /workspaces` — replace the full set of workspaces this node exposes.
   * The Guild Server replaces the caller's previous snapshot, so an empty array means
   * "this node currently exposes nothing". The response data is `{count}`.
   * @param {object} peer - guild-server implementation.
   * @param {Array<{ id: string, title: string }>} workspaces - full set, names only.
   * @returns {Promise<{ count: number }>}
   */
  async registerWorkspaces(peer, workspaces, auth) {
    const list = (Array.isArray(workspaces) ? workspaces : []).slice(0, 500).map(workspace => ({
      id: String(workspace.id),
      title: String(workspace.title ?? ''),
    }))
    const body = await serverRequest(peer, {
      method: 'POST',
      route: '/workspaces',
      body: { workspaces: list },
      auth,
    })
    const count = Number(body?.count)
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new RemoteNodeError(
        `${label(peer)} 的 /workspaces 响应缺少有效 count；检查 Guild Server 版本`,
        { code: 'protocol', peer: peer.id, url: peer.url },
      )
    }
    return { count }
  },

  /**
   * `POST /blobs` — upload one file stream. The response envelope carries
   * `{digest, bytes}`, unlike the direct implementation's raw blob response.
   */
  async uploadBlob(peer, options) {
    return await uploadBlobEnvelope(peer, options)
  },

  /**
   * `GET /commissions/{commissionId}/blobs/{digest}` — pull one attachment the Guild Server is
   * relaying. Bytes are streamed into the local blob store under `namespace`
   * (the Guild Server's namespace), never buffered whole.
   */
  async downloadBlob(peer, options) {
    return await downloadBlobEnvelope(peer, options)
  },

  /**
   * `POST /commissions` with `commissionIds` — one commission's status/report (jsonbom).
   *
   * There is no `GET /commissions/{commissionId}` in guild-api v1. A commission the caller
   * may not read comes back as an item-level `status: "missing"` with
   * `code`/`error`; it is not a whole-call failure, so it is returned as-is.
   */
  async status(peer, record, { timeoutMs } = {}, auth) {
    const commissionId = String(record.id ?? '').trim()
    if (commissionId === '') {
      throw new RemoteNodeError(
        `${label(peer)} 的委托 id 为空，无法查询状态`,
        { code: 'request', peer: peer.id, url: peer.url },
      )
    }
    const body = await serverRequest(peer, {
      method: 'POST',
      route: '/commissions',
      body: { commissionIds: [commissionId], bom: COMMISSION_QUERY_BOM },
      timeoutMs: timeoutMs ?? peer.timeoutMs,
      auth,
    })
    const found = Array.isArray(body?.commissions) ? body.commissions[0] : undefined
    if (found === undefined || found === null) {
      throw new RemoteNodeError(
        `${label(peer)} 的 /commissions 查询没有返回委托 ${commissionId}`,
        { code: 'not-found', peer: peer.id, url: peer.url },
      )
    }
    return found
  },

  /**
   * `POST /commissions` with `commissionIds` — batch reconcile (jsonbom, max 200).
   * An empty list sends no request and resolves to an empty result. Item-level
   * failures are returned in `commissions` (same `Commission` shape) for the caller to
   * skip; they never fail the batch.
   */
  async reconcile(peer, items, auth) {
    const commissionIds = items
      .map(item => String(item.commissionId ?? '').trim())
      .filter(id => id !== '')
      .slice(0, 200)
    if (commissionIds.length === 0) return { commissions: [] }
    const body = await serverRequest(peer, {
      method: 'POST',
      route: '/commissions',
      body: { commissionIds, bom: COMMISSION_QUERY_BOM },
      timeoutMs: peer.timeoutMs,
      auth,
    })
    return { commissions: Array.isArray(body?.commissions) ? body.commissions : [] }
  },

  /**
   * `POST /commissions/{commissionId}/append` — deliver a follow-up or open a round.
   * The request carries no session id and the response data is `{}`; the
   * receiver resolves the commission session from the commission id and reports the
   * round via `commission.reported` / `POST /commissions/{commissionId}/report`.
   */
  async append(peer, commissionId, body, auth) {
    return await serverRequest(peer, {
      method: 'POST',
      route: `/commissions/${encodeURIComponent(String(commissionId))}/append`,
      body,
      auth,
    })
  },

  /** `POST /commissions/{commissionId}/resume` — wake or restore the agent. */
  async resume(peer, commissionId, body, auth) {
    return await serverRequest(peer, {
      method: 'POST',
      route: `/commissions/${encodeURIComponent(String(commissionId))}/resume`,
      body,
      auth,
    })
  },

  /**
   * `POST /commissions/{commissionId}/report` — the receiving node reports one round.
   * The body carries `{round, status, summary, artifacts, truncated?}` and no
   * session id; the response data is `{}`. The Guild Server records the round and emits
   * `commission.reported` to the initiating node.
   */
  async report(peer, commissionId, body, auth) {
    return await serverRequest(peer, {
      method: 'POST',
      route: `/commissions/${encodeURIComponent(String(commissionId))}/report`,
      body,
      auth,
    })
  },
})
