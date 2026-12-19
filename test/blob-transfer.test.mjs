/**
 * Direct p2p blob upload regression tests.
 *
 * A peer that stops reading the request body creates real HTTP backpressure.
 * Timeout and cancellation must finish the upload, wake the blocked writer,
 * close the source iterator/stream, and close the request socket without
 * leaving a pending drain wait behind.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { blobTransfer } from '../lib/p2p/blob-transfer.js'
import { keys } from '../lib/shared/keys.js'

const COMMISSION_ID = 'q-blob'

/** Key material for the outbound signed request. */
async function authFixture(t) {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-blob-transfer-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const identity = keys.loadOrCreateIdentity({ file: join(tmp, 'linux.pem') })
  return {
    auth: {
      mode: 'ed25519',
      nodeId: 'linux',
      privateKey: identity.privateKey,
      fingerprint: identity.fingerprint,
      publicKey: identity.publicKeyBase64,
    },
  }
}

function peerFor(port, overrides = {}) {
  return {
    id: 'win',
    name: '渲染机',
    url: `http://127.0.0.1:${port}`,
    path: '/guild/v1',
    timeoutMs: 5000,
    ...overrides,
  }
}

/** Local HTTP server with socket/request counters and cleanup. */
async function listen(t, handler) {
  const sockets = new Set()
  let opened = 0
  let closed = 0
  let requests = 0
  let markRequest
  const pausedRequests = []
  const requestReceived = new Promise(resolve => { markRequest = resolve })
  const server = createServer((req, res) => {
    requests += 1
    markRequest()
    pausedRequests.push(req)
    handler(req, res)
  })
  server.on('connection', socket => {
    opened += 1
    sockets.add(socket)
    socket.on('close', () => {
      closed += 1
      sockets.delete(socket)
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
  })
  return {
    port: server.address().port,
    requestReceived,
    release() {
      for (const req of pausedRequests) {
        try {
          req.resume()
        } catch {
          // Already closed.
        }
      }
    },
    stats: {
      get requests() { return requests },
      get opened() { return opened },
      get closed() { return closed },
      get sockets() { return sockets.size },
    },
  }
}

async function waitUntil(check, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (check()) return true
    if (Date.now() >= deadline) return false
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/**
 * Observable async source that keeps yielding the same large chunk. One chunk
 * already exceeds the request's writable high-water mark, so the writer parks
 * waiting for `drain`; the server never reads the body, so `drain` never comes.
 */
function backpressureSource(chunkBytes = 32 * 1024 * 1024) {
  const chunk = Buffer.alloc(chunkBytes, 0x61)
  const stats = { next: 0, returns: 0, destroys: 0, destroyed: false }
  const iterator = {
    async next() {
      stats.next += 1
      return { done: false, value: chunk }
    },
    async return() {
      stats.returns += 1
      return { done: true, value: undefined }
    },
  }
  const source = {
    [Symbol.asyncIterator]() {
      return iterator
    },
    destroy() {
      stats.destroys += 1
      stats.destroyed = true
    },
  }
  return { source, stats }
}

/** A server that accepts headers but never reads the body or responds. */
function stallHandler(req) {
  req.pause()
  req.on('error', () => {})
}

test('uploadBlob timeout during drain backpressure rejects, closes source and request', async t => {
  const { auth } = await authFixture(t)
  const sink = await listen(t, stallHandler)
  const { source, stats } = backpressureSource()
  const started = Date.now()

  await assert.rejects(
    () => blobTransfer.uploadBlob(peerFor(sink.port), {
      source,
      commissionId: COMMISSION_ID,
      timeoutMs: 400,
      auth,
    }),
    error => {
      assert.equal(error.code, 'timeout')
      assert.match(error.message, /超时/)
      return true
    },
  )

  assert.ok(Date.now() - started < 2000, 'timeout rejects promptly instead of hanging')
  assert.equal(stats.destroyed, true, 'source exposes destroy and it was called')
  assert.equal(stats.destroys, 1)
  assert.equal(stats.returns, 1, 'source async iterator return() was called')

  assert.equal(sink.stats.requests, 1)
  sink.release()
  assert.equal(await waitUntil(() => sink.stats.closed >= 1 && sink.stats.sockets === 0), true)
  assert.equal(sink.stats.requests, 1)
  assert.equal(sink.stats.closed, 1)
})

test('uploadBlob abort during drain backpressure rejects with request and closes source', async t => {
  const { auth } = await authFixture(t)
  const sink = await listen(t, stallHandler)
  const { source, stats } = backpressureSource()
  const controller = new AbortController()

  const upload = blobTransfer.uploadBlob(peerFor(sink.port), {
    source,
    commissionId: COMMISSION_ID,
    signal: controller.signal,
    timeoutMs: 5000,
    auth,
  })
  const rejected = assert.rejects(upload, error => {
    assert.equal(error.code, 'request')
    assert.match(error.message, /已取消/)
    return true
  })

  await sink.requestReceived
  await new Promise(resolve => setTimeout(resolve, 20))
  controller.abort()
  await rejected

  assert.equal(stats.destroyed, true)
  assert.equal(stats.destroys, 1)
  assert.equal(stats.returns, 1)

  sink.release()
  assert.equal(await waitUntil(() => sink.stats.closed >= 1 && sink.stats.sockets === 0), true)
  assert.equal(sink.stats.closed, 1)
})

test('uploadBlob small upload still sends the body and validates digest/bytes', async t => {
  const { auth } = await authFixture(t)
  const chunks = [Buffer.from('hello '), Buffer.from('blob')]
  const expected = Buffer.concat(chunks)
  const expectedDigest = `sha256:${createHash('sha256').update(expected).digest('hex')}`
  let received = Buffer.alloc(0)
  let pathSeen

  const server = await listen(t, (req, res) => {
    pathSeen = req.url
    const parts = []
    req.on('data', chunk => parts.push(chunk))
    req.on('end', () => {
      received = Buffer.concat(parts)
      const payload = JSON.stringify({
        digest: `sha256:${createHash('sha256').update(received).digest('hex')}`,
        bytes: received.length,
      })
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        connection: 'close',
      })
      res.end(payload)
    })
  })

  const result = await blobTransfer.uploadBlob(peerFor(server.port), {
    source: Readable.from(chunks),
    commissionId: COMMISSION_ID,
    timeoutMs: 2000,
    auth,
  })

  assert.deepEqual(result, { digest: expectedDigest, bytes: expected.length })
  assert.deepEqual(received, expected)
  assert.equal(pathSeen, `/guild/v1/commissions/${COMMISSION_ID}/blobs`)
  assert.equal(server.stats.requests, 1)
  assert.equal(await waitUntil(() => server.stats.closed >= 1 && server.stats.sockets === 0), true)
})
