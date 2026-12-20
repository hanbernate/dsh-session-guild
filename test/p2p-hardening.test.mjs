/**
 * Regression tests for the direct-p2p receiver hardening batch:
 * blob upload validation/ownership/quota, ledger legacy loading, poller link
 * state, stale-round status, concurrent publish dedup, duplicate file refs,
 * download stream cleanup, and dedicated-listener bind failures.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, get as httpGet } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { blobs as p2pBlobs } from '../lib/p2p/blobs.js'
import { P2PCommissionLedger } from '../lib/p2p/ledger.js'
import { poller as pollerModule } from '../lib/p2p/poller.js'
import { receiver as receiverModule } from '../lib/p2p/receiver.js'
import { publish } from '../lib/p2p/tools/publish.js'
import { listCommissions } from '../lib/p2p/tools/list-commissions.js'
import { endpoints } from '../lib/p2p/endpoints.js'
import { RemoteNodeError } from '../lib/shared/protocol.js'
import { records } from '../lib/shared/records.js'
import { inbox as inboxModule } from '../lib/runtime/inbox.js'

const TEST_ROUTING = { reason: '测试目标：远端具备所需资源', source: 'model_inferred' }

async function waitUntil(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (check()) return true
    if (Date.now() >= deadline) return false
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function quietLogger(warnings = [], infos = []) {
  return {
    warn(message) { warnings.push(String(message)) },
    info(message) { infos.push(String(message)) },
    debug() {},
  }
}

async function closeServer(server) {
  if (server === undefined || server.listening === false && server.closeAllConnections === undefined) return
  server.closeAllConnections?.()
  await new Promise(resolve => {
    try {
      server.close(() => resolve())
    } catch {
      resolve()
    }
  })
}

async function serve(t, control) {
  const sockets = new Set()
  const server = createServer((req, res) => { void control.handle(req, res) })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await closeServer(server)
  })
  return { server, base: `http://127.0.0.1:${server.address().port}` }
}

/** Minimal receiver fixture: real blob store, fake auth keyed by x-test-node. */
async function makeFixture(t, {
  maxFileBytes = 1024,
  maxFileSetBytes = 1024 * 1024,
  maxFilesPerSet = 20,
  maxBlobBytesPerCommission = 1024 * 1024,
  maxBlobBytesTotal = 1024 * 1024,
  receiverOverrides = {},
  listen,
  fileProtocols,
  fileUploads,
  logger,
  createDelayMs = 0,
} = {}) {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-p2p-hardening-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const paths = endpoints.defaults('/guild/v1')
  const blobs = p2pBlobs.createBlobStore({
    root: join(tmp, 'blobs'),
    maxFileBytes,
    maxBytesPerCommission: maxBlobBytesPerCommission,
    maxTotalBytes: maxBlobBytesTotal,
  })
  const ledgerEntries = new Map()
  const ledger = {
    async get(id) { return ledgerEntries.get(String(id)) },
    async put(entry) {
      const copy = { ...entry, acceptedAt: entry.acceptedAt ?? Date.now() }
      ledgerEntries.set(String(copy.commissionId), copy)
      return copy
    },
    async delete(id) { ledgerEntries.delete(String(id)) },
  }
  const sessions = new Map()
  const prompts = []
  let created = 0
  const controller = {
    async create() {
      created += 1
      if (createDelayMs > 0) await new Promise(resolve => setTimeout(resolve, createDelayMs))
      const sessionId = `S${created}`
      sessions.set(sessionId, {
        id: sessionId,
        messages: [],
        deriveMessages() { return this.messages },
      })
      return { sessionId }
    },
    async prompt(request) { prompts.push(request); return { accepted: true } },
    async state() { return { running: false, active: true } },
    async events() { return { records: [] } },
  }
  const cached = new Map()
  const cache = {
    get(id) { return cached.get(String(id)) },
    add(record) { cached.set(String(record.id), record) },
    patch(id, changes) {
      const current = cached.get(String(id))
      if (current === undefined) return undefined
      const next = { ...current, ...changes }
      cached.set(String(id), next)
      return next
    },
    byAgent() { return undefined },
  }
  const warnings = []
  const infos = []
  const log = logger ?? quietLogger(warnings, infos)
  const fileUploadsImpl = fileUploads ?? {
    async uploadStream({ data, name }) {
      let bytes = 0
      for await (const chunk of data) bytes += chunk.byteLength
      return { receiptId: `receipt-${name}`, file: { attachmentId: `sha256:${'0'.repeat(64)}`, name, bytes } }
    },
  }
  const receiverSettings = {
    nodeId: 'win',
    nodeName: 'render',
    description: '',
    path: '/guild/v1',
    paths,
    trustedNodes: [{ id: 'node-a', name: 'A', publicKey: 'a' }, { id: 'node-b', name: 'B', publicKey: 'b' }],
    allowedWorkspaces: [],
    maxBodyBytes: 1024 * 1024,
    maxArtifacts: 50,
    maxFileBytes,
    maxFilesPerSet,
    maxFileSetBytes,
    fileTimeoutMs: 5000,
    maxBlobBytesPerCommission,
    maxBlobBytesTotal,
    acceptFiles: true,
    ...(listen === undefined ? {} : { listen }),
    ...receiverOverrides,
  }
  const control = receiverModule.createRemoteControl({
    settings: { titleMaxBytes: 200, receiver: receiverSettings },
    logger: log,
    controller,
    registry: { async archiveSession() {}, async unarchiveSession() {} },
    fileUploads: fileUploadsImpl,
    workspaces: {
      archivedIds: () => [],
      async matchWorkspace() { return { id: 'w-video', title: 'video', path: '/ws/video' } },
    },
    sessions: {
      async liveSession(id) { return sessions.get(String(id)) },
      async waitForSession(id) { return sessions.get(String(id)) ?? { id: String(id) } },
      async renameSession() {},
      async sessionTitleOf() { return undefined },
    },
    permissions: { async applyPermission() { return 'read-only' } },
    cache,
    ledger,
    auth: {
      perNode: true,
      name: 'ed25519',
      async authenticate({ headers }) {
        const nodeId = headers?.['x-test-node']
        if (typeof nodeId === 'string' && nodeId !== '') {
          return { principal: { id: nodeId, name: nodeId, source: 'signed-request', scopes: ['guild'] } }
        }
        return { principal: undefined, code: 'unauthorized', reason: '测试：缺少 x-test-node' }
      },
    },
    policy: { async evaluate() { return { allow: true, grantedPermission: 'read-only', notes: [] } } },
    blobs,
    identity: {},
    fileProtocols,
  })
  return {
    tmp, paths, blobs, ledger, ledgerEntries, control, controller, prompts, sessions, warnings, infos, log,
    createCount: () => created,
  }
}

/* -------------------------------------------------------------------------- */
/* Blob store: global quota, concurrency, existing files, temp cleanup         */
/* -------------------------------------------------------------------------- */

test('blob store enforces a global total quota and keeps existing blobs intact', async t => {
  const root = await mkdtemp(join(tmpdir(), 'guild-blob-total-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = p2pBlobs.createBlobStore({
    root, maxFileBytes: 1024, maxBytesPerCommission: 1024, maxTotalBytes: 64,
  })
  const first = await store.put('q-one', [Buffer.alloc(40, 0x61)])
  await assert.rejects(
    () => store.put('q-two', [Buffer.alloc(25, 0x62)]),
    error => error.code === 'blob-total-quota',
  )
  const path = await store.getPath('q-one', first.digest)
  assert.ok(path)
  assert.equal((await stat(path)).size, 40, 'the already stored blob survives a rejected upload')
  assert.deepEqual(await readdir(join(root, '.tmp')), [], 'a rejected upload leaves no temporary file')
  // Re-uploading the same content does not double-count the existing copy.
  await store.put('q-one', [Buffer.alloc(40, 0x61)])
})

test('blob store counts files already on disk and serializes concurrent commits', async t => {
  const root = await mkdtemp(join(tmpdir(), 'guild-blob-existing-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const legacy = join(root, 'q-legacy')
  await mkdir(legacy, { recursive: true })
  await writeFile(join(legacy, 'a'.repeat(64)), Buffer.alloc(50))
  const existingCounter = p2pBlobs.createBlobStore({
    root, maxFileBytes: 1024, maxBytesPerCommission: 1024, maxTotalBytes: 64,
  })
  await assert.rejects(
    () => existingCounter.put('q-new', [Buffer.alloc(20)]),
    error => error.code === 'blob-total-quota',
  )

  const raceRoot = join(root, 'race')
  const racing = p2pBlobs.createBlobStore({
    root: raceRoot, maxFileBytes: 1024, maxBytesPerCommission: 1024, maxTotalBytes: 100,
  })
  const settled = await Promise.allSettled([
    racing.put('q-a', [Buffer.alloc(60, 0x61)]),
    racing.put('q-b', [Buffer.alloc(60, 0x62)]),
  ])
  assert.equal(settled.filter(result => result.status === 'fulfilled').length, 1)
  const rejected = settled.find(result => result.status === 'rejected')
  assert.equal(rejected.reason.code, 'blob-total-quota')
  assert.deepEqual(await readdir(join(raceRoot, '.tmp')), [])
})

/* -------------------------------------------------------------------------- */
/* Ledger: legacy formats still load; corrupt JSON keeps the old behavior      */
/* -------------------------------------------------------------------------- */

test('ledger loads legacy maps, arrays, and the current envelope; corrupt JSON starts empty', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-ledger-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const legacyFile = join(tmp, 'legacy.json')
  await writeFile(legacyFile, JSON.stringify({
    'q-legacy': { commissionSessionId: 'S-legacy', nodeId: 'node-a', acceptedAt: Date.now() },
  }))
  const legacy = new P2PCommissionLedger({ file: legacyFile, logger: quietLogger() })
  await legacy.open()
  assert.equal((await legacy.get('q-legacy'))?.commissionSessionId, 'S-legacy')

  const normalFile = join(tmp, 'normal.json')
  const writer = new P2PCommissionLedger({ file: normalFile, logger: quietLogger() })
  await writer.put({ commissionId: 'q-normal', commissionSessionId: 'S-normal', nodeId: 'node-a' })
  const parsed = JSON.parse(await readFile(normalFile, 'utf8'))
  assert.equal(typeof parsed.entries, 'object')
  const reader = new P2PCommissionLedger({ file: normalFile, logger: quietLogger() })
  await reader.open()
  assert.equal((await reader.get('q-normal'))?.commissionSessionId, 'S-normal')

  const arrayFile = join(tmp, 'array.json')
  await writeFile(arrayFile, JSON.stringify([
    { commissionId: 'q-array', commissionSessionId: 'S-array', acceptedAt: Date.now() },
  ]))
  const arrayLedger = new P2PCommissionLedger({ file: arrayFile, logger: quietLogger() })
  await arrayLedger.open()
  assert.equal((await arrayLedger.get('q-array'))?.commissionSessionId, 'S-array')

  const warnings = []
  const badFile = join(tmp, 'bad.json')
  await writeFile(badFile, '{not-json')
  const bad = new P2PCommissionLedger({ file: badFile, logger: { warn(message) { warnings.push(String(message)) } } })
  await bad.open()
  assert.deepEqual(await bad.all(), [])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /读取远端委托台账失败/)
})

/* -------------------------------------------------------------------------- */
/* Poller: state machine and the real inbox reconcile path                     */
/* -------------------------------------------------------------------------- */

test('poller state follows failures, recovery, unauthorized, and close', async t => {
  const peer = { id: 'p', name: 'peer', pollIntervalMs: 5, autoConnect: true }
  let mode = 'fail'
  const poller = pollerModule.createPoller({
    peers: { configured: () => [peer] },
    settings: { pollIntervalMs: 5 },
    logger: quietLogger(),
    reconcile: async () => {
      if (mode === 'fail') throw new RemoteNodeError('peer down', { code: 'unreachable', peer: 'p' })
      if (mode === 'unauthorized') throw new RemoteNodeError('bad signature', { code: 'unauthorized', peer: 'p' })
    },
  })
  t.after(() => poller.close())
  poller.ensure(peer)
  assert.equal(await waitUntil(() => poller.stateOf('p')?.state === 'offline'), true)
  assert.match(poller.stateOf('p').error, /peer down/)
  mode = 'ok'
  assert.equal(await waitUntil(() => poller.stateOf('p')?.state === 'polling'
    && poller.stateOf('p').error === undefined), true)
  mode = 'unauthorized'
  assert.equal(await waitUntil(() => poller.stateOf('p')?.state === 'unauthorized'), true)
  poller.close()
  assert.equal(poller.stateOf('p').state, 'stopped')
})

test('the real inbox reconcile path reaches poller state and list-commissions notes', async t => {
  const peer = { id: 'p-real', name: 'peer', pollIntervalMs: 5, autoConnect: true }
  const record = {
    ...records.recordOf({
      kind: records.RECORD_KIND.Commission,
      commissionId: 'q-poller',
      clientSessionId: 'C1',
      workspace: 'video',
      workspacePath: '/ws/video',
      sandboxPermission: 'read-only',
      extra: { remote: { role: 'client', node: 'p-real', nodeName: 'peer' } },
    }),
    status: records.RECORD_STATUS.InProgress,
  }
  let failure
  const inbox = inboxModule.createPeerInbox({
    settings: { receiver: {} },
    nodes: {
      implementationOfNode: () => 'p2p',
      async reconcile() {
        if (failure !== undefined) throw failure
        return { commissions: [] }
      },
    },
    cache: { all: () => [record] },
    commissionJobs: {},
    logger: quietLogger(),
  })
  const poller = pollerModule.createPoller({
    peers: { configured: () => [peer] },
    settings: { pollIntervalMs: 5 },
    logger: quietLogger(),
    reconcile: target => inbox.reconcile(target),
  })
  t.after(() => poller.close())
  poller.ensure(peer)
  failure = new RemoteNodeError('offline now', { code: 'unreachable', peer: 'p-real' })
  assert.equal(await waitUntil(() => poller.stateOf('p-real')?.state === 'offline'), true)
  const offline = await listCommissions.observeP2PCommission({
    runtime: { inbox: { stateOf: id => poller.stateOf(id) } },
    record,
  })
  assert.ok(offline.notes?.some(note => /链路 offline/.test(note)), 'offline poll state produces a link note')
  failure = undefined
  assert.equal(await waitUntil(() => poller.stateOf('p-real')?.state === 'polling'), true)
  const recovered = await listCommissions.observeP2PCommission({
    runtime: { inbox: { stateOf: id => poller.stateOf(id) } },
    record,
  })
  assert.equal(recovered.notes, undefined, 'a recovered link has no link note')
  failure = new RemoteNodeError('denied', { code: 'unauthorized', peer: 'p-real' })
  assert.equal(await waitUntil(() => poller.stateOf('p-real')?.state === 'unauthorized'), true)
})

/* -------------------------------------------------------------------------- */
/* Receiver: blob upload validation, ownership, quota, and download streaming  */
/* -------------------------------------------------------------------------- */

test('blob upload validates the id, binds its uploader, checks the ledger, and enforces quota', async t => {
  const f = await makeFixture(t, {
    maxFileBytes: 64,
    maxBlobBytesPerCommission: 100,
    maxBlobBytesTotal: 100,
  })
  const { base } = await serve(t, f.control)
  const upload = async (id, node, bytes) => {
    const url = `${base}${f.paths.blobUpload.replace('{commissionId}', encodeURIComponent(id))}`
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'x-test-node': node },
      body: Buffer.from(bytes),
    })
    return { status: response.status, payload: await response.json() }
  }
  let result = await upload('-bad', 'node-a', 'x')
  assert.equal(result.status, 400)
  assert.equal(result.payload.code, 'request')

  result = await upload('q-own', 'node-a', 'a'.repeat(30))
  assert.equal(result.status, 201)
  const ownDigest = result.payload.digest
  result = await upload('q-own', 'node-b', 'b'.repeat(30))
  assert.equal(result.status, 403)
  assert.equal(result.payload.code, 'forbidden')
  result = await upload('q-own', 'node-a', 'a'.repeat(30))
  assert.equal(result.status, 201, 'the same uploader may retry its upload')

  f.ledgerEntries.set('q-ledger', { commissionId: 'q-ledger', commissionSessionId: 'S1', nodeId: 'node-a' })
  result = await upload('q-ledger', 'node-b', 'c'.repeat(30))
  assert.equal(result.status, 403)
  result = await upload('q-ledger', 'node-a', 'c'.repeat(30))
  assert.equal(result.status, 201)

  result = await upload('q-quota', 'node-a', 'd'.repeat(50))
  assert.equal(result.status, 413)
  assert.equal(result.payload.code, 'blob-total-quota')
  result = await upload('q-big', 'node-a', 'e'.repeat(70))
  assert.equal(result.status, 413)
  assert.equal(result.payload.code, 'blob-too-large')

  assert.ok(await f.blobs.getPath('q-own', ownDigest), 'the stored blob remains readable after rejections')
  assert.deepEqual(await readdir(join(f.tmp, 'blobs', '.tmp')), [], 'failed uploads leave no temporary files')
})

test('publish rejects files uploaded by another principal and accepts the uploader own files', async t => {
  let fixture
  const fileProtocols = {
    require(protocolId) {
      if (protocolId !== 'receiver-blob') throw new Error(`unknown protocol ${protocolId}`)
      return {
        label: 'receiver-blob',
        protocol: protocolId,
        scope: 'remote',
        async pull({ location, commissionId }) {
          const path = await fixture.blobs.getPath(commissionId, location?.extra?.digest)
          if (path === undefined) throw new Error('missing blob')
          return { path }
        },
      }
    },
  }
  fixture = await makeFixture(t, { fileProtocols })
  const content = Buffer.from('hello')
  const digest = `sha256:${createHash('sha256').update(content).digest('hex')}`
  await fixture.blobs.put('q-blob', [content])
  await fixture.blobs.claimUploadOwner('q-blob', 'node-b')
  const files = [{
    name: 'hello.txt',
    bytes: content.byteLength,
    sha256: digest,
    location: { protocol: 'receiver-blob', extra: { digest } },
  }]
  await assert.rejects(
    () => fixture.control.acceptCommission(
      { commissionId: 'q-blob', commission: 'job', workspace: 'w-video', files, routing: TEST_ROUTING },
      { id: 'node-a', name: 'A' },
    ),
    error => error.status === 403 && error.code === 'forbidden',
  )
  assert.equal(fixture.createCount(), 0)
  const accepted = await fixture.control.acceptCommission(
    { commissionId: 'q-blob', commission: 'job', workspace: 'w-video', files, routing: TEST_ROUTING },
    { id: 'node-b', name: 'B' },
  )
  assert.equal(accepted.files.length, 1)
  assert.equal(accepted.files[0].name, 'hello.txt')
  assert.equal(fixture.createCount(), 1)
})

test('blob download streams the bytes and closes its file when the client disconnects', async t => {
  const f = await makeFixture(t, {
    maxFileBytes: 16 * 1024 * 1024,
    maxBlobBytesPerCommission: 32 * 1024 * 1024,
    maxBlobBytesTotal: 64 * 1024 * 1024,
  })
  const payload = Buffer.alloc(8 * 1024 * 1024, 0x61)
  const stored = await f.blobs.put('q-dl', [payload])
  f.ledgerEntries.set('q-dl', { commissionId: 'q-dl', commissionSessionId: 'S1', nodeId: 'node-a' })
  const { base } = await serve(t, f.control)
  const url = `${base}${f.paths.blobDownload
    .replace('{commissionId}', 'q-dl')
    .replace('{digest}', encodeURIComponent(stored.digest))}`

  const response = await fetch(url, { headers: { 'x-test-node': 'node-a' } })
  assert.equal(response.status, 200)
  const body = Buffer.from(await response.arrayBuffer())
  assert.equal(body.byteLength, payload.byteLength)
  assert.equal(body[0], 0x61)

  const fdDir = '/proc/self/fd'
  if (!existsSync(fdDir)) return
  const before = readdirSync(fdDir).length
  const abortOnce = () => new Promise(resolve => {
    const request = httpGet(url, { headers: { 'x-test-node': 'node-a' } }, res => {
      res.once('data', () => {
        res.destroy()
        request.destroy()
        resolve()
      })
      res.on('error', () => resolve())
      res.on('end', () => resolve())
    })
    request.on('error', () => resolve())
    request.setTimeout(3000, () => { request.destroy(); resolve() })
  })
  for (let index = 0; index < 10; index += 1) await abortOnce()
  await new Promise(resolve => setTimeout(resolve, 300))
  const after = readdirSync(fdDir).length
  assert.ok(after <= before + 4, `aborted downloads leaked file descriptors (${before} -> ${after})`)
})

/* -------------------------------------------------------------------------- */
/* Receiver: duplicate files, stale-round status, concurrent publish           */
/* -------------------------------------------------------------------------- */

test('duplicate file references are deduplicated instead of reported as malformed', async t => {
  let realFile
  const fileProtocols = {
    require(protocolId) {
      if (protocolId !== 'test') throw new Error(`unknown protocol ${protocolId}`)
      return {
        label: 'test',
        protocol: protocolId,
        scope: 'remote',
        async pull() { return { path: realFile } },
      }
    },
  }
  const f = await makeFixture(t, { fileProtocols })
  realFile = join(f.tmp, 'dup.txt')
  await writeFile(realFile, 'hello')
  const duplicate = { name: 'dup.txt', bytes: 5, location: { protocol: 'test' } }
  const accepted = await f.control.acceptCommission({
    commissionId: 'q-dup',
    commission: 'job',
    workspace: 'w-video',
    routing: TEST_ROUTING,
    files: [duplicate, { ...duplicate }],
  }, { id: 'node-a', name: 'A' })
  assert.equal(accepted.files.length, 1)
  assert.equal(accepted.files[0].name, 'dup.txt')
  assert.equal(f.prompts.length, 1)
  assert.equal(f.prompts[0].content.filter(block => block.type === 'file').length, 1)
  await assert.rejects(
    () => f.control.acceptCommission({
      commissionId: 'q-malformed',
      commission: 'job',
      workspace: 'w-video',
      routing: TEST_ROUTING,
      files: [{ name: 'missing location' }],
    }, { id: 'node-a', name: 'A' }),
    error => error.status === 400 && /name 和 location/.test(error.message),
  )
})

test('commission status does not return an old round report after a newer round opens', async t => {
  const f = await makeFixture(t)
  const commissionFor = round => records.recordOf({
    kind: records.RECORD_KIND.Commission,
    commissionId: 'q-round',
    commissionSessionId: 'S1',
    workspace: 'video',
    workspacePath: '/ws/video',
    sandboxPermission: 'read-only',
    delivery: 'remote',
    round,
    extra: { remote: { role: 'agent', node: 'node-a', nodeName: 'A', commissionId: 'q-round' } },
  })
  const reportFor = (round, summary) => records.recordOf({
    kind: records.RECORD_KIND.Report,
    commissionId: 'q-round',
    commissionSessionId: 'S1',
    round,
    outcome: 'completed',
    summary,
  })
  const principal = { id: 'node-a', name: 'A' }
  const entry = { commissionId: 'q-round', commissionSessionId: 'S1', nodeId: 'node-a', round: 1 }
  f.ledgerEntries.set('q-round', entry)
  const session = f.sessions.get('S1') ?? {
    id: 'S1',
    messages: [],
    deriveMessages() { return this.messages },
  }
  f.sessions.set('S1', session)
  session.messages = [
    { content: [{ type: 'text', text: JSON.stringify(commissionFor(1)) }] },
    { content: [{ type: 'text', text: JSON.stringify(reportFor(1, 'old round')) }] },
  ]
  const first = await f.control.statusOfCommission({ commissionId: 'q-round', principal })
  assert.equal(first.status, records.RECORD_STATUS.Completed)
  assert.equal(first.round, 1)
  assert.equal(first.summary, 'old round')

  // The ledger has already recorded round 2 while the new commission block may
  // not be visible yet in this snapshot.
  entry.round = 2
  const fromEntry = await f.control.statusOfCommission({ commissionId: 'q-round', principal })
  assert.equal(fromEntry.status, records.RECORD_STATUS.InProgress)
  assert.equal(fromEntry.round, 2)
  assert.equal(Object.hasOwn(fromEntry, 'summary'), false)
  assert.equal(Object.hasOwn(fromEntry, 'artifacts'), false)

  session.messages.push({ content: [{ type: 'text', text: JSON.stringify(commissionFor(2)) }] })
  const fromBlock = await f.control.statusOfCommission({ commissionId: 'q-round', principal })
  assert.equal(fromBlock.status, records.RECORD_STATUS.InProgress)
  assert.equal(fromBlock.round, 2)
  assert.equal(Object.hasOwn(fromBlock, 'summary'), false)

  session.messages.push({ content: [{ type: 'text', text: JSON.stringify(reportFor(2, 'new round')) }] })
  const fresh = await f.control.statusOfCommission({ commissionId: 'q-round', principal })
  assert.equal(fresh.status, records.RECORD_STATUS.Completed)
  assert.equal(fresh.round, 2)
  assert.equal(fresh.summary, 'new round')
})

test('concurrent publishes of one commission id create only one session', async t => {
  const f = await makeFixture(t, { createDelayMs: 20 })
  const principal = { id: 'node-a', name: 'A' }
  const body = { commissionId: 'q-race', commission: 'same', workspace: 'w-video', routing: TEST_ROUTING }
  const [first, second] = await Promise.all([
    f.control.acceptCommission(body, principal),
    f.control.acceptCommission({ ...body }, principal),
  ])
  assert.equal(f.createCount(), 1)
  assert.equal(f.ledgerEntries.size, 1)
  assert.equal(first.commissionSessionId, second.commissionSessionId)

  const raceTwo = await makeFixture(t, { createDelayMs: 10 })
  const results = await Promise.allSettled([
    raceTwo.control.acceptCommission(
      { commissionId: 'q-race-two', commission: 'first', workspace: 'w-video', routing: TEST_ROUTING },
      principal,
    ),
    raceTwo.control.acceptCommission(
      { commissionId: 'q-race-two', commission: 'second', workspace: 'w-video', routing: TEST_ROUTING },
      principal,
    ),
  ])
  assert.equal(raceTwo.createCount(), 1)
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  const rejected = results.find(result => result.status === 'rejected')
  assert.equal(rejected.reason.status, 409)
})

/* -------------------------------------------------------------------------- */
/* Dedicated listener: bind failures are reported and release resources        */
/* -------------------------------------------------------------------------- */

test('dedicated listener bind failure is reported and the port can be reused', async t => {
  const blocker = createServer((req, res) => res.end('blocker'))
  await new Promise((resolve, reject) => {
    blocker.once('error', reject)
    blocker.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => closeServer(blocker))
  const port = blocker.address().port
  const f = await makeFixture(t, { listen: { host: '127.0.0.1', port } })
  const dispose = f.control.mount({})
  assert.equal(typeof dispose, 'function')
  assert.equal(
    await waitUntil(() => f.warnings.some(message => message.includes('绑定失败') && message.includes('未挂载'))),
    true,
    'the bind failure is logged as a failed mount, not a silent dead listener',
  )
  dispose()
  await closeServer(blocker)
  const probe = createServer()
  await new Promise((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(port, '127.0.0.1', resolve)
  })
  await closeServer(probe)
})

/* -------------------------------------------------------------------------- */
/* Sender: direct commission id randomness and collision avoidance             */
/* -------------------------------------------------------------------------- */

test('direct p2p commission ids carry 64 random bits and stay unique', () => {
  const ids = new Set()
  for (let index = 0; index < 2000; index += 1) {
    const id = publish.newDirectCommissionId()
    assert.match(id, /^q-[0-9a-f]{16}$/u)
    assert.equal(id.length, 18)
    ids.add(id)
  }
  assert.equal(ids.size, 2000)
})

test('direct p2p commission ids retry cache collisions and fall back to a full UUID', () => {
  let calls = 0
  const collisionCache = {
    get() {
      calls += 1
      return calls <= 2 ? { id: 'existing' } : undefined
    },
  }
  const retried = publish.directCommissionIdFor(collisionCache)
  assert.match(retried, /^q-[0-9a-f]{16}$/u)
  assert.equal(calls, 3)
  const fallback = publish.directCommissionIdFor({ get() { return { id: 'existing' } } })
  assert.match(fallback, /^q-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u)
  assert.equal(fallback.length, 38)
})
