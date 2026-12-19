/**
 * Direct implementation blob transport.
 *
 * The p2p receiver exposes `POST /commissions/{commissionId}/blobs` and
 * `GET /commissions/{commissionId}/blobs/{digest}` for raw file bytes.
 * Stdlib HTTP streaming only: the shared client keeps the request transport,
 * while this module owns the direct blob routes and their digest
 * checks. Auth, TLS, timeouts, and typed errors use the direct
 * implementation's peer wording.
 * @module dsh-session-guild/lib/p2p/blob-transfer
 */

import { createHash } from 'node:crypto'
import { createWriteStream, readFileSync } from 'node:fs'
import { rename, unlink } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { keys } from '../shared/keys.js'
import { RemoteNodeError } from '../shared/protocol.js'
import { endpoints } from './endpoints.js'
import { common } from '../shared/common.js'

/**
 * @typedef {import('node:crypto').KeyObject} KeyObject
 * @typedef {import('../../types/domain.js').AuthIdentity & { privateKey?: KeyObject }} BlobAuth
 * @typedef {import('../../types/domain.js').RemoteNode & { id?: string, name?: string, url: string, path?: string, paths?: Record<string, string>, insecure?: boolean, caFile?: string, timeoutMs?: number }} BlobPeer
 * @typedef {AsyncIterable<Uint8Array> & { destroy?: () => void }} BlobSource
 * @typedef {{ digest: string, bytes: number }} UploadResult
 * @typedef {{ digest: string, bytes: number, path: string }} DownloadResult
 * @typedef {{
 *   source: BlobSource,
 *   commissionId: string,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   auth?: BlobAuth,
 * }} UploadOptions
 * @typedef {{
 *   commissionId: string,
 *   digest: string,
 *   target: string,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   auth?: BlobAuth,
 *   maxBytes?: number,
 * }} DownloadOptions
 */

/**
 * Per-peer CA cache: the file is read once per process.
 * @type {Map<string, Buffer>}
 */
const caCache = new Map()

/**
 * Human label used in every error message.
 * @param {{ name?: string, id?: string }} peer
 * @returns {string}
 */
function peerLabel(peer) {
  return `远端节点「${peer?.name ?? peer?.id ?? '?'}」`
}

/**
 * Root URL of a peer (endpoint paths carry their own absolute route).
 * @param {BlobPeer} peer
 * @returns {string}
 */
function peerBase(peer) {
  return String(peer.url).replace(/\/+$/u, '')
}

/**
 * Absolute URL for one receiver route.
 * @param {BlobPeer} peer
 * @param {string} route
 * @returns {string}
 */
function peerUrl(peer, route) {
  return `${peerBase(peer)}${route.startsWith('/') ? route : `/${route}`}`
}

/**
 * TLS options for one peer, reading a configured CA once.
 * @param {BlobPeer} peer
 * @returns {{ rejectUnauthorized: boolean, ca?: Buffer }}
 */
function tlsOptions(peer) {
  const options = { rejectUnauthorized: peer.insecure !== true }
  if (typeof peer.caFile === 'string' && peer.caFile !== '') {
    let ca = caCache.get(peer.caFile)
    if (ca === undefined) {
      try {
        ca = readFileSync(peer.caFile)
      } catch (error) {
        throw new RemoteNodeError(
          `${peerLabel(peer)} 无法读取 caFile ${peer.caFile}: ${common.errorText(error)}`,
          { code: 'not-configured', peer: peer.id, url: peer.url, cause: error },
        )
      }
      caCache.set(peer.caFile, ca)
    }
    options.ca = ca
  }
  return options
}

/**
 * Whether a parsed body is the guild-server envelope
 * `{code, error, traceId, data}`.
 * @param {unknown} payload - parsed JSON body.
 * @returns {payload is Record<string, unknown>} true for an envelope object.
 */
function isEnvelope(payload) {
  return payload !== null
    && typeof payload === 'object'
    && !Array.isArray(payload)
    && typeof /** @type {Record<string, unknown>} */ (payload).code === 'string'
}

/**
 * Map an HTTP status to the plugin's retry taxonomy (unchanged semantics).
 * @param {number} status
 * @returns {import('../../types/domain.js').RemoteErrorCode}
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
 * @param {BlobPeer} peer - target peer.
 * @param {number} status - HTTP status.
 * @param {unknown} body - raw text or parsed body.
 * @returns {RemoteNodeError}
 */
function httpError(peer, status, body) {
  const text = typeof body === 'string' ? body : ''
  const payload = typeof body === 'string' ? common.parseJsonText(body) : body
  const wire = isEnvelope(payload)
  const objectPayload = payload !== null && typeof payload === 'object'
    ? /** @type {Record<string, unknown>} */ (payload)
    : undefined
  const wireCode = wire && objectPayload.code !== '' ? String(objectPayload.code) : undefined
  const traceId = wire && typeof objectPayload.traceId === 'string' && objectPayload.traceId !== ''
    ? objectPayload.traceId
    : undefined
  const code = clientCodeOfStatus(status)
  const detail = typeof objectPayload?.error === 'string' && objectPayload.error.trim() !== ''
    ? objectPayload.error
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
 * Map a socket error to a typed remote error.
 * @param {BlobPeer} peer
 * @param {unknown} error
 * @returns {RemoteNodeError}
 */
function networkError(peer, error) {
  if (error instanceof RemoteNodeError) return error
  const detail = /** @type {{ code?: unknown, message?: unknown } | undefined} */ (error)
  const cause = detail?.code ?? detail?.message ?? String(error)
  return new RemoteNodeError(
    `${peerLabel(peer)} 无法连接 ${peerBase(peer)}（${String(cause)}）。`
    + '检查远端 DSH 是否在运行、地址/端口是否正确、receiver.enabled 是否开启，以及防火墙/网段是否可达。',
    { code: 'unreachable', peer: peer.id, url: peer.url, cause: error },
  )
}

/**
 * TypeError from `new URL` or a bad base.
 * @param {BlobPeer} peer
 * @param {unknown} error
 * @returns {RemoteNodeError}
 */
function addressError(peer, error) {
  return new RemoteNodeError(
    `${peerLabel(peer)} 的地址不可用（${common.errorText(error)}）；检查 remote[].url 与 remote[].path`,
    { code: 'not-configured', peer: peer.id, url: peer.url, cause: error },
  )
}

/**
 * Headers that identify THIS peer on an outbound call. The peer looks up this
 * peer's public key and verifies the single signed token; no secret and no
 * per-peer credential is sent.
 * @param {BlobPeer} peer - target peer (for error text).
 * @param {BlobAuth | undefined} auth - this peer's identity.
 * @param {string} method
 * @param {string} path
 * @param {string} body
 * @returns {Record<string, string>} `X-Guild-Node` + `X-Guild-Auth` + `X-Guild-Signature`.
 */
function authHeaders(peer, auth, method, path, body) {
  const nodeId = typeof auth?.nodeId === 'string' ? auth.nodeId.trim() : ''
  if (nodeId === '') {
    throw new RemoteNodeError(
      `${peerLabel(peer)} 出站身份未配置：设置本机 receiver.nodeId`,
      { code: 'not-configured', peer: peer.id, url: peer.url },
    )
  }
  if (auth?.privateKey === undefined) {
    throw new RemoteNodeError(
      `${peerLabel(peer)} 出站签名身份未加载：检查 receiver.privateKeyFile`,
      { code: 'not-configured', peer: peer.id, url: peer.url },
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
 * Collect a small JSON blob response with a hard cap.
 * @param {BlobPeer} peer
 * @param {import('node:http').IncomingMessage} response
 * @param {number} limit
 * @returns {Promise<Record<string, unknown>>}
 */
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
          `${peerLabel(peer)} 的 blob 响应不是 JSON（${common.errorText(error)}）`,
          { code: 'protocol', peer: peer.id, url: peer.url, cause: error },
        ))
      }
    })
  })
}

/**
 * Wait until a backpressured request drains, or until the request closes,
 * errors, or the upload stops. All listeners are removed when the wait ends so
 * a timed-out or cancelled upload cannot leave a pending `once` listener.
 * @param {import('node:http').ClientRequest} request - request being written.
 * @param {AbortSignal} stopSignal - aborted by finish() for any outcome.
 * @returns {Promise<boolean>} true when writing may resume, false when stopped.
 */
function waitForDrain(request, stopSignal) {
  if (stopSignal.aborted || request.destroyed || request.writableEnded) return Promise.resolve(false)
  return new Promise(resolve => {
    let done = false
    const settle = value => {
      if (done) return
      done = true
      request.off('drain', onDrain)
      request.off('close', onStop)
      request.off('error', onStop)
      stopSignal.removeEventListener('abort', onStop)
      resolve(value)
    }
    const onDrain = () => settle(true)
    const onStop = () => settle(false)
    request.on('drain', onDrain)
    request.on('close', onStop)
    request.on('error', onStop)
    stopSignal.addEventListener('abort', onStop, { once: true })
  })
}

/**
 * Upload one file stream to a peer. The digest is computed from the bytes on
 * this side and checked against the digest the peer computed; a mismatch means
 * a proxy or a broken peer altered the content.
 *
 * The request is signed with an empty body: X-Guild-Auth carries that body's
 * hash and the timestamp, X-Guild-Signature covers node.auth, and the uploaded
 * content hash travels in the response.
 * The peer authenticates before consuming this body, so an unauthenticated
 * caller cannot make it buffer an upload.
 * @param {BlobPeer} peer - normalized peer config.
 * @param {UploadOptions} options
 * @returns {Promise<{ digest: string, bytes: number }>}
 */
async function uploadBlob(peer, { source, commissionId, signal, timeoutMs, auth }) {
  const commission = String(commissionId ?? '')
  if (commission === '') {
    throw new RemoteNodeError(
      `${peerLabel(peer)} 的 blob 上传缺少 commissionId`,
      { code: 'not-configured', peer: peer.id, url: peer.url },
    )
  }
  let url
  try {
    url = new URL(peerUrl(peer, endpoints.clientRoute(peer, 'blobUpload', { commissionId: commission })))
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
    /** @type {NodeJS.Timeout | undefined} */
    let timer
    /** @type {AsyncIterator<Uint8Array> | undefined} */
    let iterator
    let sourceClosed = false
    let sourceDone = false
    const stop = new AbortController()
    const closeSource = () => {
      if (sourceClosed || sourceDone) return
      sourceClosed = true
      if (typeof source?.destroy === 'function') {
        try {
          source.destroy()
        } catch {
          // The source is already being abandoned.
        }
      }
      if (typeof iterator?.return === 'function') {
        try {
          const pending = iterator.return()
          if (pending !== undefined && pending !== null) {
            Promise.resolve(pending).catch(() => {})
          }
        } catch {
          // Closing a failed source is best effort.
        }
      }
    }
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      stop.abort()
      if (error !== undefined) {
        request?.destroy()
        closeSource()
        reject(error)
        return
      }
      if (!sourceDone) closeSource()
      if (request !== undefined && !request.writableEnded) request.destroy()
      resolve(value)
    }
    const onAbort = () => {
      request?.destroy()
      finish(new RemoteNodeError(`${peerLabel(peer)} 的文件上传已取消`, { code: 'request', peer: peer.id, url: peer.url }))
    }
    /** @type {import('node:http').ClientRequest | undefined} */
    let request
    try {
      iterator = source[Symbol.asyncIterator]()
      request = transport.request(url, { method: 'POST', headers, ...options }, async response => {
        const status = response.statusCode ?? 0
        try {
          const payload = await readJsonResponse(peer, response, 1024 * 1024)
          if (status < 200 || status >= 300) {
            finish(httpError(peer, status, JSON.stringify(payload)))
            return
          }
          const digest = typeof payload?.digest === 'string' ? payload.digest : ''
          const bytes = Number(payload?.bytes)
          if (!common.isDigest(digest) || !Number.isSafeInteger(bytes) || bytes < 0) {
            finish(new RemoteNodeError(`${peerLabel(peer)} 的 blob 响应缺少有效 digest/bytes`, { code: 'protocol', peer: peer.id, url: peer.url }))
            return
          }
          const expected = `sha256:${hasher.digest('hex')}`
          if (digest !== expected || bytes !== uploaded) {
            finish(new RemoteNodeError(
              `${peerLabel(peer)} 收到的文件校验不一致（本地 ${expected}/${uploaded} B，节点 ${digest}/${bytes} B）`,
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
          `${peerLabel(peer)} 文件上传超时（${limit}ms）。检查网络与节点负载，必要时调大 receiver.fileTimeoutMs。`,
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
      finish(networkError(peer, error))
      return
    }

    async function writeSource() {
      try {
        for (;;) {
          if (settled || request.destroyed) return
          const next = await iterator.next()
          if (settled || request.destroyed) return
          if (next.done) {
            sourceDone = true
            break
          }
          signal?.throwIfAborted()
          const buffer = Buffer.from(next.value)
          if (settled || request.destroyed) return
          hasher.update(buffer)
          uploaded += buffer.byteLength
          if (!request.write(buffer)) {
            const drained = await waitForDrain(request, stop.signal)
            if (!drained) return
          }
        }
        if (settled || request.destroyed) return
        request.end()
      } catch (error) {
        finish(error instanceof RemoteNodeError ? error : networkError(peer, error))
      } finally {
        if (!sourceDone && (settled || request.destroyed)) closeSource()
      }
    }
  })
}

/**
 * Download one stored file to a local path, verifying its digest while it is
 * written. The file appears only after the digest matches.
 * @param {BlobPeer} peer - normalized peer config.
 * @param {DownloadOptions} options
 * @returns {Promise<{ digest: string, bytes: number, path: string }>}
 */
async function downloadBlobToFile(peer, { commissionId, digest, target, signal, timeoutMs, auth, maxBytes }) {
  const commission = String(commissionId ?? '')
  if (commission === '') {
    throw new RemoteNodeError(
      `${peerLabel(peer)} 的 blob 下载缺少 commissionId`,
      { code: 'not-configured', peer: peer.id, url: peer.url },
    )
  }
  let url
  try {
    // The digest uses `:` and lowercase hex only; encoding it would change the
    // path the receiver matches.
    url = new URL(peerUrl(peer, endpoints.clientRoute(peer, 'blobDownload', { commissionId: commission, digest })))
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
    /** @type {NodeJS.Timeout | undefined} */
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
    /** @type {import('node:http').ClientRequest | undefined} */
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
            finish(new RemoteNodeError(`${peerLabel(peer)} 的文件无法写入 ${target}: ${common.errorText(error)}`, { code: 'request', peer: peer.id, url: peer.url, cause: error }))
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
          `${peerLabel(peer)} 文件下载超时（${limit}ms）。检查网络与节点负载，必要时调大 receiver.fileTimeoutMs。`,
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

/** Public helpers for the direct blob routes. */
export const blobTransfer = Object.freeze({
  uploadBlob,
  downloadBlobToFile,
})
