/**
 * Guild Server transport and tool hardening tests.
 *
 * These cover bounded SSE/error responses, SSE idle liveness under a slow
 * drip, publish/report race consistency, dead bus removal, and report
 * outcome validation. Every network peer is a local `node:http` server.
 */
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { guildServerClient } from '../lib/guild-server/client.js'
import { publish } from '../lib/guild-server/tools/publish.js'
import { report } from '../lib/guild-server/tools/report.js'
import { cache as cacheModule } from '../lib/runtime/cache.js'
import { records } from '../lib/shared/records.js'
import { RemoteNodeError } from '../lib/shared/protocol.js'

const { privateKey } = generateKeyPairSync('ed25519')
const testAuth = { nodeId: 'test-node', privateKey }

async function listen(handler) {
  const server = createServer(handler)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return { server, port: server.address().port }
}

async function stopServer(server) {
  server.closeAllConnections?.()
  await new Promise(resolve => server.close(resolve))
}

function eventNode(port, overrides = {}) {
  return {
    id: 'hub',
    name: 'Hub',
    url: `http://127.0.0.1:${port}`,
    path: '/guild-remote/v1',
    timeoutMs: 2000,
    idleTimeoutMs: 5000,
    ...overrides,
  }
}

async function withTimeout(promise, ms = 3000) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

test('non-2xx event-stream error bodies are capped at 1 MiB with the HTTP status class', async t => {
  let timer
  let markClosed
  const closed = new Promise(resolve => { markClosed = resolve })
  const { server, port } = await listen((_req, res) => {
    res.writeHead(500, { 'content-type': 'text/plain' })
    const chunk = Buffer.alloc(128 * 1024, 0x61)
    timer = setInterval(() => {
      if (res.destroyed) {
        clearInterval(timer)
        return
      }
      res.write(chunk)
    }, 1)
    res.on('close', () => {
      clearInterval(timer)
      markClosed()
    })
    res.on('error', () => {})
  })
  t.after(async () => {
    clearInterval(timer)
    await stopServer(server)
  })

  await assert.rejects(
    () => withTimeout(guildServerClient.connectEvents(eventNode(port), { auth: testAuth })),
    error => {
      assert.ok(error instanceof RemoteNodeError)
      assert.equal(error.code, 'server', 'HTTP 500 keeps its retry class instead of becoming a malformed-stream stop')
      assert.match(error.message, /错误响应体（HTTP 500）超过 1048576 字节/u)
      return true
    },
  )
  await withTimeout(closed, 2000)
})

test('an unterminated SSE frame is aborted once its buffer exceeds 1 MiB', async t => {
  let timer
  let markClosed
  const closed = new Promise(resolve => { markClosed = resolve })
  const chunk = 'x'.repeat(128 * 1024)
  const { server, port } = await listen((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    timer = setInterval(() => {
      if (res.destroyed) {
        clearInterval(timer)
        return
      }
      res.write(chunk)
    }, 1)
    res.on('close', () => {
      clearInterval(timer)
      markClosed()
    })
    res.on('error', () => {})
  })
  t.after(async () => {
    clearInterval(timer)
    await stopServer(server)
  })

  await assert.rejects(
    () => withTimeout(guildServerClient.connectEvents(eventNode(port), { auth: testAuth })),
    error => {
      assert.ok(error instanceof RemoteNodeError)
      assert.equal(error.code, 'request')
      assert.match(error.message, /事件流单帧超过 1048576 字节/u)
      return true
    },
  )
  await withTimeout(closed, 2000)
})

test('slow drip without a complete SSE event does not extend the idle timeout', async t => {
  let timer
  let markClosed
  const closed = new Promise(resolve => { markClosed = resolve })
  const { server, port } = await listen((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    res.write('event: ready\ndata: {"node":{"id":"hub","name":"Hub"},"description":"hub"}\n\n')
    timer = setInterval(() => {
      if (res.destroyed) {
        clearInterval(timer)
        return
      }
      res.write('x')
    }, 10)
    res.on('close', () => {
      clearInterval(timer)
      markClosed()
    })
    res.on('error', () => {})
  })
  t.after(async () => {
    clearInterval(timer)
    await stopServer(server)
  })

  const started = Date.now()
  let ready = 0
  await assert.rejects(
    () => withTimeout(guildServerClient.connectEvents(eventNode(port, { idleTimeoutMs: 150 }), {
      auth: testAuth,
      onReady: () => { ready += 1 },
    })),
    error => {
      assert.ok(error instanceof RemoteNodeError)
      assert.equal(error.code, 'timeout')
      assert.match(error.message, /没有收到完整事件/u)
      return true
    },
  )
  const elapsed = Date.now() - started
  assert.equal(ready, 1, 'the initial ready event is still dispatched')
  assert.ok(elapsed >= 100, `idle timeout did not fire immediately (${elapsed}ms)`)
  assert.ok(elapsed < 1500, `idle timeout fired after ${elapsed}ms despite the slow drip`)
  await withTimeout(closed, 2000)
})

test('heartbeat comments keep the SSE stream alive and real events still dispatch', async t => {
  let timer
  let markClosed
  const closed = new Promise(resolve => { markClosed = resolve })
  const { server, port } = await listen((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    res.write('event: ready\ndata: {"node":{"id":"hub","name":"Hub"},"description":"hub"}\n\n')
    let ticks = 0
    timer = setInterval(() => {
      ticks += 1
      if (res.destroyed) {
        clearInterval(timer)
        return
      }
      if (ticks <= 4) {
        res.write(': keepalive\n\n')
      } else if (ticks === 5) {
        res.write('event: commission.reported\ndata: {"type":"commission.reported","commissionId":"q-1","round":1,"status":"completed"}\n\n')
      } else if (ticks === 6) {
        clearInterval(timer)
        res.end()
      }
    }, 40)
    res.on('close', () => {
      clearInterval(timer)
      markClosed()
    })
    res.on('error', () => {})
  })
  t.after(async () => {
    clearInterval(timer)
    await stopServer(server)
  })

  const events = []
  let comments = 0
  let ready = 0
  await withTimeout(guildServerClient.connectEvents(eventNode(port, { idleTimeoutMs: 120 }), {
    auth: testAuth,
    onReady: () => { ready += 1 },
    onEvent: (name, payload) => events.push({ name, payload }),
    onComment: () => { comments += 1 },
  }), 4000)
  assert.equal(ready, 1)
  assert.ok(comments >= 4, `expected heartbeat comments, got ${comments}`)
  assert.equal(events.length, 1)
  assert.equal(events[0].name, 'commission.reported')
  assert.equal(events[0].payload.commissionId, 'q-1')
  await withTimeout(closed, 2000)
})

test('publish returns the cached completed state and report extra when a report races the registration', async t => {
  const publishBodies = []
  const { server, port } = await listen(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://hub.local')
    const respond = (status, payload) => {
      const text = JSON.stringify(payload)
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
      res.end(text)
    }
    const body = await readBody(req)
    if (req.method === 'POST' && url.pathname === '/guild-remote/v1/commissions/publish') {
      publishBodies.push(JSON.parse(body.toString('utf8')))
      respond(201, {
        code: '',
        error: null,
        traceId: null,
        data: { commissionId: 'q-race-1', duplicate: false, notes: [] },
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/guild-remote/v1/commissions') {
      respond(200, {
        code: '',
        error: null,
        traceId: null,
        data: {
          commissions: [{
            commissionId: 'q-race-1',
            status: 'in_progress',
            round: 1,
            group: 'primary-group',
            access: '750',
          }],
        },
      })
      return
    }
    respond(404, { code: 'not-found', error: 'unknown route', traceId: null })
  })
  t.after(async () => { await stopServer(server) })

  const realCache = cacheModule.createCommissionCache()
  const cache = {
    ensureClient: async () => {},
    add(record) {
      const added = realCache.add(record)
      // Simulate the server's commission.reported event landing right after
      // `cache.add` and before publish builds its result snapshot.
      const current = realCache.get(record.id)
      realCache.patch(record.id, {
        status: records.RECORD_STATUS.Completed,
        outcome: 'completed',
        round: 1,
        summary: '远端已回报',
        reportedAt: Date.now(),
        extra: {
          ...(current.extra ?? {}),
          report: { round: 1, result: '远端结果文本' },
        },
      })
      return added
    },
    patch: (id, changes) => realCache.patch(id, changes),
    get: id => realCache.get(id),
  }
  const delivered = []
  const commissionJobs = {
    start() {
      return { jobId: 'job-race-1', delivery: 'job' }
    },
    deliver(commissionId, outcome, round) {
      delivered.push({ commissionId, outcome, round })
      return 'job-race-1'
    },
    fail() {},
  }
  const identity = {
    nodeId: 'linux',
    privateKey,
    publicKeyBase64: 'test-public-key',
    fingerprint: 'test-fingerprint',
  }
  const runtime = {
    settings: {
      receiver: { nodeId: 'linux', nodeName: '开发机', description: '' },
      reportDelivery: 'auto',
    },
    cache,
    nodes: { auth: () => identity },
    sessions: { sessionTitleOf: async () => '标题' },
    permissions: { confirmPublishCommission: async () => ({ ok: true }) },
    commissionJobs,
    inbox: { ensure() {}, reconcile: async () => {} },
    implementation: 'server',
  }
  const exec = {
    agent: { session: { id: 'C1' } },
    callId: 'call-1',
  }
  const peer = {
    id: 'hub',
    name: 'Hub',
    url: `http://127.0.0.1:${port}`,
    path: '/guild-remote/v1',
    timeoutMs: 2000,
  }
  const workspace = {
    id: 'w-video',
    title: 'video',
    path: '/ws/video',
    routingId: 'N1/w-video',
  }

  const published = await publish.publishServerCommission({
    runtime,
    args: { workspace: 'hub/N1/w-video', commission: '实现竞态', title: '竞态', routingReason: '测试目标', routingSource: 'model_inferred' },
    exec,
    target: { peer, workspace },
  })
  assert.equal(publishBodies.length, 1)

  const commission = published.result.commission
  const cached = realCache.get('q-race-1')
  assert.equal(cached.status, 'completed')
  assert.equal(cached.extra.report.result, '远端结果文本')
  assert.equal(commission.status, 'completed', 'the returned snapshot does not claim in_progress')
  assert.equal(commission.round, cached.round)
  assert.deepEqual(commission.extra, cached.extra, 'returned extra includes the raced report')
  assert.equal(commission.extra.report.result, '远端结果文本')

  const block = JSON.parse(published.pendingBlock.text)
  assert.equal(block.kind, 'guild.commission')
  assert.equal(block.round, 1)
  assert.equal(block.extra.report.result, '远端结果文本')

  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].commissionId, 'q-race-1')
  assert.equal(delivered[0].outcome.status, 'completed')
  assert.equal(delivered[0].outcome.result, '远端结果文本')
})

test('guild-server report no longer references the unused event bus', async () => {
  const source = await readFile(new URL('../lib/guild-server/tools/report.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /\bbus\b/u)
})

test('guild-server report rejects unknown report outcomes', async () => {
  const record = {
    id: 'q-outcome',
    status: records.RECORD_STATUS.InProgress,
    round: 1,
    extra: { remote: { role: 'agent', node: 'hub', nodeName: 'Hub', guild: { nodeId: 'hub' } } },
  }
  const runtime = {
    settings: {},
    cache: {},
    workingDirectory: undefined,
    attachments: undefined,
    fs: undefined,
    nodes: {},
  }
  const exec = { agent: { session: { id: 'A1' } }, callId: 'call-1' }
  for (const outcome of ['bogus', 'Completed', '', 1, null]) {
    await assert.rejects(
      () => report.reportServerCommission({ runtime, record, args: { summary: 'x', outcome }, exec }),
      error => {
        assert.match(error.message, /outcome/u)
        assert.match(error.message, /ask.*accepted.*declined.*completed/u)
        return true
      },
    )
  }
})
