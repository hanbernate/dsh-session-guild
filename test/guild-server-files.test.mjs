/**
 * Guild-server attachment and workspace registration tests.
 *
 * Every test uses a local `node:http` hub: no public network, no real DSH
 * process. The plugin instances are the same `apply()` composition the tools
 * use, so the tests exercise the signed wire path, the blob store and the
 * agent/client session staging instead of mocking them.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { keys } from '../lib/shared/keys.js'
import { guildServerClient } from '../lib/guild-server/client.js'

const TEST_ROUTING = { reason: '测试目标：远端具备所需资源', source: 'model_inferred' }

const PRESET_SPECS = {
  'read-only': { sandbox: 'read-only', approval: 'ask' },
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
}

const sha256 = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`
const guildFileRef = (digest, name, bytes) => ({
  name,
  bytes,
  sha256: digest,
  location: { protocol: 'guild-server', extra: { digest } },
})

function makeSession(id, cwd) {
  return {
    id,
    header: { cwd },
    preset: undefined,
    title: undefined,
    messages: [],
    deriveMessages() {
      return this.messages
    },
  }
}

function makeJobs() {
  const records = new Map()
  let seq = 0
  return {
    start(spec) {
      const id = `guild-commission-${++seq}`
      const hooks = spec.run({ id, append() {}, updateProgress() {} })
      const record = { id, spec, hooks, status: 'running' }
      hooks.done.then(outcome => { record.status = outcome.status }, () => { record.status = 'failed' })
      records.set(id, record)
      return id
    },
    get(id) {
      return records.get(id)
    },
    settled(id) {
      return records.get(id).hooks.done
    },
    kill(id, reason) {
      records.get(id).hooks.cancel(reason)
    },
  }
}

function makeCtx(services) {
  const tools = new Map()
  const ctx = {
    get: name => name === 'tools' ? ctx.tools : services[name],
    tools: {
      register(definition) {
        // This suite drives the guild-server module; the tool `implementation`
        // defaults to local, so every call names the module under test.
        tools.set(definition.name, definition.name !== 'guild_publish_commission' ? definition : {
          ...definition,
          execute: (args, exec) => definition.execute({
            implementation: 'guild-server',
            routingReason: TEST_ROUTING.reason,
            routingSource: TEST_ROUTING.source,
            ...args,
          }, exec),
        })
        return () => { tools.delete(definition.name) }
      },
    },
    effect(callback) {
      const cleanup = callback()
      if (typeof cleanup === 'function') services.cleanups.push(cleanup)
    },
    inject(deps, callback) {
      if (deps.every(name => services[name] !== undefined)) return callback(ctx)
      return undefined
    },
    on() {
      return () => {}
    },
    logger: { info() {}, warn() {} },
  }
  return { ctx, tools }
}

function makeFixture({ config, workspaces, initialSessions = [], timeline = [], onStage } = {}) {
  const sessions = new Map()
  const agents = new Map()
  for (const [id, cwd] of initialSessions) {
    const session = makeSession(id, cwd)
    sessions.set(id, session)
    agents.set(id, { session })
  }
  const prompts = []
  const created = []
  const stagedFiles = []
  const cleanups = []
  let seq = 0

  const presets = {
    current: session => session.preset ?? 'read-only',
    resolve: name => PRESET_SPECS[name],
    catalog: () => ({
      options: Object.keys(PRESET_SPECS).map(value => ({ value, name: value })),
      defaultOptions: Object.keys(PRESET_SPECS).map(value => ({ value, name: value })),
      defaultPreset: 'read-only',
    }),
    set: (session, name) => { session.preset = name },
  }

  const controller = {
    async create(request) {
      const workspace = workspaces.find(item => item.id === request.workspaceId)
      const id = `R${++seq}`
      const session = makeSession(id, workspace?.path ?? '/ws/unknown')
      sessions.set(id, session)
      agents.set(id, { session })
      created.push(request)
      timeline.push('create')
      return { sessionId: id }
    },
    async prompt(request) {
      const session = sessions.get(request.sessionId)
      if (session === undefined) throw new Error(`no session ${request.sessionId}`)
      prompts.push(request)
      session.messages.push({
        role: 'user',
        content: request.content,
        source: { rpcId: request.requestId },
      })
      return { accepted: true }
    },
    cancel() {
      return { accepted: true }
    },
    async state() {
      return { running: false, active: true }
    },
  }

  const registry = {
    list: () => workspaces.map(workspace => ({ ...workspace })),
    get archivedSessionIds() {
      return []
    },
    archiveSession() {},
    unarchiveSession() {},
  }

  const services = {
    workspaceRegistry: registry,
    fileUploads: {
      async uploadStream({ data, name }) {
        const hash = createHash('sha256')
        let bytes = 0
        for await (const chunk of data) {
          bytes += chunk.length
          hash.update(chunk)
        }
        const file = { attachmentId: `sha256:${hash.digest('hex')}`, name, bytes }
        stagedFiles.push(file)
        timeline.push('stage')
        onStage?.(file)
        return { receiptId: `receipt-${stagedFiles.length}`, file }
      },
    },
    sessionController: controller,
    sessions: { get: id => sessions.get(id) },
    agents: { get: id => agents.get(id) },
    permissionPresets: presets,
    sessionTitle: {
      get: session => ({ title: session.title }),
      rename: (session, title) => {
        session.title = title
        return { title }
      },
    },
    approval: { overrideOf: () => undefined, request: async () => 'allowed-once' },
    workingDirectory: { get: session => session.header.cwd },
    sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) },
    cleanups,
    jobs: makeJobs(),
  }

  const built = makeCtx(services)
  apply(built.ctx, config)
  const exec = (sessionId = 'S1') => ({
    agent: { session: sessions.get(sessionId) },
    signal: new AbortController().signal,
    callId: 'call-1',
    rootCallId: 'call-1',
  })
  return {
    ...built,
    services,
    sessions,
    agents,
    prompts,
    created,
    stagedFiles,
    cleanups,
    workspaces,
    exec,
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

function envelope(data) {
  return { code: '', error: null, traceId: null, data }
}

function failure(code, error, traceId = 'trace-test') {
  return { code, error, traceId }
}

/**
 * One local guild-server hub. Routes not needed by a test still answer the
 * same unified envelope a real server would.
 */
function createHub({ onBlob, onBlobUpload } = {}) {
  const requests = []
  const workspaces = []
  const reports = []
  const uploads = []
  const timeline = []
  const commissions = new Map()
  let stream
  let readyCount = 0
  let blobHits = 0
  let uploadHits = 0

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://hub.local')
    const path = url.pathname
    requests.push({ method: req.method, path, headers: req.headers })
    const respond = (status, payload) => {
      const text = `${JSON.stringify(payload)}\n`
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
      res.end(text)
    }
    const ok = (data, status = 200) => respond(status, envelope(data))

    if (req.method === 'GET' && path === '/guild-remote/v1/events') {
      readyCount += 1
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      stream = res
      res.write(`event: ready\ndata: ${JSON.stringify({
        node: { id: 'guild-hub', name: '社区 Hub' },
        description: 'hub',
      })}\n\n`)
      res.on('close', () => {
        if (stream === res) stream = undefined
      })
      return
    }
    if (req.method === 'POST' && path === '/guild-remote/v1/workspaces') {
      void readBody(req).then(buffer => {
        const body = JSON.parse(buffer.toString('utf8'))
        workspaces.push({ body, headers: req.headers })
        ok({ count: body.workspaces.length })
      })
      return
    }
    if (req.method === 'POST' && path === '/guild-remote/v1/availableNodes') {
      void readBody(req).then(() => {
        ok({
          nodes: [{
            id: 'winbox',
            name: '渲染机',
            description: '渲染节点',
            groups: [],
            workspaces: [{ id: 'winbox/w-video', title: 'video' }],
          }],
        })
      })
      return
    }
    if (req.method === 'POST' && path === '/guild-remote/v1/commissions/publish') {
      void readBody(req).then(buffer => {
        const body = JSON.parse(buffer.toString('utf8'))
        const commissionId = `q-hub-${commissions.size + 1}`
        commissions.set(commissionId, {
          commissionId,
          status: 'in_progress',
          round: 1,
          group: 'primary-group',
          access: '750',
        })
        ok({ commissionId, duplicate: false, notes: [], relay: { targetNodeId: 'winbox' } }, 201)
        void body
      })
      return
    }
    if (req.method === 'POST' && path === '/guild-remote/v1/commissions') {
      void readBody(req).then(buffer => {
        const body = JSON.parse(buffer.toString('utf8'))
        const ids = Array.isArray(body.commissionIds) ? body.commissionIds : []
        ok({
          commissions: ids.map(id => commissions.get(id) ?? {
            commissionId: id,
            status: 'in_progress',
            round: 1,
          }),
        })
      })
      return
    }
    if (req.method === 'POST' && path === '/guild-remote/v1/blobs') {
      void readBody(req).then(buffer => {
        uploadHits += 1
        const digest = sha256(buffer)
        uploads.push({ digest, bytes: buffer.length, headers: req.headers, body: buffer })
        timeline.push('upload')
        const custom = onBlobUpload?.({ digest, bytes: buffer.length, hits: uploadHits })
        if (custom !== undefined) {
          respond(custom.status, custom.payload)
          return
        }
        ok({ digest, bytes: buffer.length }, 201)
      })
      return
    }
    const download = /^\/guild-remote\/v1\/commissions\/([^/]+)\/blobs\/(.+)$/u.exec(path)
    if (req.method === 'GET' && download !== null) {
      blobHits += 1
      timeline.push('download')
      const commissionId = decodeURIComponent(download[1])
      const digest = download[2]
      if (onBlob !== undefined) {
        const custom = onBlob({ commissionId, digest, hits: blobHits })
        if (custom !== undefined) {
          if (custom.stream !== undefined) {
            const bytes = custom.stream
            res.writeHead(200, {
              'content-type': 'application/octet-stream',
              'content-length': bytes.length,
              'x-guild-digest': custom.digest ?? digest,
              'x-guild-file-name': 'spec.bin',
              'content-disposition': 'attachment; filename="spec.bin"',
            })
            res.end(bytes)
            return
          }
          respond(custom.status, custom.payload)
          return
        }
      }
      respond(404, failure('not-found', `no blob ${digest}`))
      return
    }
    const report = /^\/guild-remote\/v1\/commissions\/([^/]+)\/report$/u.exec(path)
    if (req.method === 'POST' && report !== null) {
      void readBody(req).then(buffer => {
        const body = JSON.parse(buffer.toString('utf8'))
        reports.push({ commissionId: report[1], body, headers: req.headers })
        timeline.push('report')
        ok({})
      })
      return
    }
    respond(404, failure('not-found', `unknown route ${req.method} ${path}`))
  })

  return {
    requests,
    workspaces,
    reports,
    uploads,
    timeline,
    commissions,
    server,
    get readyCount() {
      return readyCount
    },
    get blobHits() {
      return blobHits
    },
    get uploadHits() {
      return uploadHits
    },
    async listen() {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      return server.address().port
    },
    sendReady() {
      if (stream === undefined) throw new Error('hub has no live event stream')
      stream.write(`event: ready\ndata: ${JSON.stringify({
        node: { id: 'guild-hub', name: '社区 Hub' },
        description: 'hub',
      })}\n\n`)
    },
    push(event) {
      if (stream === undefined) throw new Error('hub has no live event stream')
      stream.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    },
    async close() {
      stream?.end()
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

async function waitFor(check, ms = 3000) {
  const start = Date.now()
  while (!(await check()) && Date.now() - start < ms) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return await check()
}

async function withTimeout(promise, ms = 4000) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out waiting for settlement')), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function authFor(identity, nodeId) {
  return {
    mode: 'ed25519',
    nodeId,
    privateKey: identity.privateKey,
    fingerprint: identity.fingerprint,
    publicKey: identity.publicKeyBase64,
  }
}

async function sendReport(fixture, sessionId, args) {
  const session = fixture.sessions.get(sessionId)
  const tool = fixture.tools.get('guild_report')
  const value = await tool.execute(args, fixture.exec(sessionId))
  const rendered = tool.output.render(args, value)
  const content = tool.projectContent({ arguments: args }, { isError: false, value, content: rendered }) ?? rendered
  session.messages.push({
    role: 'tool',
    toolCallId: `report-${session.messages.length}`,
    content,
  })
  return value
}

async function runReport(fixture, sessionId, args) {
  const outcome = args?.outcome ?? 'completed'
  if (outcome === 'completed') {
    try {
      await sendReport(fixture, sessionId, { outcome: 'accepted', summary: '已接受本轮委托' })
    } catch (error) {
      if (!/accepted|已经回报过/u.test(String(error?.message))) throw error
    }
  }
  return sendReport(fixture, sessionId, args)
}

/** Shared teardown for one plugin fixture plus one hub. */
function cleanup(t, { fixtures = [], hub }) {
  t.after(async () => {
    for (const fixture of fixtures) {
      for (const close of fixture.cleanups) {
        try { close() } catch {}
      }
    }
    await hub?.close()
  })
}

test('every SSE ready reports the full filtered workspace set with signed headers', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-workspaces-'))
  const hub = createHub()
  const port = await hub.listen()
  const workspaces = [
    { id: 'w-a', title: 'A', path: '/ws/a' },
    { id: 'w-b', title: 'B', path: '/ws/b' },
  ]
  const fixture = makeFixture({
    config: {
      receiver: {
        enabled: true,
        nodeId: 'win',
        nodeName: '渲染机',
        privateKeyFile: join(tmp, 'win.pem'),
        ledgerFile: join(tmp, 'ledger.json'),
        blobDir: join(tmp, 'blobs'),
        tempDir: join(tmp, 'tmp-files'),
        // Only w-a and w-c are exposed; w-b and w-d must never be sent.
        allowedWorkspaces: [
          {
            id: 'w-a',
            description: 'A workspace',
            descriptionUpdatedAt: '2026-12-20T00:00:00.000Z',
          },
          { id: 'w-c', description: 'C workspace' },
        ],
      },
      guildServer: [{
        id: 'hub',
        name: 'Hub',
        url: `http://127.0.0.1:${port}`,
        path: '/guild-remote/v1',
        timeoutMs: 2000,
        reconnectMinMs: 50,
        reconnectMaxMs: 100,
      }],
    },
    workspaces,
  })
  cleanup(t, { fixtures: [fixture], hub })
  t.after(() => rm(tmp, { recursive: true, force: true }))

  assert.equal(await waitFor(() => hub.workspaces.length === 1), true, 'ready announces the workspace set')
  const first = hub.workspaces[0]
  assert.equal(first.headers['x-guild-node'], 'win')
  assert.match(first.headers['x-guild-auth'], /^[A-Z]+\..+\.[A-Za-z0-9_-]{43}\.\d+$/u)
  assert.match(first.headers['x-guild-signature'], /^[A-Za-z0-9_-]+$/u)
  assert.deepEqual(first.body, {
    workspaces: [{
      id: 'w-a',
      title: 'A',
      description: 'A workspace',
      descriptionUpdatedAt: '2026-12-20T00:00:00.000Z',
    }],
  }, 'no paths, filtered by allowedWorkspaces; descriptionUpdatedAt is reported when present')

  // A workspace change is re-reported on the next ready. The full set is
  // replaced, not merged: w-a is gone and only the newly exposed w-c is sent.
  workspaces.length = 0
  workspaces.push(
    { id: 'w-c', title: 'C', path: '/ws/c' },
    { id: 'w-d', title: 'D', path: '/ws/d' },
  )
  hub.sendReady()
  assert.equal(await waitFor(() => hub.workspaces.length === 2), true, 'a second ready reports again')
  assert.deepEqual(hub.workspaces[1].body, {
    workspaces: [{ id: 'w-c', title: 'C', description: 'C workspace' }],
  })
  assert.equal(hub.readyCount, 1, 'one stream carried both ready frames')
  assert.deepEqual(
    hub.requests.filter(request => request.path === '/guild-remote/v1/workspaces').map(request => request.method),
    ['POST', 'POST'],
  )
})

test('blob download streams to a temporary target, rejects a digest mismatch, and never retries 410', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-download-'))
  const digest = sha256(Buffer.from('attachment-bytes'))
  const bytes = Buffer.from('attachment-bytes')
  let mode = 'ok'
  let attempts = 0
  const hub = createHub({
    onBlob: ({ digest: requested }) => {
      attempts += 1
      if (mode === '410') {
        return { status: 410, payload: failure('blob-expired', 'attachment retention passed') }
      }
      if (mode === 'flaky' && attempts < 3) {
        return { status: 500, payload: failure('server', 'temporary hub failure') }
      }
      return {
        stream: mode === 'mismatch' ? Buffer.alloc(bytes.length, 0x78) : bytes,
        digest: requested,
      }
    },
  })
  const port = await hub.listen()
  t.after(async () => {
    await hub.close()
    await rm(tmp, { recursive: true, force: true })
  })
  const identity = keys.loadOrCreateIdentity({ file: join(tmp, 'node.pem') })
  const auth = authFor(identity, 'win')
  const peer = {
    id: 'hub',
    name: 'Hub',
    url: `http://127.0.0.1:${port}`,
    path: '/guild-remote/v1',
    timeoutMs: 2000,
  }
  const target = join(tmp, 'download.bin')
  const stored = await guildServerClient.downloadBlob(peer, {
    commissionId: 'q-1',
    digest,
    expectedBytes: bytes.length,
    target,
    auth,
  })
  assert.equal(stored.digest, digest)
  assert.equal(stored.bytes, bytes.length)
  assert.equal(stored.path, target)
  assert.equal(await readFile(stored.path, 'utf8'), 'attachment-bytes')
  const get = hub.requests.find(request => request.method === 'GET' && request.path.includes('/blobs/'))
  assert.equal(get.path, `/guild-remote/v1/commissions/q-1/blobs/${digest}`)
  assert.match(get.headers['x-guild-auth'], /^[A-Z]+\..+\.[A-Za-z0-9_-]{43}\.\d+$/u)
  assert.match(get.headers['x-guild-signature'], /^[A-Za-z0-9_-]+$/u)
  assert.equal(get.headers.accept, 'application/octet-stream')

  // A digest mismatch is rejected and leaves no visible target file.
  mode = 'mismatch'
  const other = sha256(Buffer.from('other-attachment'))
  const otherTarget = join(tmp, 'mismatch.bin')
  await assert.rejects(
    () => guildServerClient.downloadBlob(peer, {
      commissionId: 'q-2',
      digest: other,
      expectedBytes: bytes.length,
      target: otherTarget,
      auth,
    }),
    error => {
      assert.equal(error.code, 'protocol')
      assert.match(error.message, /校验不一致|长度/)
      return true
    },
  )
  await assert.rejects(() => readFile(otherTarget), /ENOENT/u)

  // 410 is permanent: one request, and the wire code survives for the report.
  mode = '410'
  const before = attempts
  const expiredTarget = join(tmp, 'expired.bin')
  await assert.rejects(
    () => guildServerClient.downloadBlob(peer, {
      commissionId: 'q-3',
      digest,
      expectedBytes: bytes.length,
      target: expiredTarget,
      auth,
    }),
    error => {
      assert.equal(error.status, 410)
      assert.equal(error.code, 'not-found')
      assert.equal(error.wireCode, 'blob-expired')
      assert.match(error.message, /blob-expired|保留期|retention/)
      return true
    },
  )
  assert.equal(attempts - before, 1, '4xx is not retried')

  // 5xx is retried; the third attempt succeeds.
  mode = 'flaky'
  attempts = 0
  const recoveredTarget = join(tmp, 'recovered.bin')
  const recovered = await guildServerClient.downloadBlob(peer, {
    commissionId: 'q-4',
    digest,
    expectedBytes: bytes.length,
    target: recoveredTarget,
    auth,
  })
  assert.equal(attempts, 3, '5xx is retried up to three attempts')
  assert.equal(recovered.digest, digest)
})

test('commission.assigned pulls files before acceptCommission, and a failed pull reports declined', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-assigned-'))
  const bytes = Buffer.from('inbound-spec')
  const digest = sha256(bytes)
  let blobMode = 'ok'
  const hub = createHub({
    onBlob: () => blobMode === 'ok'
      ? { stream: bytes, digest }
      : { status: 410, payload: failure('blob-expired', 'attachment retention passed') },
  })
  const port = await hub.listen()
  const timeline = []
  const fixture = makeFixture({
    config: {
      receiver: {
        enabled: true,
        nodeId: 'win',
        nodeName: '渲染机',
        privateKeyFile: join(tmp, 'win.pem'),
        ledgerFile: join(tmp, 'ledger.json'),
        blobDir: join(tmp, 'blobs'),
        tempDir: join(tmp, 'tmp-files'),
      },
      guildServer: [{
        id: 'hub',
        name: 'Hub',
        url: `http://127.0.0.1:${port}`,
        path: '/guild-remote/v1',
        timeoutMs: 2000,
        reconnectMinMs: 50,
        reconnectMaxMs: 100,
      }],
    },
    workspaces: [{ id: 'w-video', title: 'video', path: '/ws/video' }],
    timeline,
  })
  cleanup(t, { fixtures: [fixture], hub })
  t.after(() => rm(tmp, { recursive: true, force: true }))
  assert.equal(await waitFor(() => hub.readyCount === 1), true, 'the receiver opens the hub event stream')

  hub.push({
    type: 'commission.assigned',
    routing: TEST_ROUTING,
    commissionId: 'q-with-file',
    workspace: 'w-video',
    title: '带附件委托',
    commission: '按附件完成',
    client: { nodeId: 'linux', nodeName: '开发机', sessionId: 'C1' },
    guild: { nodeId: 'guild-hub', nodeName: 'Hub' },
    files: [guildFileRef(digest, 'spec.bin', bytes.length)],
  })
  assert.equal(await waitFor(() => fixture.created.length === 1), true, 'the session is created after the file lands')
  assert.equal(await waitFor(() => fixture.stagedFiles.length === 1), true, 'the stored file is staged into the session')
  assert.equal(hub.blobHits, 1)
  assert.equal(timeline.indexOf('download') < timeline.indexOf('create'), true, 'download happens before acceptCommission')
  assert.equal(timeline.indexOf('stage') > timeline.indexOf('download'), true, 'the stored file is staged into the session')
  assert.equal(fixture.stagedFiles[0].name, 'spec.bin')
  assert.equal(fixture.stagedFiles[0].bytes, bytes.length)
  const tempFiles = await readdir(join(tmp, 'tmp-files'))
  assert.equal(tempFiles.length, 1, 'the server file is pulled once into the temporary directory')
  assert.equal(await readFile(join(tmp, 'tmp-files', tempFiles[0]), 'utf8'), 'inbound-spec')
  await assert.rejects(() => readdir(join(tmp, 'blobs')), /ENOENT/u, 'no node-local blob store is created for a guild-server-only node')
  assert.equal(hub.reports.length, 0, 'a successful accept reports nothing')

  // The same assigned event with an unavailable attachment must not create a
  // session: it ends the commission with a declined report naming the digest.
  blobMode = 'expired'
  const missing = sha256(Buffer.from('missing-spec'))
  hub.push({
    type: 'commission.assigned',
    routing: TEST_ROUTING,
    commissionId: 'q-missing-file',
    workspace: 'w-video',
    title: '附件不可用',
    commission: 'x',
    client: { nodeId: 'linux', nodeName: '开发机', sessionId: 'C1' },
    guild: { nodeId: 'guild-hub', nodeName: 'Hub' },
    files: [guildFileRef(missing, 'missing.bin', 12)],
  })
  assert.equal(await waitFor(() => hub.reports.length === 1), true, 'a pull failure is reported')
  assert.equal(fixture.created.length, 1, 'no agent session is created on a failed pull')
  assert.equal(hub.reports[0].commissionId, 'q-missing-file')
  assert.equal(hub.reports[0].body.status, 'declined')
  assert.match(hub.reports[0].body.summary, /附件拉取失败/u)
  assert.match(hub.reports[0].body.summary, new RegExp(missing.slice(7, 19), 'u'))
  assert.match(hub.reports[0].body.summary, /blob-expired|retention|410/u)
})

test('guild_report uploads files before reporting and refuses to downgrade a failed upload', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-report-files-'))
  const hub = createHub()
  const port = await hub.listen()
  const fixture = makeFixture({
    config: {
      receiver: {
        enabled: true,
        nodeId: 'win',
        nodeName: '渲染机',
        privateKeyFile: join(tmp, 'win.pem'),
        ledgerFile: join(tmp, 'ledger.json'),
        blobDir: join(tmp, 'blobs'),
      },
      guildServer: [{
        id: 'hub',
        name: 'Hub',
        url: `http://127.0.0.1:${port}`,
        path: '/guild-remote/v1',
        timeoutMs: 2000,
        reconnectMinMs: 50,
        reconnectMaxMs: 100,
      }],
    },
    workspaces: [{ id: 'w-video', title: 'video', path: '/ws/video' }],
  })
  cleanup(t, { fixtures: [fixture], hub })
  t.after(() => rm(tmp, { recursive: true, force: true }))
  assert.equal(await waitFor(() => hub.readyCount === 1), true)

  hub.push({
    type: 'commission.assigned',
    routing: TEST_ROUTING,
    commissionId: 'q-report-file',
    workspace: 'w-video',
    title: '回报附件',
    commission: 'x',
    client: { nodeId: 'linux', nodeName: '开发机', sessionId: 'C1' },
    guild: { nodeId: 'guild-hub', nodeName: 'Hub' },
    files: [],
  })
  assert.equal(await waitFor(() => fixture.created.length === 1), true)

  const artifact = join(tmp, 'out.bin')
  await writeFile(artifact, 'report-bytes')
  const reported = await runReport(fixture, 'R1', {
    summary: '完成',
    artifacts: [{ path: artifact }],
    files: [artifact],
  })
  assert.equal(await waitFor(() => hub.reports.length === 2), true)
  assert.equal(hub.uploads.length, 1, 'the report uploads the file first')
  assert.equal(hub.timeline.indexOf('upload') < hub.timeline.lastIndexOf('report'), true)
  const upload = hub.uploads[0]
  assert.equal(upload.headers['content-type'], 'application/octet-stream')
  assert.equal(upload.headers['x-guild-node'], 'win')
  const descriptor = hub.reports[1].body.files[0]
  assert.deepEqual(descriptor, {
    name: 'out.bin',
    bytes: Buffer.byteLength('report-bytes'),
    sha256: `sha256:${createHash('sha256').update('report-bytes').digest('hex')}`,
    location: {
      protocol: 'guild-server',
      extra: { digest: `sha256:${createHash('sha256').update('report-bytes').digest('hex')}` },
    },
  })
  assert.equal(hub.reports[0].body.status, 'accepted')
  assert.equal(hub.reports[1].body.status, 'completed')
  assert.equal(reported.files[0].location.extra.digest, descriptor.location.extra.digest)

  // A failed upload throws before the report: the commission stays in_progress
  // instead of silently downgrading to artifact locations.
  const failing = createHub({
    onBlobUpload: () => ({ status: 500, payload: failure('server', 'blob store down') }),
  })
  const failingPort = await failing.listen()
  const other = makeFixture({
    config: {
      receiver: {
        enabled: true,
        nodeId: 'win2',
        nodeName: '渲染机 2',
        privateKeyFile: join(tmp, 'win2.pem'),
        ledgerFile: join(tmp, 'ledger2.json'),
        blobDir: join(tmp, 'blobs2'),
      },
      guildServer: [{
        id: 'hub',
        name: 'Hub',
        url: `http://127.0.0.1:${failingPort}`,
        path: '/guild-remote/v1',
        timeoutMs: 2000,
        reconnectMinMs: 50,
        reconnectMaxMs: 100,
      }],
    },
    workspaces: [{ id: 'w-video', title: 'video', path: '/ws/video' }],
  })
  cleanup(t, { fixtures: [other], hub: failing })
  assert.equal(await waitFor(() => failing.readyCount === 1), true)
  failing.push({
    type: 'commission.assigned',
    routing: TEST_ROUTING,
    commissionId: 'q-report-fail',
    workspace: 'w-video',
    title: '回报失败',
    commission: 'x',
    client: { nodeId: 'linux', nodeName: '开发机', sessionId: 'C1' },
    guild: { nodeId: 'guild-hub', nodeName: 'Hub' },
    files: [],
  })
  assert.equal(await waitFor(() => other.created.length === 1), true)
  const file2 = join(tmp, 'out2.bin')
  await writeFile(file2, 'second-report-bytes')
  await assert.rejects(
    () => runReport(other, 'R1', { summary: '完成', files: [file2] }),
    /上传.*失败|blob store down/u,
  )
  assert.equal(failing.reports.length, 1, 'only the accepted event is sent when the completed report files did not upload')
  assert.equal(failing.reports[0].body.status, 'accepted')
  assert.equal(failing.uploadHits, 3, 'the upload is retried three times')
})

test('commission.reported files are pulled into the client session; a permanent pull failure settles with a note', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-reported-files-'))
  const bytes = Buffer.from('report-attachment')
  const digest = sha256(bytes)
  const missingBytes = Buffer.from('missing-report-attachment')
  const missing = sha256(missingBytes)
  let blobMode = 'ok'
  const hub = createHub({
    onBlob: ({ digest: requested }) => blobMode === 'ok'
      ? { stream: requested === missing ? missingBytes : bytes, digest: requested }
      : { status: 410, payload: failure('blob-expired', 'attachment retention passed') },
  })
  const port = await hub.listen()
  const publisher = makeFixture({
    config: {
      receiver: {
        enabled: false,
        nodeId: 'linux',
        nodeName: '开发机',
        privateKeyFile: join(tmp, 'linux.pem'),
        blobDir: join(tmp, 'blobs-client'),
        tempDir: join(tmp, 'tmp-files'),
      },
      guildServer: [{
        id: 'hub',
        name: 'Hub',
        url: `http://127.0.0.1:${port}`,
        path: '/guild-remote/v1',
        timeoutMs: 2000,
        reconnectMinMs: 50,
        reconnectMaxMs: 100,
      }],
    },
    workspaces: [{ id: 'local', title: 'guild', path: '/ws/local' }],
    initialSessions: [['S1', '/ws/local']],
  })
  cleanup(t, { fixtures: [publisher], hub })
  t.after(() => rm(tmp, { recursive: true, force: true }))
  assert.equal(await waitFor(() => hub.readyCount === 1), true, 'the publisher opens the hub event stream')
  assert.equal(await waitFor(() => hub.workspaces.length === 1), true, 'the ready hook has run its initial reconcile')
  const listedCommission = async id => {
    const value = await publisher.tools.get('guild_list_commissions').execute({}, publisher.exec())
    return value.commissions.find(commission => commission.commissionId === id)
  }

  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'hub/w-video',
    commission: 'x',
    title: '回传附件',
  }, publisher.exec())
  assert.deepEqual(Object.keys(published), ['commission'])
  assert.equal(Object.hasOwn(published.commission, 'commissionSessionId'), false, 'guild-server results never carry an agent session id')
  assert.equal(await waitFor(() => hub.commissions.size === 1), true)
  assert.equal(await waitFor(async () => {
    const commission = await listedCommission(published.commission.commissionId)
    return typeof commission?.extra?.runtime?.checkedAt === 'number'
  }), true, 'the publish reconciliation has been applied')
  hub.commissions.get(published.commission.commissionId).status = 'completed'
  hub.push({
    type: 'commission.reported',
    commissionId: published.commission.commissionId,
    round: 1,
    status: 'completed',
    outcome: 'completed',
    summary: '带文件的回报',
    artifacts: [],
    files: [guildFileRef(digest, 'report.bin', bytes.length)],
  })
  const outcome = await withTimeout(publisher.services.jobs.settled(published.commission.jobId))
  assert.equal(outcome.status, 'completed')
  assert.match(outcome.result, /回传文件/u)
  assert.match(outcome.result, /report\.bin/u)
  assert.equal(publisher.stagedFiles.some(file => file.name === 'report.bin'), true)
  const pulled = await readdir(join(tmp, 'tmp-files'))
  const pulledContents = await Promise.all(pulled.map(name => readFile(join(tmp, 'tmp-files', name), 'utf8')))
  assert.ok(pulledContents.includes('report-attachment'), 'the server file is pulled to the configured temporary directory')

  // A permanent pull failure (expired blob, 410) settles the report with a
  // note instead of leaving the job and commission open forever.
  blobMode = 'expired'
  const second = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'hub/w-video',
    commission: 'y',
    title: '附件不可用',
  }, publisher.exec())
  assert.equal(await waitFor(() => hub.commissions.size === 2), true)
  assert.equal(await waitFor(async () => {
    const commission = await listedCommission(second.commission.commissionId)
    return typeof commission?.extra?.runtime?.checkedAt === 'number'
  }), true, 'the second publish reconciliation has been applied')
  hub.commissions.get(second.commission.commissionId).status = 'completed'
  hub.push({
    type: 'commission.reported',
    commissionId: second.commission.commissionId,
    round: 1,
    status: 'completed',
    outcome: 'completed',
    summary: '回报到了但附件没了',
    artifacts: [],
    files: [guildFileRef(missing, 'missing.bin', 25)],
  })
  const fragileOutcome = await withTimeout(publisher.services.jobs.settled(second.commission.jobId))
  assert.equal(fragileOutcome.status, 'completed')
  assert.match(fragileOutcome.result, /文件未取回/u)
  assert.match(fragileOutcome.result, /410|blob-expired|retention/u)
  const settled = await listedCommission(second.commission.commissionId)
  assert.equal(settled.status, 'completed')
  assert.match(settled.notes.join(' '), /文件未取回/u)
  assert.match(settled.notes.join(' '), /410|blob-expired|retention/u)
  assert.equal(settled.extra.remote.node, 'hub', 'remote target data is inside extra')
  assert.equal(settled.extra.remote.nodeName, 'Hub')
  assert.equal(await waitFor(() => publisher.services.jobs.get(second.commission.jobId).status === 'completed'), true, 'the report job is settled')
  assert.equal(publisher.stagedFiles.some(file => file.name === 'missing.bin'), false, 'the missing file was never staged')

  // The settled record must not remember the failed descriptors: a later
  // report frame without `files` must not trigger another pull.
  const hitsBefore = hub.blobHits
  hub.push({
    type: 'commission.reported',
    commissionId: second.commission.commissionId,
    round: 1,
    status: 'completed',
    outcome: 'completed',
    summary: '第二次回报（无附件）',
    artifacts: [],
    files: [],
  })
  await new Promise(resolve => setTimeout(resolve, 60))
  const repeated = await publisher.tools.get('guild_collect').execute({ commissionId: second.commission.commissionId }, publisher.exec())
  assert.equal(repeated.report?.summary, '回报到了但附件没了', 'a repeated terminal event is idempotent and cannot overwrite the first terminal report')
  assert.equal(hub.blobHits, hitsBefore, 'cleared pending descriptors are not retried')
})

test('a retryable guild-server attachment failure keeps the commission in_progress and retries on collect', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-reported-retry-'))
  const bytes = Buffer.from('retry-attachment')
  const digest = sha256(bytes)
  let blobMode = 'server'
  const hub = createHub({
    onBlob: ({ digest: requested }) => blobMode === 'server'
      ? { status: 500, payload: failure('server', 'blob store temporarily down') }
      : { stream: bytes, digest: requested },
  })
  const port = await hub.listen()
  const publisher = makeFixture({
    config: {
      receiver: {
        enabled: false,
        nodeId: 'linux',
        nodeName: '开发机',
        privateKeyFile: join(tmp, 'linux.pem'),
        blobDir: join(tmp, 'blobs-client'),
        tempDir: join(tmp, 'tmp-files'),
      },
      guildServer: [{
        id: 'hub',
        name: 'Hub',
        url: `http://127.0.0.1:${port}`,
        path: '/guild-remote/v1',
        timeoutMs: 2000,
        reconnectMinMs: 50,
        reconnectMaxMs: 100,
      }],
    },
    workspaces: [{ id: 'local', title: 'guild', path: '/ws/local' }],
    initialSessions: [['S1', '/ws/local']],
  })
  cleanup(t, { fixtures: [publisher], hub })
  t.after(() => rm(tmp, { recursive: true, force: true }))
  assert.equal(await waitFor(() => hub.readyCount === 1), true, 'the publisher opens the hub event stream')
  assert.equal(await waitFor(() => hub.workspaces.length === 1), true, 'the ready hook has run its initial reconcile')
  const listedCommission = async id => {
    const value = await publisher.tools.get('guild_list_commissions').execute({}, publisher.exec())
    return value.commissions.find(commission => commission.commissionId === id)
  }

  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'hub/w-video',
    commission: 'x',
    title: '附件稍后可取',
  }, publisher.exec())
  assert.equal(await waitFor(() => hub.commissions.size === 1), true)
  const commissionId = published.commission.commissionId
  assert.equal(await waitFor(async () => {
    const commission = await listedCommission(commissionId)
    return typeof commission?.extra?.runtime?.checkedAt === 'number'
  }), true, 'the publish reconciliation has been applied')
  hub.commissions.get(commissionId).status = 'completed'
  hub.push({
    type: 'commission.reported',
    commissionId,
    round: 1,
    status: 'completed',
    outcome: 'completed',
    summary: '回报到了但附件暂时拉不到',
    artifacts: [],
    files: [guildFileRef(digest, 'retry.bin', bytes.length)],
  })
  assert.equal(await waitFor(async () => {
    const commission = await listedCommission(commissionId)
    return Array.isArray(commission?.notes) && commission.notes.some(note => /附件拉取失败/u.test(note))
  }), true, 'the retryable failure is visible as a note')
  const pending = await listedCommission(commissionId)
  assert.equal(pending.status, 'in_progress', 'a retryable attachment failure keeps the commission open')
  assert.equal(publisher.services.jobs.get(published.commission.jobId).status, 'running', 'the report job stays open')
  assert.equal(hub.blobHits, 3, 'the blob download retries a 5xx three times')
  assert.equal(publisher.stagedFiles.some(file => file.name === 'retry.bin'), false)

  // The remembered descriptors make a later reconciliation pull successfully.
  blobMode = 'ok'
  const collected = await publisher.tools.get('guild_collect').execute({ commissionId }, publisher.exec())
  assert.equal(collected.commission.status, 'completed')
  const settled = await withTimeout(publisher.services.jobs.settled(published.commission.jobId))
  assert.equal(settled.status, 'completed')
  assert.match(settled.result, /回传文件/u)
  assert.match(settled.result, /retry\.bin/u)
  assert.equal(publisher.stagedFiles.filter(file => file.name === 'retry.bin').length, 1)
  assert.equal(hub.blobHits, 4, 'the retry on collect succeeds on the first attempt')
})

test('a guild-server report result is used verbatim from the implementation extra', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-server-result-'))
  const hub = createHub()
  const port = await hub.listen()
  const publisher = makeFixture({
    config: {
      receiver: {
        enabled: false,
        nodeId: 'linux',
        nodeName: '开发机',
        privateKeyFile: join(tmp, 'linux.pem'),
        blobDir: join(tmp, 'blobs-client'),
      },
      guildServer: [{
        id: 'hub',
        name: 'Hub',
        url: `http://127.0.0.1:${port}`,
        path: '/guild-remote/v1',
        timeoutMs: 2000,
        reconnectMinMs: 50,
        reconnectMaxMs: 100,
      }],
    },
    workspaces: [{ id: 'local', title: 'guild', path: '/ws/local' }],
    initialSessions: [['S1', '/ws/local']],
  })
  cleanup(t, { fixtures: [publisher], hub })
  t.after(() => rm(tmp, { recursive: true, force: true }))

  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'hub/w-video',
    commission: 'x',
    title: '服务端结果',
  }, publisher.exec())
  assert.equal(await waitFor(() => hub.commissions.size === 1), true)
  const commissionId = published.commission.commissionId
  hub.commissions.get(commissionId).status = 'completed'
  const serverText = '服务端直接返回的委托结果\n\n交付产物：\n- /remote/out.bin'
  hub.push({
    type: 'commission.reported',
    commissionId,
    round: 1,
    status: 'completed',
    outcome: 'completed',
    summary: '模型摘要不应覆盖实现结果',
    artifacts: [],
    extra: { report: { round: 1, result: serverText } },
  })
  const outcome = await withTimeout(publisher.services.jobs.settled(published.commission.jobId))
  assert.equal(outcome.status, 'completed')
  assert.equal(outcome.result, serverText, 'the implementation result is passed through without plugin composition')
  const collected = await publisher.tools.get('guild_collect').execute({ commissionId }, publisher.exec())
  assert.equal(collected.report.summary, '模型摘要不应覆盖实现结果')
})


test('guild-server report sends ask/accepted with reportSeq and no files, then completed, and declined feedback', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-report-events-'))
  const hub = createHub()
  const port = await hub.listen()
  const fixture = makeFixture({
    config: {
      receiver: {
        enabled: true,
        nodeId: 'win',
        nodeName: '渲染机',
        privateKeyFile: join(tmp, 'win.pem'),
        ledgerFile: join(tmp, 'ledger.json'),
        blobDir: join(tmp, 'blobs'),
        tempDir: join(tmp, 'tmp-files'),
      },
      guildServer: [{
        id: 'hub',
        name: 'Hub',
        url: `http://127.0.0.1:${port}`,
        path: '/guild-remote/v1',
        timeoutMs: 2000,
        reconnectMinMs: 50,
        reconnectMaxMs: 100,
      }],
    },
    workspaces: [{ id: 'w-video', title: 'video', path: '/ws/video' }],
  })
  cleanup(t, { fixtures: [fixture], hub })
  t.after(() => rm(tmp, { recursive: true, force: true }))
  assert.equal(await waitFor(() => hub.readyCount === 1), true)
  hub.push({
    type: 'commission.assigned',
    routing: TEST_ROUTING,
    commissionId: 'q-events',
    workspace: 'w-video',
    title: '事件委托',
    commission: 'x',
    client: { nodeId: 'linux', nodeName: '开发机', sessionId: 'C1' },
    guild: { nodeId: 'guild-hub', nodeName: 'Hub' },
    files: [],
  })
  assert.equal(await waitFor(() => fixture.created.length === 1), true)

  const asked = await runReport(fixture, 'R1', { outcome: 'ask', summary: '是否保留 4K？' })
  assert.equal(asked.outcome, 'ask')
  assert.equal(asked.settled, false)
  assert.equal(await waitFor(() => hub.reports.length === 1), true)
  assert.deepEqual(hub.reports[0].body, {
    round: 1,
    reportSeq: 1,
    status: 'ask',
    summary: '是否保留 4K？',
  })
  await assert.rejects(
    () => runReport(fixture, 'R1', { outcome: 'ask', summary: '再问一次' }),
    /待回答问题/u,
  )

  const accepted = await runReport(fixture, 'R1', { outcome: 'accepted', summary: '接受本轮' })
  assert.equal(accepted.outcome, 'accepted')
  assert.equal(accepted.settled, false)
  assert.equal(await waitFor(() => hub.reports.length === 2), true)
  assert.deepEqual(hub.reports[1].body, {
    round: 1,
    reportSeq: 2,
    status: 'accepted',
    summary: '接受本轮',
  })
  await assert.rejects(
    () => runReport(fixture, 'R1', { outcome: 'accepted', summary: '再次接受' }),
    /accepted 每轮最多一次/u,
  )

  const completed = await runReport(fixture, 'R1', { summary: '完成' })
  assert.equal(completed.outcome, 'completed')
  assert.equal(await waitFor(() => hub.reports.length === 3), true)
  assert.equal(hub.reports[2].body.status, 'completed')
  assert.equal(hub.reports[2].body.reportSeq, 3)
  assert.equal(hub.reports[2].body.summary, '完成')

  hub.push({
    type: 'commission.assigned',
    routing: TEST_ROUTING,
    commissionId: 'q-declined-events',
    workspace: 'w-video',
    title: '拒收事件',
    commission: 'y',
    client: { nodeId: 'linux', nodeName: '开发机', sessionId: 'C1' },
    guild: { nodeId: 'guild-hub', nodeName: 'Hub' },
    files: [],
  })
  assert.equal(await waitFor(() => fixture.created.length === 2), true)
  const declined = await runReport(fixture, 'R2', {
    outcome: 'declined',
    summary: '没有 GPU',
    suggestedWorkspace: 'winbox/w-audio',
    workspaceDescriptionUpdatedAt: '2026-12-20T01:02:03.000Z',
  })
  assert.equal(declined.outcome, 'declined')
  assert.equal(declined.suggestedWorkspace, 'winbox/w-audio')
  assert.equal(declined.workspaceDescriptionUpdatedAt, '2026-12-20T01:02:03.000Z')
  assert.equal(await waitFor(() => hub.reports.length === 4), true)
  assert.deepEqual(hub.reports[3].body, {
    round: 1,
    reportSeq: 1,
    status: 'declined',
    summary: '没有 GPU',
    suggestedWorkspace: 'winbox/w-audio',
    workspaceDescriptionUpdatedAt: '2026-12-20T01:02:03.000Z',
  })
})
