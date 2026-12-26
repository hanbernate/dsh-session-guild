/**
 * Remote-guild integration tests.
 *
 * The receiver is a real plugin instance whose receiver route is served by a
 * real `node:http` server; the publisher is a second plugin instance driving
 * the same tools a model would call. Discovery, publish, report push, decline,
 * artifacts, append, auth failure, unreachable peers, and the offline rule are
 * all exercised through the actual wire path.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { config as configModule } from '../lib/runtime/config.js'
import { client } from '../lib/shared/client.js'
import { keys as keysModule } from '../lib/shared/keys.js'
import { guildServerClient } from '../lib/guild-server/client.js'
import { receiver as receiverModule } from '../lib/p2p/receiver.js'
import { records } from '../lib/shared/records.js'

const HUB_ID = 'linux'
const DESKTOP_ID = 'win'
const TEST_ROUTING = { reason: '测试目标：远端具备所需资源', source: 'model_inferred' }
const PRESET_SPECS = {
  'read-only': { sandbox: 'read-only', approval: 'ask' },
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
  'danger-full-access': { sandbox: 'danger-full-access', approval: 'ask' },
}

function makeSession(id, cwd) {
  return {
    id,
    header: { cwd },
    preset: undefined,
    title: undefined,
    messages: [],
    events: [],
    append(type, data) {
      this.events.push({ type, data, seq: this.events.length })
    },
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

function makeCtx(services, defaultTarget) {
  const tools = new Map()
  const registrations = []
  const listeners = new Map()
  const ctx = {
    get: name => name === 'tools' ? ctx.tools : services[name],
    tools: {
      register(definition, options) {
        // These suites drive one transport; the tool `implementation` defaults
        // to local, so the fixture names the module under test unless the call
        // names its own.
        const wired = defaultTarget === undefined || definition.name !== 'guild_publish_commission' ? definition : {
          ...definition,
          execute: (args, exec) => definition.execute({
            implementation: defaultTarget,
            routingReason: TEST_ROUTING.reason,
            routingSource: TEST_ROUTING.source,
            ...args,
          }, exec),
        }
        registrations.push({ name: definition.name, options })
        tools.set(definition.name, wired)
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
    on(name, listener) {
      listeners.set(name, [...(listeners.get(name) ?? []), listener])
      return () => {}
    },
    logger: { info() {}, warn() {} },
  }
  return { ctx, tools, registrations, listeners }
}

function makeFixture({
  config,
  workspaces,
  initialSessions = [],
  jobs = true,
  webServer = false,
  omitRegistry = false,
}) {
  const sessions = new Map()
  const agents = new Map()
  for (const [id, cwd] of initialSessions) {
    const session = makeSession(id, cwd)
    sessions.set(id, session)
    agents.set(id, { session })
  }
  const prompts = []
  const created = []
  const cancels = []
  const stagedFiles = []
  let receiptSeq = 0
  const archiveCalls = []
  const archived = []
  const cleanups = []
  let handler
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
      // The public tool result no longer carries the internal commissionSession
      // id, so the fixture records the id its controller.create returned.
      created.push({ ...request, sessionId: id })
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
    cancel(request) {
      cancels.push(request)
      return { accepted: true }
    },
    async state() {
      return { running: false, active: true }
    },
    async events(request) {
      const session = sessions.get(request.address.sessionId)
      if (session === undefined) throw new Error(`missing session ${request.address.sessionId}`)
      return {
        records: session.messages.map(message => ({
          event: { data: { content: message.content } },
        })),
      }
    },
  }

  const registry = {
    list: () => workspaces.map(workspace => ({ ...workspace })),
    get archivedSessionIds() {
      return archived
    },
    archiveSession(id, options) {
      archiveCalls.push(options === undefined ? [id] : [id, options])
      if (!archived.includes(id)) archived.push(id)
    },
    unarchiveSession(id) {
      const index = archived.indexOf(id)
      if (index >= 0) archived.splice(index, 1)
    },
  }

  const services = {
    ...(omitRegistry ? {} : { workspaceRegistry: registry }),
    // The host's own upload path: stage a stream under the target Session and
    // return the receipt a file content part cites.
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
        return { receiptId: `receipt-${++receiptSeq}`, file }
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
    ...(jobs ? { jobs: makeJobs() } : {}),
    ...(webServer
      ? {
          webServer: {
            register(route) {
              handler = route.handler
              return () => { handler = undefined }
            },
          },
        }
      : {}),
  }

  const effectiveConfig = config.pollIntervalMs === undefined
    ? { pollIntervalMs: 20, ...config }
    : config
  const defaultTarget = effectiveConfig.guildServer?.length > 0
    ? 'guild-server'
    : effectiveConfig.remote?.length > 0 ? 'p2p' : undefined
  const built = makeCtx(services, defaultTarget)
  apply(built.ctx, effectiveConfig)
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
    cancels,
    stagedFiles,
    archiveCalls,
    archived,
    cleanups,
    registry,
    presets,
    exec,
    handler: () => handler,
  }
}

async function serve(handler, observe) {
  const server = createServer((req, res) => {
    if (observe !== undefined) {
      const url = req.url ?? ''
      if (url.includes('/commissions') && !url.includes('/blobs')) {
        // Observe a copy of the body without consuming the stream the receiver reads.
        const chunks = []
        req.on('data', chunk => chunks.push(chunk))
        req.on('end', () => {
          observe({ method: req.method, url, body: Buffer.concat(chunks).toString('utf8') })
        })
      } else {
        observe({ method: req.method, url })
      }
    }
    handler()(req, res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    port,
    async close() {
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

async function withTimeout(promise, ms = 4000) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out waiting for settlement')), ms) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function waitFor(check, ms = 2000) {
  const start = Date.now()
  while (Date.now() - start < ms) {
    if (await check()) return true
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  return await check()
}

/** Record the tool result the way the host would, so a cold read can find it. */
function recordReport(receiver, session, args, value) {
  const tool = receiver.tools.get('guild_report')
  const rendered = tool.output.render(args, value)
  const blocks = tool.projectContent({ arguments: args }, { isError: false, value, content: rendered }) ?? rendered
  session.messages.push({ role: 'tool', toolCallId: `report-${session.messages.length}`, content: blocks })
  return value
}

async function sendReport(receiver, session, args) {
  const tool = receiver.tools.get('guild_report')
  const value = await tool.execute(args, { agent: { session } })
  return recordReport(receiver, session, args, value)
}

async function runReport(receiver, session, args) {
  const outcome = args?.outcome ?? 'completed'
  if (outcome === 'completed') {
    try {
      await sendReport(receiver, session, { outcome: 'accepted', summary: '已接受本轮委托' })
    } catch (error) {
      if (!/accepted|已经回报过/u.test(String(error?.message))) throw error
    }
  }
  return sendReport(receiver, session, args)
}

/** The receiver session created by the nth publish, from fixture internals. */
function receiverSession(receiver, index = 0) {
  const created = receiver.created[index]
  assert.ok(created?.sessionId !== undefined, `receiver publish #${index + 1} has not created a session`)
  return receiver.sessions.get(created.sessionId)
}


/** Create a receiver + server + publisher, and clean all three up after the test. */
async function pair(t, { receiverConfig = {}, publisherConfig = {}, publisherOptions = {}, receiverWorkspaces } = {}) {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-remote-'))
  const requests = []
  const receiverKey = keysModule.loadOrCreateIdentity({ file: join(tmp, 'win.pem') })
  const publisherKey = keysModule.loadOrCreateIdentity({ file: join(tmp, 'linux.pem') })
  const receiver = makeFixture({
    config: {
      defaultPermissionPreset: 'read-only',
      ...receiverConfig,
      receiver: {
        enabled: true,
        nodeId: 'win',
        nodeName: '渲染机',
        description: '渲染节点（测试）',
        privateKeyFile: join(tmp, 'win.pem'),
        path: '/guild/v1',
        ledgerFile: join(tmp, 'ledger.json'),
        blobDir: join(tmp, 'blobs'),
        tempDir: join(tmp, 'tmp-files'),
        ...(receiverConfig.receiver ?? {}),
      },
      // Trusted publisher identity lives in remote[]: the receiver accepts its
      // signed requests but never calls it back, so no url is required.
      remote: [
        { id: HUB_ID, name: '开发机', publicKey: publisherKey.publicKeyBase64 },
        ...((receiverConfig.remote ?? []).map(entry => ({ ...entry }))),
      ],
    },
    workspaces: receiverWorkspaces ?? [
      { id: 'w-video', title: 'video', path: '/ws/video' },
      { id: 'w-audio', title: 'audio', path: '/ws/audio' },
    ],
    webServer: true,
  })
  const server = await serve(receiver.handler, request => requests.push(request))
  const publisher = makeFixture({
    config: {
      defaultPermissionPreset: null,
      ...publisherConfig,
      receiver: {
        enabled: false,
        nodeId: HUB_ID,
        nodeName: '开发机',
        description: '开发机（测试）',
        privateKeyFile: join(tmp, 'linux.pem'),
        tempDir: join(tmp, 'tmp-files'),
        ...(publisherConfig.receiver ?? {}),
      },
      remote: [
        {
          id: 'win',
          name: '渲染机',
          url: `http://127.0.0.1:${server.port}`,
          publicKey: receiverKey.publicKeyBase64,
          reconnectMinMs: 50,
          reconnectMaxMs: 100,
          timeoutMs: 2000,
          connectTimeoutMs: 1000,
          idleTimeoutMs: 5000,
          // A caller may override this entry (same id) or append extra targets.
          ...((publisherConfig.remote ?? []).find(entry => entry.id === 'win') ?? {}),
        },
        ...(publisherConfig.remote ?? []).filter(entry => entry.id !== 'win'),
      ],
    },
    workspaces: [{ id: 'local', title: 'guild', path: '/ws/local' }],
    initialSessions: [['S1', '/ws/local']],
    ...publisherOptions,
  })
  t.after(async () => {
    for (const cleanup of [...publisher.cleanups, ...receiver.cleanups]) {
      try {
        cleanup()
      } catch {
        // Best effort.
      }
    }
    await server.close()
    await rm(tmp, { recursive: true, force: true })
  })
  return {
    tmp,
    receiver,
    publisher,
    server,
    requests,
    keys: { receiver: receiverKey, publisher: publisherKey },
    auth: authFor(publisherKey, HUB_ID),
  }
}

async function freePort() {
  const probe = createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  return port
}

async function waitForHealth(peer, auth, attempts = 100) {
  let last
  for (let index = 0; index < attempts; index += 1) {
    try {
      return await client.requestJson(peer, { route: '/health', auth })
    } catch (error) {
      last = error
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  throw last
}

/** The outbound credential this node signs with. */
function authFor(identity, nodeId) {
  return {
    mode: 'ed25519',
    nodeId,
    privateKey: identity.privateKey,
    fingerprint: identity.fingerprint,
    publicKey: identity.publicKeyBase64,
  }
}

function unitSession(id, messages = []) {
  return {
    id,
    messages,
    deriveMessages() {
      return messages
    },
  }
}

function recordMessage(record) {
  return { role: 'tool', content: [records.recordBlock(record)] }
}

function commissionRecordFor(commissionId, owner, sessionId) {
  return records.recordOf({
    kind: records.RECORD_KIND.Commission,
    commissionId,
    clientSessionId: 'S1',
    ...(sessionId === undefined ? {} : { commissionSessionId: sessionId }),
    workspace: 'video',
    workspacePath: '/ws/video',
    sandboxPermission: 'read-only',
    delivery: 'remote',
    round: 1,
    extra: {
      remote: {
        role: 'agent',
        node: owner,
        nodeName: owner,
        commissionId,
      },
    },
  })
}

function reportRecordFor(commissionId, summary) {
  return records.recordOf({
    kind: records.RECORD_KIND.Report,
    commissionId,
    round: 1,
    outcome: 'completed',
    summary,
  })
}

/** A minimal receiver control for ledger/auth cases that need an exact entry table. */
function makeUnitReceiver({ perNode = true, entries = [], sessions = [] } = {}) {
  const sessionMap = new Map(sessions.map(session => [String(session.id), session]))
  const byAgent = new Map()
  const cached = new Map()
  const prompts = []
  const archived = []
  const unarchiveCalls = []
  const cache = {
    byAgent: id => byAgent.get(String(id)),
    get: id => cached.get(String(id)),
    add(record) {
      const id = String(record.id)
      cached.set(id, record)
      if (typeof record.commissionSessionId === 'string' && record.commissionSessionId !== '') {
        byAgent.set(record.commissionSessionId, record)
      }
    },
    patch(id, changes) {
      const current = cached.get(String(id))
      if (current === undefined) return undefined
      const next = { ...current, ...changes }
      cached.set(String(id), next)
      if (typeof next.commissionSessionId === 'string' && next.commissionSessionId !== '') {
        byAgent.set(next.commissionSessionId, next)
      }
      return next
    },
  }
  const controller = {
    async prompt(request) {
      prompts.push(request)
      return { accepted: true }
    },
    async state() {
      return { running: false, active: true }
    },
    async events() {
      return { records: [] }
    },
  }
  const ledgerEntries = new Map(entries.map(([id, entry]) => [String(id), entry]))
  const control = receiverModule.createRemoteControl({
    settings: {
      receiver: {
        maxFilesPerSet: 20,
        maxFileSetBytes: 1024 * 1024,
        acceptFiles: true,
      },
    },
    logger: { info() {}, warn() {} },
    controller,
    registry: {
      async unarchiveSession(id) {
        unarchiveCalls.push(String(id))
        const index = archived.indexOf(String(id))
        if (index >= 0) archived.splice(index, 1)
      },
      archiveSession(id) {
        if (!archived.includes(String(id))) archived.push(String(id))
      },
    },
    workspaces: { archivedIds: () => archived },
    sessions: {
      liveSession: async id => sessionMap.get(String(id)),
      sessionTitleOf: async () => undefined,
    },
    permissions: {},
    cache,
    ledger: { async get(id) { return ledgerEntries.get(String(id)) } },
    auth: { perNode },
    policy: {},
    identity: {},
  })
  return { control, cache, prompts, archived, unarchiveCalls }
}

const peerConfig = (port, receiverKey, overrides = {}) => ({
  id: 'win',
  name: '渲染机',
  url: `http://127.0.0.1:${port}`,
  path: '/guild/v1',
  publicKey: receiverKey.publicKeyBase64,
  timeoutMs: 2000,
  ...overrides,
})

test('config: invalid remote entries are dropped; token and server flags are refused', () => {
  const settings = configModule.normalizeConfig({
    remote: [
      { id: 'bad id', name: 'x', url: 'http://localhost:1', publicKey: 'x' },
      { id: 'ok', name: 'ok', url: 'http://localhost:2/', publicKey: 'x', timeoutMs: 2000 },
      { id: 'legacy', name: 'legacy', url: 'http://localhost:3', token: 'legacy-token-123456' },
      { id: 'srv', name: 'srv', url: 'http://localhost:4', server: true },
    ],
  })
  assert.equal(settings.remote.length, 2, 'the valid entry and the token entry survive; bad id and server flag do not')
  assert.deepEqual(settings.remote.map(entry => entry.id), ['ok', 'legacy'])
  assert.equal(settings.remote[0].url, 'http://localhost:2')
  assert.ok(settings.remoteErrors.some(message => message.includes('的 id "bad id" 无效')))
  assert.ok(settings.remoteErrors.some(message => message.includes('静态令牌认证已移除')))
  assert.ok(settings.remoteErrors.some(message => message.includes('设置了 server 标志')))

  const tokenOnly = configModule.normalizeConfig({
    remote: [{ id: 'legacy', name: 'legacy', url: 'http://localhost:3', token: 'legacy-token-123456' }],
  })
  assert.equal(tokenOnly.remote.length, 1, 'a remote entry without a public key is outbound-only')
  assert.equal(tokenOnly.remote[0].publicKey, undefined)
  assert.ok(tokenOnly.remoteErrors.some(message => message.includes('静态令牌认证已移除')))

  // Removed legacy section names are ignored, not carried into the normalized config.
  const legacy = configModule.normalizeConfig({ peers: [], control: { enabled: true } })
  assert.equal(Object.hasOwn(legacy, 'peers'), false)
  assert.equal(Object.hasOwn(legacy, 'control'), false)
  assert.equal(legacy.configErrors.some(message => message.includes('peers')), false)
})

test('discovery merges local and node workspaces with node references', async t => {
  const { publisher } = await pair(t)
  const listed = await publisher.tools.get('guild_list_workspaces').execute({}, publisher.exec())
  assert.equal(listed.workspaces[0].id, 'local')
  assert.equal(listed.workspaces[0].current, true)
  const remote = listed.workspaces.find(workspace => workspace.node === 'win')
  assert.equal(remote.node, 'win')
  assert.equal(remote.current, false)
  assert.deepEqual(Object.keys(remote).sort(), ['current', 'description', 'id', 'implementation', 'node', 'title'])
  assert.equal(listed.nodes.find(node => node.id === remote.node)?.name, '渲染机')
  assert.deepEqual(Object.keys(listed.nodes[0]).sort(), ['id', 'implementation', 'name', 'url'])
})

test('unavailable nodes are omitted from discovery instead of reported with status', async t => {
  const { publisher } = await pair(t, {
    publisherConfig: {
      remote: [{
        id: 'down',
        name: '离线机',
        url: 'http://127.0.0.1:1',
        timeoutMs: 200,
        connectTimeoutMs: 200,
      }],
    },
  })
  const listed = await publisher.tools.get('guild_list_workspaces').execute({}, publisher.exec())
  assert.deepEqual(listed.nodes.map(node => node.id), ['win'])
  assert.equal(listed.workspaces.some(workspace => workspace.node === 'down'), false)
  assert.equal(Object.hasOwn(listed.nodes[0], 'ok'), false)
  assert.equal(Object.hasOwn(listed.nodes[0], 'workspaceCount'), false)
  assert.equal(Object.hasOwn(listed.nodes[0], 'error'), false)
})

test('a guild-server publish reads the envelope and server commissionId, filters by group, and shows node groups', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-server-publish-'))
  const paths = []
  const availableBodies = []
  let publishBody
  const publishBodies = []
  let queryBody
  let appendBody
  let resumeBody
  let reportBody
  const commissions = new Map()
  let blobBytes = 0
  let blobDigest
  let firstPublishBody
  let firstPublishData
  const missingIds = new Set()
  let seq = 0
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://guild.local')
    paths.push(`${req.method} ${url.pathname}`)
    const respond = (status, payload) => {
      const text = `${JSON.stringify(payload)}\n`
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
      res.end(text)
    }
    const ok = (status, data) => respond(status, { code: '', error: null, traceId: null, data })
    const fail = (status, code, error, traceId = 'trace-test') => respond(status, { code, error, traceId })
    const readBody = done => {
      const chunks = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => done(Buffer.concat(chunks)))
    }
    if (req.method === 'GET' && url.pathname === '/guild/v1/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write('event: ready\ndata: {"node":{"id":"guild-hub","name":"社区公会"},"description":"hub"}\n\n')
      return
    }
    if (req.method === 'POST' && url.pathname === '/guild/v1/availableNodes') {
      readBody(buffer => {
        availableBodies.push(JSON.parse(buffer.toString('utf8')))
        ok(200, {
          nodes: [{
            id: 'winbox',
            name: '渲染机',
            description: '渲染节点',
            groups: ['render-team', 'ops'],
            workspaces: [{
              id: 'winbox/w-video',
              title: 'video',
              description: '视频渲染工作区',
              descriptionUpdatedAt: '2026-12-20T00:00:00.000Z',
            }],
          }],
        })
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/guild/v1/blobs') {
      readBody(buffer => {
        blobBytes = buffer.length
        blobDigest = `sha256:${createHash('sha256').update(buffer).digest('hex')}`
        ok(201, { digest: blobDigest, bytes: blobBytes })
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/guild/v1/commissions/publish') {
      readBody(buffer => {
        publishBody = JSON.parse(buffer.toString('utf8'))
        publishBodies.push(publishBody)
        if (firstPublishBody !== undefined
          && JSON.stringify(firstPublishBody) === JSON.stringify(publishBody)) {
          ok(200, { ...firstPublishData, duplicate: true })
          return
        }
        seq += 1
        const commissionId = `q-hub-${seq}`
        commissions.set(commissionId, {
          commissionId,
          status: 'in_progress',
          round: 1,
          group: publishBody.group ?? 'primary-group',
          access: publishBody.access,
        })
        const data = {
          commissionId,
          duplicate: false,
          notes: ['由 Hub 转发'],
          relay: { originNodeId: 'linux', targetNodeId: 'winbox' },
        }
        if (firstPublishBody === undefined) {
          firstPublishBody = publishBody
          firstPublishData = data
        }
        ok(201, data)
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/guild/v1/commissions') {
      readBody(buffer => {
        queryBody = JSON.parse(buffer.toString('utf8'))
        const ids = Array.isArray(queryBody.commissionIds) ? queryBody.commissionIds : []
        ok(200, {
          commissions: ids.map(id => missingIds.has(id)
            ? { commissionId: id, status: 'missing', code: 'not-found', error: 'gone from the hub ledger' }
            : commissions.get(id) ?? {
                commissionId: id,
                status: 'in_progress',
                round: 1,
                group: 'primary-group',
                access: '750',
              }),
        })
      })
      return
    }
    const action = /^\/guild\/v1\/commissions\/([^/]+)\/(append|resume|report)$/u.exec(url.pathname)
    if (req.method === 'POST' && action !== null) {
      readBody(buffer => {
        const body = JSON.parse(buffer.toString('utf8'))
        if (action[2] === 'append') {
          appendBody = body
          ok(200, {})
        } else if (action[2] === 'resume') {
          resumeBody = body
          ok(200, { restored: false, delivered: true })
        } else {
          reportBody = body
          ok(200, {})
        }
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/guild/v1/missing') {
      readBody(() => fail(404, 'not-found', 'gone', 'trace-404'))
      return
    }
    if (req.method === 'POST' && url.pathname === '/guild/v1/bad-envelope') {
      readBody(() => respond(200, { code: 'conflict', error: 'same content', traceId: 'trace-200' }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/guild/v1/legacy') {
      readBody(() => respond(200, { ok: true, protocol: 1, nodes: [] }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/guild/v1/bad-envelope/commissions/publish') {
      readBody(() => respond(200, { code: 'conflict', error: 'same content', traceId: 'trace-200' }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/guild/v1/legacy/commissions/publish') {
      readBody(() => respond(200, { ok: true, protocol: 1, commissionId: 'q-legacy', sessionId: 'S1' }))
      return
    }
    fail(404, 'not-found', 'not found')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const publisher = makeFixture({
    config: {
      receiver: {
        enabled: false,
        nodeId: 'linux',
        nodeName: '开发机',
        description: '发起端描述（自由文本）',
        privateKeyFile: join(tmp, 'linux.pem'),
      },
      guildServer: [{
        id: 'win',
        name: '渲染机',
        url: `http://127.0.0.1:${server.address().port}`,
        path: '/guild/v1',
        timeoutMs: 2000,
        connectTimeoutMs: 1000,
        idleTimeoutMs: 5000,
        reconnectMinMs: 50,
        reconnectMaxMs: 100,
      }],
    },
    workspaces: [{ id: 'local', title: 'guild', path: '/ws/local' }],
    initialSessions: [['S1', '/ws/local']],
  })
  t.after(async () => {
    for (const cleanup of publisher.cleanups) {
      try { cleanup() } catch {}
    }
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    await rm(tmp, { recursive: true, force: true })
  })
  const listed = await publisher.tools.get('guild_list_workspaces').execute({}, publisher.exec())
  const remoteRow = listed.workspaces.find(workspace => workspace.node === 'win')
  assert.equal(remoteRow.id, 'w-video', 'the workspace row carries only the workspace id; the node reference is separate')
  assert.equal(remoteRow.routingId, 'winbox/w-video', 'the server routing key is exposed for disambiguation')
  assert.equal(remoteRow.description, '视频渲染工作区')
  assert.equal(remoteRow.descriptionUpdatedAt, '2026-12-20T00:00:00.000Z')
  assert.deepEqual(
    Object.keys(remoteRow).sort(),
    ['current', 'description', 'descriptionUpdatedAt', 'id', 'implementation', 'node', 'routingId', 'title'],
  )
  assert.deepEqual(listed.nodes[0].groups, ['render-team', 'ops'])
  const availableBody = availableBodies.at(-1)
  assert.equal(Object.hasOwn(availableBody, 'group'), false, 'an omitted group filter is not sent')
  assert.deepEqual(availableBody.bom.nodes.groups, [], 'groups are requested through the bom tree')
  assert.equal(availableBody.bom.nodes.workspaces.id, '')
  assert.equal(availableBody.bom.nodes.workspaces.title, '')
  assert.equal(
    Object.hasOwn(availableBody.bom.nodes.workspaces, 'descriptionUpdatedAt'),
    false,
    'the BOM does not request workspace fields the community server does not expose',
  )
  assert.equal(
    Object.hasOwn(availableBody.bom.nodes.workspaces, 'description'),
    false,
    'workspace descriptions are a recorded server gap, not a silent BOM request',
  )
  await publisher.tools.get('guild_list_workspaces').execute({ group: 'render-team' }, publisher.exec())
  assert.equal(availableBodies.at(-1).group, 'render-team', 'the group filter is a request field, not a bom leaf')

  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video', commission: 'x', title: 'x',
  }, publisher.exec())
  assert.deepEqual(Object.keys(published), ['commission'], 'publish returns only the public Commission snapshot')
  const commission = published.commission
  assert.equal(commission.commissionId, 'q-hub-1', 'the server-generated commission id is used')
  assert.equal(commission.title, 'x')
  assert.equal(commission.status, 'in_progress')
  assert.equal(commission.round, 1)
  assert.equal(commission.delivery, 'job')
  assert.equal(Object.hasOwn(commission, 'commissionSessionId'), false, 'internal ids never enter the public result')
  assert.equal(Object.hasOwn(commission, 'sessionId'), false)
  assert.equal(commission.sandboxPermission, undefined, 'the granted permission has no wire outlet')
  assert.equal(commission.extra.group, 'primary-group', 'the server-resolved effective group is stored')
  assert.deepEqual(commission.extra.access, '750')
  assert.equal(commission.extra.remote.node, 'win', 'remote target data lives in extra')
  assert.equal(commission.extra.remote.nodeName, '渲染机')
  const collected = await publisher.tools.get('guild_collect').execute({ commissionId: commission.commissionId }, publisher.exec())
  assert.deepEqual(Object.keys(collected), ['commission'])
  assert.equal(collected.commission.extra.remote.node, 'win')
  assert.equal(collected.commission.extra.group, 'primary-group')
  assert.deepEqual(collected.commission.extra.access, '750')
  assert.equal(collected.commission.status, 'in_progress')
  assert.equal(collected.commission.round, 1)
  assert.equal(publishBody.client.description, '发起端描述（自由文本）')
  assert.equal(publishBody.workspace, 'winbox/w-video', 'the wire keeps the server routing key separate from the public workspace id')
  assert.equal(publishBody.client.nodeId, 'linux')
  assert.equal(publishBody.client.nodeName, '开发机')
  assert.equal(publishBody.client.sessionId, 'S1')
  assert.equal(Object.hasOwn(publishBody, 'protocol'), false, 'the version is carried only by the path prefix')
  assert.equal(Object.hasOwn(publishBody, 'commissionId'), false, 'the hub generates the commission id')
  assert.equal(Object.hasOwn(publishBody, 'group'), false, 'an omitted group is resolved by the server')
  assert.deepEqual(publishBody.access, '750')
  assert.equal(Object.hasOwn(publishBody, 'guild'), false, 'the plugin leaves guild to the server')
  assert.equal(Object.hasOwn(publishBody, 'initiator'), false, 'initiator is gone from the wire')
  assert.equal(Object.hasOwn(publishBody, 'mode'), false, 'mode is gone from the wire')
  assert.equal(Object.hasOwn(publishBody, 'selection'), false, 'selection is gone from the wire')
  assert.deepEqual(publishBody.routing, { reason: TEST_ROUTING.reason, source: TEST_ROUTING.source })
  assert.equal(Object.hasOwn(publishBody, 'workspaceDescriptionUpdatedAt'), false, 'publish does not carry workspace description timestamps')
  assert.equal(Object.hasOwn(publishBody, 'confirmedByUser'), false)
  assert.equal(Object.hasOwn(publishBody, 'rule'), false)
  assert.deepEqual(Object.keys(queryBody).sort(), ['bom', 'commissionIds'], 'the query carries only ids and the bom tree')
  assert.equal(queryBody.bom.commissions.commissionId, '')
  assert.equal(Object.hasOwn(queryBody.bom.commissions, 'sessionId'), false, 'the Commission schema has no sessionId')
  assert.deepEqual(queryBody.bom.commissions.files, { digest: '', name: '', bytes: '' }, 'the query selects file descriptors so artifact pointers resolve')
  assert.equal(queryBody.bom.commissions.group, '')
  assert.equal(queryBody.bom.commissions.access, '')
  assert.equal(queryBody.bom.commissions.code, '')
  assert.equal(queryBody.bom.commissions.error, '')
  for (const field of [
    'reportSeq',
    'acceptance',
    'question',
    'suggestedWorkspace',
    'workspaceDescriptionUpdatedAt',
    'archived',
    'running',
    'active',
    'extra',
  ]) {
    assert.equal(
      Object.hasOwn(queryBody.bom.commissions, field),
      false,
      `${field} is not exposed by the current community server query path and is not requested`,
    )
  }
  assert.equal(paths.includes('POST /guild/v1/availableNodes'), true)
  assert.equal(paths.includes('POST /guild/v1/commissions/publish'), true)
  assert.equal(paths.includes('POST /guild/v1/commissions'), true)
  assert.equal(paths.includes('GET /guild/v1/workspaces'), false, 'server mode does not use /workspaces')
  assert.equal(paths.includes('POST /guild/v1/commissions/status'), false, 'server mode does not use /commissions/status')
  assert.equal(paths.includes('GET /guild/v1/health'), false, 'publish must not probe /health')

  const duplicate = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video', commission: 'x', title: 'x',
  }, publisher.exec())
  assert.equal(duplicate.commission.commissionId, commission.commissionId, 'a duplicate replay reuses the server commission id')
  assert.equal(duplicate.commission.jobId, commission.jobId, 'a duplicate replay does not register a second report job')
  assert.equal(duplicate.commission.title, 'x')
  assert.equal(duplicate.commission.status, 'in_progress')
  assert.equal(duplicate.commission.round, 1)
  assert.equal(duplicate.commission.delivery, 'job')
  assert.match(duplicate.commission.notes.join(' '), /当前委托状态：in_progress/)
  assert.match(duplicate.commission.notes.join(' '), /幂等重放/)

  const appended = await publisher.tools.get('guild_append').execute({
    commissionId: commission.commissionId, message: 'next round',
  }, publisher.exec())
  assert.deepEqual(Object.keys(appended).sort(), ['commission', 'delivered'])
  assert.equal(appended.commission.commissionId, commission.commissionId)
  assert.equal(appended.commission.title, 'x')
  assert.equal(appended.commission.status, 'in_progress')
  assert.equal(appended.commission.round, 1, 'an in-progress append steers the open round')
  assert.equal(appended.commission.delivery, 'job')
  assert.equal(appended.delivered, true)
  assert.equal(Object.hasOwn(appended, 'commissionSessionId'), false)
  assert.equal(Object.hasOwn(appended.commission, 'commissionSessionId'), false)
  assert.equal(Object.hasOwn(appendBody, 'sessionId'), false, 'append carries no session id')
  assert.equal(Object.hasOwn(appendBody, 'commissionSessionId'), false, 'append is addressed by commissionId alone')
  assert.equal(appendBody.commissionId, commission.commissionId)
  assert.equal(appendBody.message, 'next round')
  assert.equal(appendBody.round, 1, 'an in-progress append steers the open round')
  assert.equal(paths.includes(`POST /guild/v1/commissions/${commission.commissionId}/append`), true)

  const resumed = await publisher.tools.get('guild_resume').execute({
    commissionIds: [commission.commissionId],
  }, publisher.exec())
  assert.deepEqual(resumeBody, {}, 'resume may send an empty body; the path is authoritative')
  assert.deepEqual(Object.keys(resumed), ['resumed'])
  const resumedRow = resumed.resumed[0]
  assert.deepEqual(Object.keys(resumedRow).sort(), ['commission', 'delivered', 'restored'])
  assert.equal(resumedRow.commission.commissionId, commission.commissionId)
  assert.equal(resumedRow.commission.title, 'x')
  assert.equal(resumedRow.commission.status, 'in_progress')
  assert.equal(resumedRow.commission.round, 1)
  assert.equal(resumedRow.restored, false)
  assert.equal(resumedRow.delivered, true)
  assert.equal(resumedRow.commission.commissionSessionId, undefined, 'resume data does not echo ids')
  assert.equal(Object.hasOwn(resumedRow, 'commissionSessionId'), false)
  assert.equal(Object.hasOwn(resumedRow.commission, 'commissionSessionId'), false)
  assert.equal(paths.includes(`POST /guild/v1/commissions/${commission.commissionId}/cancel`), false, 'v1 has no cancel route')
  assert.equal(paths.includes(`POST /guild/v1/commissions/${commission.commissionId}/report`), false, 'the publisher does not report')

  const spec = join(tmp, 'spec.txt')
  await writeFile(spec, 'hub-file-bytes')
  const withFile = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video', commission: 'with file', title: 'file', files: [spec],
  }, publisher.exec())
  assert.equal(withFile.commission.files[0].name, 'spec.txt')
  assert.equal(withFile.commission.files[0].bytes, Buffer.byteLength('hub-file-bytes'))
  assert.equal(withFile.commission.files[0].location.protocol, 'guild-server')
  assert.equal(withFile.commission.files[0].location.extra.digest, blobDigest)
  const publishTool = publisher.tools.get('guild_publish_commission')
  const rendered = publishTool.output.render({}, withFile)
  const durableContent = publishTool.projectContent({}, { isError: false, value: withFile, content: rendered }) ?? rendered
  const durableBlock = durableContent
    .filter(block => block.type === 'text')
    .map(block => {
      try { return JSON.parse(block.text) } catch { return undefined }
    })
    .find(block => block?.kind === 'guild.commission')
  assert.equal(durableBlock.files[0].sha256, blobDigest, 'the blob upload reads digest/bytes from data')
  assert.equal(durableBlock.files[0].location.protocol, 'guild-server')
  assert.equal(blobBytes, Buffer.byteLength('hub-file-bytes'))

  const withAcl = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video',
    commission: 'acl',
    title: 'acl',
    group: 'render-team',
    access: '740',
  }, publisher.exec())
  assert.equal(publishBodies.at(-1).group, 'render-team')
  assert.equal(publishBodies.at(-1).access, '740')
  assert.equal(withAcl.commission.extra.group, 'render-team')
  assert.equal(withAcl.commission.extra.access, '740')

  missingIds.add(withAcl.commission.commissionId)
  const missing = await publisher.tools.get('guild_collect').execute({ commissionId: withAcl.commission.commissionId }, publisher.exec())
  const missingNotes = missing.commission.notes.join(' ')
  assert.match(missingNotes, /没有这条委托/)
  assert.match(missingNotes, /gone from the hub ledger/)

  const probe = keysModule.loadOrCreateIdentity({ file: join(tmp, 'probe.pem') })
  const probePeer = {
    id: 'win',
    name: '渲染机',
    url: `http://127.0.0.1:${server.address().port}`,
    path: '/guild/v1',
    timeoutMs: 2000,
  }
  const probeAuth = authFor(probe, 'linux')
  await assert.rejects(
    () => client.requestJson(probePeer, { method: 'POST', route: '/missing', body: {}, auth: probeAuth }),
    error => {
      assert.equal(error.code, 'not-found')
      assert.equal(error.wireCode, 'not-found')
      assert.equal(error.traceId, 'trace-404')
      assert.match(error.message, /gone/)
      return true
    },
  )
  const reportResponse = await guildServerClient.report(probePeer, 'q-hub-1', {
    round: 1,
    reportSeq: 1,
    status: 'completed',
    summary: 'ok',
    artifacts: [],
  }, probeAuth)
  assert.deepEqual(reportResponse, {}, 'report returns the envelope data as an empty object')
  assert.deepEqual(reportBody, { round: 1, reportSeq: 1, status: 'completed', summary: 'ok', artifacts: [] })
  assert.equal(Object.hasOwn(reportBody, 'sessionId'), false)
  const badPeer = { ...probePeer, path: '/guild/v1/bad-envelope' }
  await assert.rejects(
    () => guildServerClient.publish(badPeer, {}, probeAuth),
    /conflict|same content/,
  )
  const legacyPeer = { ...probePeer, path: '/guild/v1/legacy' }
  await assert.rejects(
    () => guildServerClient.publish(legacyPeer, {}, probeAuth),
    /统一信封/,
    'a guild-server implementation never falls back to the legacy ok/protocol shape',
  )

  await assert.rejects(
    () => publisher.tools.get('guild_publish_commission').execute({
      workspace: 'win/w-video', commission: 'x', title: 'x', provider: 'opencode-go', model: 'deepseek-v4.1-flash',
    }, publisher.exec()),
    /远端委托始终使用目标部署的默认模型/,
  )
})

test('guild-server multi-node workspace selectors disambiguate and fail closed', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-server-multinode-'))
  const publishBodies = []
  const listedBodies = []
  const commissions = new Map()
  let seq = 0
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://guild.local')
    const respond = (status, payload) => {
      const text = `${JSON.stringify(payload)}\n`
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
      res.end(text)
    }
    const ok = (status, data) => respond(status, { code: '', error: null, traceId: null, data })
    const readBody = done => {
      const chunks = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => done(Buffer.concat(chunks)))
    }
    const prefix = url.pathname.startsWith('/guild/s/')
      ? '/guild/s/'
      : url.pathname.startsWith('/guild/t/') ? '/guild/t/' : undefined
    if (prefix === undefined) {
      respond(404, { code: 'not-found', error: 'not found', traceId: null })
      return
    }
    const owner = prefix === '/guild/s/' ? 'S' : 'T'
    const route = url.pathname.slice(prefix.length)
    if (req.method === 'GET' && route === 'events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write(`event: ready\ndata: ${JSON.stringify({
        node: { id: `hub-${owner}`, name: owner },
        description: owner,
      })}\n\n`)
      return
    }
    if (req.method === 'POST' && route === 'availableNodes') {
      readBody(buffer => {
        listedBodies.push({ owner, body: JSON.parse(buffer.toString('utf8')) })
        const nodes = owner === 'S'
          ? [
              {
                id: 'N1',
                name: '节点一',
                groups: ['render-team'],
                workspaces: [
                  { id: 'N1/main', title: 'main' },
                  { id: 'N1/solo', title: 'solo' },
                ],
              },
              {
                id: 'N2',
                name: '节点二',
                groups: ['render-team'],
                workspaces: [{ id: 'N2/main', title: 'main' }],
              },
            ]
          : [{
              id: 'N1',
              name: '镜像节点一',
              groups: ['render-team'],
              workspaces: [{ id: 'N1/main', title: 'main' }],
            }]
        ok(200, { nodes })
      })
      return
    }
    if (req.method === 'POST' && route === 'commissions/publish') {
      readBody(buffer => {
        const body = JSON.parse(buffer.toString('utf8'))
        publishBodies.push({ owner, body })
        seq += 1
        const commissionId = `q-multi-${seq}`
        commissions.set(commissionId, {
          commissionId,
          status: 'in_progress',
          round: 1,
          group: body.group ?? 'primary-group',
          access: body.access,
        })
        ok(201, { commissionId, duplicate: false, notes: [] })
      })
      return
    }
    if (req.method === 'POST' && route === 'commissions') {
      readBody(buffer => {
        const body = JSON.parse(buffer.toString('utf8'))
        const ids = Array.isArray(body.commissionIds) ? body.commissionIds : []
        ok(200, {
          commissions: ids.map(id => commissions.get(id) ?? {
            commissionId: id,
            status: 'in_progress',
            round: 1,
            group: 'primary-group',
            access: '750',
          }),
        })
      })
      return
    }
    respond(404, { code: 'not-found', error: 'not found', traceId: null })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const target = {
    url: `http://127.0.0.1:${server.address().port}`,
    timeoutMs: 2000,
    connectTimeoutMs: 1000,
    idleTimeoutMs: 5000,
    reconnectMinMs: 50,
    reconnectMaxMs: 100,
  }
  const publisher = makeFixture({
    config: {
      receiver: {
        enabled: false,
        nodeId: 'linux',
        nodeName: '开发机',
        description: '发起端',
        privateKeyFile: join(tmp, 'linux.pem'),
      },
      guildServer: [
        { id: 'S', name: '双节点服务器', url: target.url, path: '/guild/s', ...target },
        { id: 'T', name: '镜像服务器', url: target.url, path: '/guild/t', ...target },
      ],
    },
    workspaces: [{ id: 'local', title: 'guild', path: '/ws/local' }],
    initialSessions: [['S1', '/ws/local']],
  })
  t.after(async () => {
    for (const cleanup of publisher.cleanups) {
      try { cleanup() } catch {}
    }
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    await rm(tmp, { recursive: true, force: true })
  })

  const listed = await publisher.tools.get('guild_list_workspaces').execute({}, publisher.exec())
  const rows = listed.workspaces.filter(row => row.implementation === 'guild-server')
  assert.equal(rows.length, 4, 'every internal-node workspace is listed')
  const rowOf = (node, routingId) => rows.find(row => row.node === node && row.routingId === routingId)
  assert.ok(rowOf('S', 'N1/main'))
  assert.ok(rowOf('S', 'N2/main'))
  assert.ok(rowOf('T', 'N1/main'))
  assert.equal(rowOf('S', 'N1/solo').id, 'solo')
  const sMains = rows.filter(row => row.node === 'S' && row.id === 'main')
  assert.deepEqual(
    sMains.map(row => row.routingId).sort(),
    ['N1/main', 'N2/main'],
    'same-id workspaces under one server stay distinguishable through routingId',
  )
  assert.ok(sMains.every(row => row.title === 'main'))
  assert.equal(
    listed.nodes.find(node => node.id === 'S')?.groups?.[0],
    'render-team',
    'internal node groups still merge into the configured node row',
  )

  const publish = async (workspace, title) =>
    await publisher.tools.get('guild_publish_commission').execute({
      workspace,
      commission: `commission for ${workspace}`,
      title,
    }, publisher.exec())
  const assertWire = routingId => assert.equal(publishBodies.at(-1).body.workspace, routingId)

  const n1 = await publish('S/N1/main', 'n1-main')
  assertWire('N1/main')
  assert.equal(n1.commission.title, 'n1-main')
  assert.equal(n1.commission.workspace, 'main')
  const n2 = await publish('S/N2/main', 'n2-main')
  assertWire('N2/main')
  assert.equal(n2.commission.title, 'n2-main')
  assert.equal(n2.commission.workspace, 'main')
  assert.notEqual(n1.commission.commissionId, n2.commission.commissionId)
  assert.equal(n1.commission.extra.remote.node, 'S')
  assert.equal(n2.commission.extra.remote.node, 'S')

  const solo = await publish('S/N1/solo', 'solo-title')
  assertWire('N1/solo')
  assert.equal(solo.commission.workspace, 'solo')
  const bareId = await publish('solo', 'bare-solo')
  assertWire('N1/solo')
  assert.equal(bareId.commission.workspace, 'solo')
  const bareRouting = await publish('N1/solo', 'bare-routing')
  assertWire('N1/solo')
  assert.equal(bareRouting.commission.workspace, 'solo')

  const ambiguous = async (workspace, candidates) => {
    const before = publishBodies.length
    await assert.rejects(
      () => publish(workspace, 'ambiguous'),
      error => {
        for (const candidate of candidates) {
          assert.ok(
            error.message.includes(candidate),
            `error for "${workspace}" must list ${candidate}: ${error.message}`,
          )
        }
        return true
      },
    )
    assert.equal(publishBodies.length, before, `ambiguous selector "${workspace}" sends no publish request`)
  }
  await ambiguous('S/main', ['S/N1/main', 'S/N2/main'])
  await ambiguous('main', ['S/N1/main', 'S/N2/main', 'T/N1/main'])
  await ambiguous('N1/main', ['S/N1/main', 'T/N1/main'])
  assert.equal(listedBodies.length >= 2, true, 'both configured guild servers were discovered')
})

test('publish creates a peer session and the pushed report settles the local job', async t => {
  const { tmp, receiver, publisher } = await pair(t)
  const artifact = join(tmp, 'trailer.mp4')
  await writeFile(artifact, 'video-bytes')

  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video',
    commission: '渲染预告片',
    title: '渲染预告片',
    sandboxPermission: 'workspace-write',
  }, publisher.exec())
  const commission = published.commission
  assert.match(commission.notes.join('\n'), /渲染机/)
  assert.equal(commission.extra.remote.node, 'win', 'remote target data lives in extra')
  assert.equal(commission.extra.remote.nodeName, '渲染机')
  assert.equal(commission.extra.group, undefined, 'a direct commission has no ACL group')
  assert.equal(commission.extra.access, '700', 'a direct commission zeroes the group digit')
  assert.equal(commission.sandboxPermission, 'read-only', 'the applied peer default is reported as granted')
  assert.equal(commission.title, '渲染预告片')
  assert.equal(commission.status, 'in_progress')
  assert.equal(commission.round, 1)
  assert.equal(commission.delivery, 'job')
  assert.equal(Object.hasOwn(commission, 'commissionSessionId'), false, 'internal ids never enter the public result')
  assert.equal(receiver.created.length, 1)
  assert.equal(receiver.created[0].workspaceId, 'w-video')
  const agent = receiverSession(receiver)
  assert.match(agent.id, /^R/)
  assert.equal(agent.preset, 'read-only', 'the peer default is applied, not the requested permission')
  assert.match(receiver.prompts[0].content[0].text, /远端执行规则/)
  assert.match(receiver.prompts[0].content[0].text, /guild-receive/)
  assert.match(receiver.prompts[0].content[0].text, /commissionClient 请求权限 "workspace-write"/)
  assert.match(agent.title, /渲染预告片.*来自 另一台机器/)

  const reported = await runReport(receiver, agent, {
    summary: '渲染完成',
    artifacts: [{ path: artifact, description: '成片' }],
  })
  assert.equal(reported.delivery, 'remote')
  const outcome = await withTimeout(publisher.services.jobs.settled(commission.jobId))
  assert.equal(outcome.status, 'completed')
  assert.match(outcome.result, /渲染完成/)
  assert.match(outcome.result, /渲染机/)
  assert.match(outcome.result, /trailer\.mp4/)
  assert.match(outcome.result, /来自远端节点/)

  const collected = await publisher.tools.get('guild_collect').execute({ commissionId: commission.commissionId }, publisher.exec())
  assert.deepEqual(Object.keys(collected).sort(), ['commission', 'report'])
  assert.equal(collected.commission.status, 'completed')
  assert.equal(collected.commission.title, '渲染预告片')
  assert.equal(collected.report.summary, '渲染完成')
  assert.equal(collected.commission.extra.remote.nodeName, '渲染机')
  assert.equal(collected.commission.commissionSessionId, undefined)
  assert.equal(collected.report.artifacts[0].file, 0)
  assert.equal(collected.report.artifacts[0].description, '成片')
  assert.equal(collected.report.files[0].name, 'trailer.mp4')
  assert.equal(collected.report.files[0].bytes, Buffer.byteLength('video-bytes'))
})

test('remote append carries a file into the existing agent session', async t => {
  const { tmp, receiver, publisher } = await pair(t)
  const patch = join(tmp, 'patch.diff')
  await writeFile(patch, 'diff-bytes')
  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video', commission: 'x', title: 'x',
  }, publisher.exec())
  const appended = await publisher.tools.get('guild_append').execute({
    commissionId: published.commission.commissionId, message: 'apply this', files: [patch],
  }, publisher.exec())
  assert.deepEqual(Object.keys(appended).sort(), ['commission', 'delivered'])
  assert.equal(appended.commission.commissionId, published.commission.commissionId)
  assert.equal(appended.commission.round, 1)
  assert.equal(appended.commission.status, 'in_progress')
  assert.equal(appended.delivered, true)
  assert.equal(Object.hasOwn(appended.commission, 'commissionSessionId'), false)
  assert.equal(appended.commission.files[0].name, 'patch.diff')
  const last = receiver.prompts.at(-1)
  assert.equal(last.content.filter(block => block.type === 'file').length, 1)
  const block = last.content.filter(item => item.type === 'text').map(item => {
    try { return JSON.parse(item.text) } catch { return undefined }
  }).find(item => item?.kind === 'guild.commission')
  assert.equal(block.files[0].name, 'patch.diff')
})

test('remote publish and report carry real files across the peer link', async t => {
  const { tmp, receiver, publisher } = await pair(t)
  const spec = join(tmp, 'spec.txt')
  await writeFile(spec, 'commission-file-bytes')
  const artifact = join(tmp, 'clip.bin')
  await writeFile(artifact, 'report-file-bytes')

  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video',
    commission: '带文件',
    title: '带文件',
    files: [spec],
  }, publisher.exec())
  assert.equal(published.commission.files.length, 1)
  assert.equal(published.commission.files[0].name, 'spec.txt')
  assert.equal(published.commission.files[0].bytes, Buffer.byteLength('commission-file-bytes'))
  assert.equal(receiver.stagedFiles.some(file => file.name === 'spec.txt'), true)
  const agent = receiverSession(receiver)
  assert.equal(receiver.prompts[0].content.filter(block => block.type === 'file').length, 1)
  assert.match(receiver.prompts[0].content[0].text, /spec\.txt/)

  const reported = await runReport(receiver, agent, {
    summary: '完成',
    files: [artifact],
  })
  assert.equal(reported.files.length, 1)
  const outcome = await withTimeout(publisher.services.jobs.settled(published.commission.jobId))
  assert.equal(outcome.status, 'completed')
  assert.match(outcome.result, /clip\.bin/)
  assert.equal(publisher.stagedFiles.some(file => file.name === 'clip.bin'), true)
  const fileMessage = publisher.sessions.get('S1').messages.find(message =>
    message.role === 'user' && Array.isArray(message.content) && message.content.some(block => block.type === 'file'))
  assert.ok(fileMessage, 'the publisher receives a message with the file part')
  assert.match(String(fileMessage.source.rpcId), /:files$/)
})

test('a guild-server downlink creates the agent session and reports over HTTP', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-hub-receive-'))
  keysModule.loadOrCreateIdentity({ file: join(tmp, 'win.pem') })
  let stream
  const reports = []
  const appends = []
  const resumes = []
  const hub = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://hub.local')
    const respond = (status, data) => {
      const text = `${JSON.stringify({ code: '', error: null, traceId: null, data })}\n`
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
      res.end(text)
    }
    const readBody = done => {
      const chunks = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => done(Buffer.concat(chunks)))
    }
    if (req.method === 'GET' && url.pathname === '/guild/v1/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      stream = res
      res.write('event: ready\ndata: {"node":{"id":"hub","name":"Hub"},"description":"hub"}\n\n')
      return
    }
    if (req.method === 'POST' && url.pathname === '/guild/v1/blobs') {
      readBody(buffer => {
        const digest = `sha256:${createHash('sha256').update(buffer).digest('hex')}`
        respond(200, { digest, bytes: buffer.length })
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/guild/v1/commissions/q-hub-in/report') {
      readBody(buffer => {
        reports.push(JSON.parse(buffer.toString('utf8')))
        respond(200, {})
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/guild/v1/commissions/q-hub-in/append') {
      readBody(buffer => {
        appends.push(JSON.parse(buffer.toString('utf8')))
        respond(200, {})
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/guild/v1/commissions/q-hub-in/resume') {
      readBody(buffer => {
        resumes.push(JSON.parse(buffer.toString('utf8')))
        respond(200, { restored: true, delivered: true })
      })
      return
    }
    respond(404, null)
  })
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve))
  const hubPort = hub.address().port
  const receiver = makeFixture({
    config: {
      defaultPermissionPreset: 'read-only',
      receiver: {
        enabled: true,
        nodeId: 'win',
        nodeName: '渲染机',
        description: '渲染节点',
        privateKeyFile: join(tmp, 'win.pem'),
        ledgerFile: join(tmp, 'ledger.json'),
        blobDir: join(tmp, 'blobs'),
      },
      guildServer: [{
        id: 'hub',
        name: 'Hub',
        url: `http://127.0.0.1:${hubPort}`,
        path: '/guild/v1',
        timeoutMs: 2000,
        reconnectMinMs: 50,
        reconnectMaxMs: 100,
      }],
    },
    workspaces: [{ id: 'w-video', title: 'video', path: '/ws/video' }],
  })
  t.after(async () => {
    for (const cleanup of receiver.cleanups) {
      try { cleanup() } catch {}
    }
    stream?.end()
    hub.closeAllConnections?.()
    await new Promise(resolve => hub.close(resolve))
    await rm(tmp, { recursive: true, force: true })
  })
  const waitFor = async (check, ms = 2000) => {
    const start = Date.now()
    while (!check() && Date.now() - start < ms) await new Promise(resolve => setTimeout(resolve, 10))
    return check()
  }
  assert.equal(await waitFor(() => stream !== undefined), true, 'the node opens the hub event stream')

  stream.write(`event: commission.assigned\ndata: ${JSON.stringify({
    type: 'commission.assigned',
    routing: TEST_ROUTING,
    commissionId: 'q-hub-in',
    workspace: 'w-video',
    title: 'Hub 委托',
    commission: '按约定完成',
    questValue: 10,
    group: 'render-team',
    access: '750',
    sandboxPermission: 'workspace-write',
    client: { nodeId: 'linux', nodeName: '开发机', description: '发起端', sessionId: 'C1', title: '主会话' },
    guild: { nodeId: 'hub', nodeName: 'Hub', description: '社区 hub' },
    files: [],
  })}\n\n`)
  assert.equal(await waitFor(() => receiver.created.length === 1), true, 'commission.assigned creates the agent session')
  const agent = receiver.sessions.get('R1')
  assert.ok(agent)
  assert.match(String(receiver.prompts[0].content[0].text), /开发机/, 'the receiving session sees the original client')
  const assignedBlock = receiver.prompts[0].content
    .filter(block => block.type === 'text')
    .map(block => {
      try { return JSON.parse(block.text) } catch { return undefined }
    })
    .find(block => block?.kind === 'guild.commission')
  assert.equal(assignedBlock.extra.remote.guild.nodeId, 'hub', 'the block names the relaying guild')
  assert.equal(assignedBlock.extra.remote.server, 'hub', 'the block names the configured target for the report uplink')

  const artifact = join(tmp, 'hub-out.bin')
  await writeFile(artifact, 'hub-output')
  const reported = await runReport(receiver, agent, {
    summary: '完成',
    artifacts: [{ path: artifact, description: '产物' }],
  })
  assert.equal(reported.delivery, 'remote')
  assert.equal(await waitFor(() => reports.length === 2), true, 'guild_report POSTs accepted then the terminal report uplink')
  const completedReport = reports[1]
  assert.equal(reports[0].status, 'accepted')
  assert.equal(reports[0].reportSeq, 1)
  assert.equal(Object.hasOwn(completedReport, 'sessionId'), false, 'the report carries no agent session id')
  assert.equal(completedReport.round, 1)
  assert.equal(completedReport.reportSeq, 2)
  assert.equal(completedReport.status, 'completed')
  assert.equal(completedReport.summary, '完成')
  assert.deepEqual(completedReport.artifacts, [{ file: 0, description: '产物' }])
  assert.equal(completedReport.files[0].name, 'hub-out.bin')
  assert.equal(completedReport.files[0].bytes, Buffer.byteLength('hub-output'))
  assert.equal(completedReport.files[0].location.protocol, 'guild-server')

  stream.write(`event: commission.appended\ndata: ${JSON.stringify({
    type: 'commission.appended', commissionId: 'q-hub-in', message: '再来一轮', round: 2,
  })}\n\n`)
  assert.equal(await waitFor(() => receiver.prompts.length >= 2), true, 'commission.appended wakes the same session')
  assert.match(String(receiver.prompts.at(-1).content[0].text), /再来一轮/)
  const appendBlock = receiver.prompts.at(-1).content
    .filter(block => block.type === 'text')
    .map(block => {
      try { return JSON.parse(block.text) } catch { return undefined }
    })
    .find(block => block?.kind === 'guild.commission')
  assert.equal(appendBlock.extra.remote.guild.nodeId, 'hub')
  assert.equal(appendBlock.extra.remote.server, 'hub', 'the append block keeps the report uplink target')
  assert.equal(receiver.created.length, 1, 'append never creates a second session')
  await waitFor(() => appends.length === 0, 50)
  assert.equal(appends.length, 0, 'the receiving node does not POST append for a downlink append')

  await runReport(receiver, agent, { summary: '第二轮完成' })
  assert.equal(await waitFor(() => reports.length === 4), true, 'the next round reports again')
  assert.equal(reports[3].round, 2)
  assert.equal(reports[3].reportSeq, 2)
  assert.equal(reports[3].status, 'completed')

  stream.write(`event: commission.resumed\ndata: ${JSON.stringify({ type: 'commission.resumed', commissionId: 'q-hub-in' })}\n\n`)
  assert.equal(await waitFor(() => receiver.prompts.length >= 3), true, 'commission.resumed wakes the same session')
  assert.match(String(receiver.prompts.at(-1).content[0].text), /guild resume #q-hub-in/)
  assert.equal(receiver.created.length, 1)
  assert.equal(resumes.length, 0, 'the receiving node does not POST resume for a downlink resume')

  stream.write(`event: unknown.event\ndata: ${JSON.stringify({
    type: 'unknown.event', digest: `sha256:${'a'.repeat(64)}`, name: 'x.bin', bytes: 1,
  })}\n\n`)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(receiver.created.length, 1, 'an unknown SSE event is ignored, not a new commission')
})

test('a direct publish has no guild and falls back to the authenticated principal for report files', async t => {
  const { tmp, receiver, server, keys } = await pair(t)
  const artifact = join(tmp, 'direct-report.bin')
  await writeFile(artifact, 'direct-report-bytes')
  const body = {
    commissionId: 'q-direct-ns',
    workspace: 'w-video',
    title: '直连命名空间',
    commission: 'x',
    routing: TEST_ROUTING,
    client: {
      nodeId: 'origin-box',
      nodeName: '原始 commissionClient',
      description: '只用于展示',
      sessionId: 'C1',
      title: '原始会话',
    },
  }
  const peer = peerConfig(server.port, keys.receiver)
  const created = await client.requestJson(peer, {
    method: 'POST',
    route: '/commissions',
    body,
    auth: authFor(keys.publisher, HUB_ID),
  })
  const block = receiver.prompts[0].content
    .filter(item => item.type === 'text')
    .map(item => {
      try { return JSON.parse(item.text) } catch { return undefined }
    })
    .find(item => item?.kind === 'guild.commission')
  assert.equal(Object.hasOwn(block.extra.remote, 'guild'), false)
  assert.equal(block.extra.remote.namespace, HUB_ID, 'the authenticated principal is the namespace')

  const agent = receiver.sessions.get(created.commissionSessionId)
  const reported = await runReport(receiver, agent, { summary: 'ok', files: [artifact] })
  assert.equal(reported.files.length, 1)
  assert.deepEqual(
    await readdir(join(tmp, 'blobs', 'q-direct-ns')),
    [reported.files[0].sha256.slice('sha256:'.length)],
    'report files are stored under the commission id, not the peer id',
  )
  await assert.rejects(() => readdir(join(tmp, 'blobs', HUB_ID)), /ENOENT/)
})

test('a remote commission starts at the peer default; the requested permission is only a requirement', async t => {
  const { receiver, publisher } = await pair(t, {
    receiverConfig: {
      defaultPermissionPreset: null,
      receiver: { allowedWorkspaces: ['w-video'] },
    },
    publisherConfig: { defaultPermissionPreset: null },
  })
  publisher.sessions.get('S1').preset = 'danger-full-access'

  const inherited = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video', commission: 'x', title: 'x',
  }, publisher.exec())
  assert.equal(inherited.commission.sandboxPermission, 'read-only', 'the peer has no caller permission to inherit')
  assert.equal(inherited.commission.extra.remote.node, 'win')
  assert.equal(inherited.commission.extra.remote.nodeName, '渲染机')
  assert.equal(receiverSession(receiver, 0).preset, 'read-only')

  const explicit = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video', commission: 'x', title: 'x', sandboxPermission: 'workspace-write',
  }, publisher.exec())
  assert.equal(explicit.commission.sandboxPermission, 'read-only', 'the peer default is applied, not the request')
  assert.equal(receiverSession(receiver, 1).preset, 'read-only')
  const note = String(receiver.prompts.at(-1).content[0].text)
  assert.match(note, /commissionClient 请求权限 "workspace-write"/, 'the requirement reaches the receiving session as context')
  assert.doesNotMatch(note, /本机声明的权限上限/, 'allowedPermissions was removed; no declared ceiling is sent')

  const beyond = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video', commission: 'x', title: 'x', sandboxPermission: 'danger-full-access',
  }, publisher.exec())
  assert.equal(beyond.commission.sandboxPermission, 'read-only', 'no request can raise the starting permission')
  assert.equal(receiverSession(receiver, 2).preset, 'read-only')
  assert.equal(Object.hasOwn(beyond.commission, 'commissionSessionId'), false)
})

test('exposure is configuration; the node × workspace matrix lives in the skill', async t => {
  const { receiver, publisher } = await pair(t, {
    receiverConfig: { receiver: { allowedWorkspaces: ['w-video'] } },
  })
  const listed = await publisher.tools.get('guild_list_workspaces').execute({}, publisher.exec())
  const remote = listed.workspaces.filter(workspace => workspace.node === 'win')
  assert.deepEqual(remote.map(workspace => workspace.id), ['w-video'], 'only the exposed workspace is discoverable')
  assert.equal(remote[0].path, undefined, 'a peer exposes names only, never paths')

  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video', commission: 'x', title: 'x',
  }, publisher.exec())
  assert.match(receiverSession(receiver).id, /^R/)
  assert.equal(Object.hasOwn(published.commission, 'commissionSessionId'), false)
  const text = String(receiver.prompts.at(-1).content[0].text)
  assert.match(text, /本机暴露给节点的工作区：w-video/, 'the exposure list reaches the receiving session')
  assert.match(text, new RegExp(`节点「开发机」/ ${HUB_ID}`), 'the node the matrix must be looked up for is named')
  assert.match(text, /接不接按 guild-receive skill/, 'the judgement is delegated to the skill, not code')
})

test('the same commission id is idempotent on the peer', async t => {
  const { receiver, server, keys } = await pair(t)
  const body = {
    commissionId: 'q-idempotent',
    workspace: 'w-video',
    title: '幂等',
    commission: '只创建一个会话',
    routing: TEST_ROUTING,
    sandboxPermission: 'read-only',
    client: { nodeId: 'linux', nodeName: '开发机', description: '开发机', sessionId: 'S1', title: 'client' },
    guild: {
      nodeId: 'linux',
      nodeName: '开发机',
      description: '开发机',
      publicKey: keys.publisher.publicKeyBase64,
      fingerprint: keys.publisher.fingerprint,
    },
  }
  const peer = peerConfig(server.port, keys.receiver)
  const auth = authFor(keys.publisher, HUB_ID)
  const first = await client.requestJson(peer, { method: 'POST', route: '/commissions', body, auth })
  const second = await client.requestJson(peer, { method: 'POST', route: '/commissions', body, auth })
  assert.equal(first.commissionId, 'q-idempotent')
  assert.match(first.commissionSessionId, /^R/, 'the direct wire response carries the internal session handle')
  assert.equal(first.commissionSessionId, second.commissionSessionId)
  assert.equal(second.duplicate, true)
  assert.equal(receiver.created.length, 1)
  await assert.rejects(
    () => client.requestJson(peer, { method: 'POST', route: '/commissions', body: { ...body, commission: '不同内容' }, auth }),
    /409|内容不同/,
  )
})

test('a request signed by an untrusted key fails clearly and creates nothing', async t => {
  const { receiver, server, keys, tmp } = await pair(t)
  const peer = peerConfig(server.port, keys.receiver)
  const stranger = keysModule.loadOrCreateIdentity({ file: join(tmp, 'stranger.pem') })
  await assert.rejects(
    () => client.requestJson(peer, { route: '/workspaces', auth: authFor(stranger, HUB_ID) }),
    /401|不在受信任公钥列表|签名被拒绝/,
  )
  assert.equal(receiver.created.length, 0)
})

test('an unreachable peer fails fast instead of hanging', async t => {
  const { publisher } = await pair(t, {
    publisherConfig: {
      remote: [{
        id: 'down',
        name: '离线机',
        url: 'http://127.0.0.1:1',
        timeoutMs: 500,
        connectTimeoutMs: 500,
        reconnectMinMs: 50,
        reconnectMaxMs: 100,
      }],
    },
  })
  await assert.rejects(
    () => publisher.tools.get('guild_publish_commission').execute({
      workspace: 'down/w-video', commission: 'x', title: 'x',
    }, publisher.exec()),
    /无法连接/,
  )
})

test('offline keeps the commission in_progress and surfaces a note, never an automatic failure', async t => {
  const { receiver, publisher, server } = await pair(t)
  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video', commission: 'x', title: 'x',
  }, publisher.exec())
  assert.ok(published.commission.jobId)
  await server.close()
  const collected = await publisher.tools.get('guild_collect').execute({ commissionId: published.commission.commissionId }, publisher.exec())
  assert.equal(collected.commission.status, 'in_progress')
  assert.match(collected.commission.notes.join(' '), /不可达|离线/)
  assert.equal(publisher.services.jobs.get(published.commission.jobId).status, 'running', 'no automatic failed/unknown settlement')
  assert.ok(receiver)
})

test('a declined report settles the job as failed with the reason', async t => {
  const { receiver, publisher } = await pair(t)
  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video', commission: '渲染', title: '渲染',
  }, publisher.exec())
  const agent = receiverSession(receiver)
  const declined = await runReport(receiver, agent, { outcome: 'declined', summary: '本机没有 GPU' })
  assert.equal(declined.outcome, 'declined')
  const outcome = await withTimeout(publisher.services.jobs.settled(published.commission.jobId))
  assert.equal(outcome.status, 'failed')
  assert.match(outcome.detail, /由节点 win 拒绝/)
  assert.match(outcome.detail, /没有 GPU/)
  const collected = await publisher.tools.get('guild_collect').execute({ commissionId: published.commission.commissionId }, publisher.exec())
  assert.equal(collected.commission.status, 'declined')
  assert.match(collected.commission.notes.join(' '), /没有 GPU/)
})

test('remote append opens round 2 and the next report settles the second job', async t => {
  const { receiver, publisher } = await pair(t)
  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video', commission: '第一轮', title: '两轮',
  }, publisher.exec())
  const agent = receiverSession(receiver)
  await runReport(receiver, agent, { summary: '第一轮结论' })
  await withTimeout(publisher.services.jobs.settled(published.commission.jobId))

  const appended = await publisher.tools.get('guild_append').execute({
    commissionId: published.commission.commissionId,
    message: '再补一轮',
  }, publisher.exec())
  assert.equal(appended.commission.commissionId, published.commission.commissionId)
  assert.equal(appended.commission.title, '两轮')
  assert.equal(appended.commission.status, 'in_progress')
  assert.equal(appended.commission.round, 2)
  assert.equal(appended.commission.delivery, 'job')
  assert.equal(appended.delivered, true)
  assert.ok(appended.commission.jobId)
  assert.notEqual(appended.commission.jobId, published.commission.jobId)
  assert.equal(Object.hasOwn(appended.commission, 'commissionSessionId'), false)
  assert.match(receiver.prompts.at(-1).content[0].text, /round=2/)

  await runReport(receiver, agent, { summary: '第二轮结论' })
  const outcome = await withTimeout(publisher.services.jobs.settled(appended.commission.jobId))
  assert.equal(outcome.status, 'completed')
  assert.match(outcome.result, /第二轮结论/)
  const collected = await publisher.tools.get('guild_collect').execute({ commissionId: published.commission.commissionId }, publisher.exec())
  assert.equal(collected.commission.round, 2)
  assert.equal(collected.commission.status, 'completed')
  assert.equal(collected.report.summary, '第二轮结论')
})

test('direct wire addresses commissions by commissionId; the receiver resolves the session from its ledger', async t => {
  const { receiver, publisher, requests } = await pair(t)
  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video', commission: 'x', title: 'wire',
  }, publisher.exec())
  const commissionId = published.commission.commissionId
  const agent = receiverSession(receiver)

  const collected = await publisher.tools.get('guild_collect').execute({ commissionId }, publisher.exec())
  assert.equal(collected.commission.status, 'in_progress')
  const statusRequest = requests.find(request => request.method === 'POST'
    && request.url === '/guild/v1/commissions/status')
  assert.ok(statusRequest, 'collect reads one commission through the batch query')
  assert.deepEqual(JSON.parse(statusRequest.body), { commissionIds: [commissionId] }, 'batch query carries only commission ids')

  const appended = await publisher.tools.get('guild_append').execute({ commissionId, message: 'steer' }, publisher.exec())
  assert.equal(appended.commission.round, 1)
  assert.equal(appended.delivered, true)
  assert.equal(receiver.prompts.at(-1).sessionId, agent.id, 'append resolves the existing session from the ledger')
  assert.equal(receiver.created.length, 1, 'append never creates a second session')

  const resumed = await publisher.tools.get('guild_resume').execute({ commissionIds: [commissionId] }, publisher.exec())
  assert.equal(resumed.resumed.length, 1)
  assert.equal(resumed.resumed[0].commission.commissionId, commissionId)
  assert.equal(resumed.resumed[0].commission.commissionSessionId, undefined)
  assert.equal(resumed.resumed[0].delivered, true)
  assert.equal(resumed.resumed[0].restored, false)
  assert.equal(receiver.prompts.at(-1).sessionId, agent.id, 'resume resolves the existing session from the ledger')
  assert.equal(receiver.created.length, 1, 'resume never creates a second session')

  const appendRequest = requests.find(request => request.method === 'POST'
    && request.url === `/guild/v1/commissions/${commissionId}/append`)
  const resumeRequest = requests.find(request => request.method === 'POST'
    && request.url === `/guild/v1/commissions/${commissionId}/resume`)
  assert.ok(appendRequest)
  assert.ok(resumeRequest)
  assert.deepEqual(JSON.parse(appendRequest.body), { commissionId, message: 'steer', round: 1 }, 'append sends no session id')
  assert.deepEqual(JSON.parse(resumeRequest.body), { commissionId }, 'resume sends only the commission id')
  for (const request of requests) {
    assert.equal(request.url.includes('commissionSessionId'), false, `no session id in ${request.method} ${request.url}`)
    if (typeof request.body === 'string' && request.body !== '') {
      const body = JSON.parse(request.body)
      assert.equal(Object.hasOwn(body, 'commissionSessionId'), false, `no session id in ${request.method} ${request.url} body`)
    }
  }
})

test('a rebuilt remote record whose peer was removed fails collect with a clear note', async t => {
  const fixture = makeFixture({
    config: { defaultPermissionPreset: null, remote: [] },
    workspaces: [{ id: 'local', title: 'guild', path: '/ws/local' }],
    initialSessions: [['S1', '/ws/local']],
  })
  t.after(() => {
    for (const cleanup of fixture.cleanups) cleanup()
  })
  fixture.sessions.get('S1').messages.push({
    role: 'tool',
    content: [{
      type: 'text',
      text: JSON.stringify({
        kind: 'guild.commission',
        commissionId: 'q-old',
        clientSessionId: 'S1',
        commissionSessionId: 'R9',
        workspace: 'video',
        workspacePath: '/ws/video',
        sandboxPermission: 'read-only',
        implementation: 'p2p',
        round: 1,
        delivery: 'job',
        jobId: 'j-old',
        extra: { remote: { role: 'client', node: 'win', nodeName: '渲染机', commissionId: 'q-old' } },
      }),
    }],
  })
  const collected = await fixture.tools.get('guild_collect').execute({ commissionId: 'q-old' }, fixture.exec())
  assert.equal(collected.commission.status, 'in_progress')
  assert.equal(collected.commission.extra.remote.node, 'win')
  assert.equal(collected.commission.extra.remote.nodeName, '渲染机')
  assert.equal(Object.hasOwn(collected.commission, 'node'), false)
  assert.match(collected.commission.notes.join(' '), /不在本机 remote\/guildServer 配置/)
})

test('a remote-only publisher without a local workspace registry still discovers and publishes', async t => {
  const { receiver, publisher } = await pair(t, { publisherOptions: { omitRegistry: true } })
  const listed = await publisher.tools.get('guild_list_workspaces').execute({}, publisher.exec())
  assert.equal(Object.hasOwn(listed, 'localError'), false)
  assert.equal(listed.workspaces.some(workspace => workspace.implementation === 'local'), false)
  assert.ok(listed.workspaces.some(workspace => workspace.node === 'win'))
  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video', commission: 'x', title: 'x',
  }, publisher.exec())
  assert.match(published.commission.notes.join('\n'), /渲染机/)
  assert.match(receiverSession(receiver).id, /^R/)
  assert.equal(Object.hasOwn(published.commission, 'commissionSessionId'), false)
})

test('each implementation resolves only its own workspace targets', async t => {
  const { publisher } = await pair(t)
  const publish = (implementation, workspace) => publisher.tools.get('guild_publish_commission').execute(
    { implementation, workspace, commission: 'x', title: 'x' },
    publisher.exec(),
  )
  const localRemote = await publish('local', 'win/w-video').then(() => undefined, error => error)
  assert.match(localRemote.message, /未知工作区/)
  assert.doesNotMatch(localRemote.message, /远端|p2p|guild-server/, 'local errors must not mention remote implementations')

  const localBare = await publish('local', 'w-video').then(() => undefined, error => error)
  assert.match(localBare.message, /未知工作区/)

  const p2pLocal = await publish('p2p', 'local').then(() => undefined, error => error)
  assert.match(p2pLocal.message, /未知工作区/)
  assert.doesNotMatch(p2pLocal.message, /local（|guild-server/, 'p2p errors must not mention local or server targets')
  assert.equal(publisher.created.length, 0, 'no implementation creates a session for a foreign target')
})

test('the sender pre-checks files against its own receiver limits before uploading', async t => {
  const { tmp, receiver, publisher } = await pair(t, {
    publisherConfig: { receiver: { maxFileBytes: 4 } },
  })
  const file = join(tmp, 'too-big.bin')
  await writeFile(file, 'more-than-four-bytes')
  await assert.rejects(
    () => publisher.tools.get('guild_publish_commission').execute({
      workspace: 'win/w-video', commission: 'x', title: 'x', files: [file],
    }, publisher.exec()),
    /单文件上限|receiver\.maxFileBytes/,
  )
  assert.equal(receiver.created.length, 0, 'nothing is created when the local pre-check fails')
  assert.equal(receiver.stagedFiles.length, 0, 'no bytes are uploaded when the local pre-check fails')
})

test('the receiver re-checks files against its own receiver limits', async t => {
  const { tmp, receiver, publisher } = await pair(t, {
    receiverConfig: { receiver: { maxFilesPerSet: 1 } },
  })
  const first = join(tmp, 'one.txt')
  const second = join(tmp, 'two.txt')
  await writeFile(first, 'one')
  await writeFile(second, 'two')
  await assert.rejects(
    () => publisher.tools.get('guild_publish_commission').execute({
      workspace: 'win/w-video', commission: 'x', title: 'x', files: [first, second],
    }, publisher.exec()),
    /文件数量过多|文件过多|maxFilesPerSet/,
  )
  assert.equal(receiver.created.length, 0, 'the receiver rejects the set before creating a session')
})

test('p2p uses status polling instead of SSE and never requests /events', async t => {
  const { receiver, publisher, requests } = await pair(t, { publisherConfig: { pollIntervalMs: 30 } })
  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video', commission: 'poll', title: 'poll',
  }, publisher.exec())
  const agent = receiverSession(receiver)
  await runReport(receiver, agent, { summary: 'polled result' })
  const outcome = await withTimeout(publisher.services.jobs.settled(published.commission.jobId))
  assert.equal(outcome.status, 'completed')
  assert.match(outcome.result, /polled result/)
  assert.equal(requests.some(request => request.url?.includes('/events') ?? false), false, 'p2p must not use SSE')
  assert.ok(requests.some(request => request.method === 'POST'
    && request.url === '/guild/v1/commissions/status'), 'p2p polling reconciles through the status endpoint')
})

test('config: receiver.listen requires a concrete interface and a valid port', () => {
  const base = {
    enabled: true,
    nodeId: 'hub',
  }
  const trust = { remote: [{ id: 'win', publicKey: 'peer-public-key' }] }
  const valid = configModule.normalizeConfig({
    ...trust,
    receiver: { ...base, listen: { host: '192.168.1.20', port: 3099 } },
  })
  assert.deepEqual(valid.receiver.listen, { host: '192.168.1.20', port: 3099 })
  assert.deepEqual(
    configModule.normalizeConfig({ ...trust, receiver: { ...base, listen: true } }).receiver.listen,
    { port: 3080 },
  )
  assert.deepEqual(
    configModule.normalizeConfig({ ...trust, receiver: { ...base, listen: { port: 3099 } } }).receiver.listen,
    { port: 3099 },
  )
  assert.deepEqual(
    configModule.normalizeConfig({ ...trust, receiver: { ...base, listen: { host: '192.168.1.20' } } }).receiver.listen,
    { host: '192.168.1.20', port: 3080 },
  )
  const wildcard = configModule.normalizeConfig({
    ...trust,
    receiver: { ...base, listen: { host: '0.0.0.0', port: 3099 } },
  })
  assert.equal(wildcard.receiver.listen, undefined)
  assert.ok(wildcard.receiverErrors.some(message => message.includes('不能使用通配地址')))
  const hostname = configModule.normalizeConfig({
    ...trust,
    receiver: { ...base, listen: { host: 'localhost', port: 3099 } },
  })
  assert.equal(hostname.receiver.listen, undefined)
  assert.ok(hostname.receiverErrors.some(message => message.includes('地址字面量')))
})

test('receiver.listen opens a dedicated listener even when a host web server exists', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-dedicated-'))
  const port = await freePort()
  const receiverKey = keysModule.loadOrCreateIdentity({ file: join(tmp, 'win.pem') })
  const publisherKey = keysModule.loadOrCreateIdentity({ file: join(tmp, 'linux.pem') })
  const receiver = makeFixture({
    config: {
      defaultPermissionPreset: 'read-only',
      receiver: {
        enabled: true,
        nodeId: 'win',
        nodeName: '渲染机',
        description: '渲染机（专用监听器）',
        allowedWorkspaces: [{ id: 'w-video', description: '视频渲染工作区' }],
        privateKeyFile: join(tmp, 'win.pem'),
        path: '/guild/v1',
        ledgerFile: join(tmp, 'ledger.json'),
        listen: { host: '127.0.0.1', port },
      },
      remote: [{ id: HUB_ID, name: '开发机', publicKey: publisherKey.publicKeyBase64 }],
    },
    workspaces: [{ id: 'w-video', title: 'video', path: '/ws/video' }],
    webServer: true,
  })
  t.after(async () => {
    for (const cleanup of receiver.cleanups) {
      try { cleanup() } catch {}
    }
    await rm(tmp, { recursive: true, force: true })
  })
  assert.equal(receiver.handler(), undefined, 'receiver.listen must not register on the host web server')
  const peer = peerConfig(port, receiverKey, { timeoutMs: 3000 })
  const auth = authFor(publisherKey, HUB_ID)
  const health = await waitForHealth(peer, auth)
  assert.equal(health.ok, true)
  assert.equal(health.node.id, 'win')
  assert.deepEqual(Object.keys(health).sort(), ['node', 'ok'], '/health is basic liveness only')
  const publicHealth = await (await fetch(`${peer.url}/guild/v1/health`)).json()
  assert.equal(publicHealth.ok, true, 'health is public')
  const publicIdentity = await (await fetch(`${peer.url}/guild/v1/identity`)).json()
  assert.equal(publicIdentity.ok, true, 'identity is public')
  const unauthorized = await fetch(`${peer.url}/guild/v1/workspaces`)
  assert.equal(unauthorized.status, 401, 'every other endpoint requires authentication')

  const identity = await client.requestJson(peer, { route: '/identity', auth })
  assert.equal(identity.capabilities, undefined, 'identity no longer advertises capabilities')
  assert.equal(identity.description, undefined, 'identity does not carry a node description')
  assert.deepEqual(identity.auth, {
    algorithm: 'ed25519',
    publicKey: receiverKey.publicKeyBase64,
    fingerprint: receiverKey.fingerprint,
  }, 'identity groups signing algorithm, public key and fingerprint under auth')
  assert.equal(Object.hasOwn(identity, 'workspaces'), false, 'workspaces come from list-workspaces, not identity')
  assert.equal(identity.node.description, undefined, 'description is top-level, matching guild-api NodeRef')

  const sse = await fetch(`${peer.url}/guild/v1/events`)
  assert.equal(sse.status, 404, 'p2p has no SSE endpoint')

  const listed = await client.requestJson(peer, { route: '/workspaces', auth })
  assert.deepEqual(
    listed.workspaces,
    [{ id: 'w-video', title: 'video', description: '视频渲染工作区' }],
    'workspaces carry descriptions, not filesystem paths',
  )
  const created = await client.requestJson(peer, {
    method: 'POST',
    route: '/commissions',
    auth,
    body: {
        commissionId: 'q-dedicated',
      workspace: 'w-video',
      title: 'dedicated',
      commission: 'x',
      routing: TEST_ROUTING,
      client: { nodeId: 'linux', nodeName: '开发机', description: '开发机', sessionId: 'S1', title: 'client' },
      guild: {
        nodeId: 'linux',
        nodeName: '开发机',
        description: '开发机',
        publicKey: auth.publicKey,
        fingerprint: auth.fingerprint,
      },
    },
  })
  assert.equal(created.ok, true)
  assert.equal(receiver.created.length, 1)
})

test('config: receiver requires trusted peer public keys; auth lives at the top level', () => {
  const settings = configModule.normalizeConfig({
    auth: 'ed25519',
    receiver: { enabled: true, nodeId: 'hub', nodeName: 'hub' },
    remote: [{ id: 'winbox', name: '渲染机', url: 'http://127.0.0.1:3080', publicKey: 'peer-public-key' }],
  })
  assert.equal(settings.receiver.enabled, true)
  assert.deepEqual(settings.receiver.trustedNodes, [{
    id: 'winbox', name: '渲染机', publicKey: 'peer-public-key',
  }], 'remote[].publicKey is the trusted inbound identity')
  assert.equal(settings.remote[0].publicKey, 'peer-public-key')
  assert.equal(settings.auth, 'ed25519')
  assert.equal(settings.receiver.description, 'hub', 'description defaults to nodeName')

  const described = configModule.normalizeConfig({
    receiver: { nodeId: 'hub', nodeName: '开发机', description: '开发机（Linux）' },
  })
  assert.equal(described.receiver.description, '开发机（Linux）')

  const noTrust = configModule.normalizeConfig({
    receiver: { enabled: true, nodeId: 'hub' },
    remote: [{ id: 'winbox', name: '渲染机', url: 'http://127.0.0.1:3080', publicKey: 'peer-public-key' }],
  })
  assert.equal(noTrust.receiver.enabled, true, 'a trusted remote key is enough for an inbound-only receiver')

  const empty = configModule.normalizeConfig({
    receiver: { enabled: true, nodeId: 'hub' },
  })
  assert.equal(empty.receiver.enabled, false)
  assert.ok(empty.receiverErrors.some(message => message.includes('带 publicKey/publicKeyFile 的 remote[] 条目')))

  const hubOnly = configModule.normalizeConfig({
    receiver: { enabled: true, nodeId: 'win' },
    guildServer: [{ id: 'hub', name: 'Hub', url: 'http://127.0.0.1:8080' }],
  })
  assert.equal(hubOnly.receiver.enabled, true, 'a guildServer[] target is enough to receive hub downlink events')
  assert.deepEqual(hubOnly.receiver.trustedNodes, [])

  const badAuth = configModule.normalizeConfig({
    auth: 'static',
    receiver: { enabled: true, nodeId: 'hub' },
    remote: [{ id: 'winbox', publicKey: 'peer-public-key' }],
  })
  assert.equal(badAuth.auth, null, 'an unsupported algorithm disables remote features instead of downgrading')
  assert.equal(badAuth.receiver.enabled, false)
  assert.ok(badAuth.configErrors.some(message => message.includes('不受支持')))
  assert.ok(badAuth.receiverErrors.some(message => message.includes('顶层 auth 不是受支持的算法')))

  // Removed legacy section names are ignored, not applied.
  const legacy = configModule.normalizeConfig({
    control: { enabled: true, auth: 'ed25519', nodeId: 'hub', token: 'legacy-token-123456' },
    peers: [{ id: 'winbox', publicKey: 'peer-public-key' }],
  })
  assert.equal(legacy.receiver.enabled, false, 'a legacy control block is not applied')
  assert.equal(Object.hasOwn(legacy, 'peers'), false)
  assert.equal(Object.hasOwn(legacy, 'control'), false)
})

test('an invalid top-level auth disables remote features and creates no key', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-bad-auth-'))
  const keyFile = join(tmpdir(), `guild-bad-auth-key-${process.pid}.pem`)
  await rm(keyFile, { force: true })
  const fixture = makeFixture({
    config: {
      auth: 'dilithium',
      receiver: { enabled: false, nodeId: 'hub', privateKeyFile: keyFile },
      remote: [{ id: 'win', name: '渲染机', url: 'http://127.0.0.1:1' }],
    },
    workspaces: [{ id: 'local', title: 'guild', path: '/ws/local' }],
    initialSessions: [['S1', '/ws/local']],
  })
  t.after(() => {
    for (const cleanup of fixture.cleanups) cleanup()
    return rm(tmp, { recursive: true, force: true })
  })
  // No identity is generated for an unusable algorithm.
  await assert.rejects(() => stat(keyFile), /ENOENT/u)
  // Discovery still works locally, but any outbound call fails with the
  // unsigned-request error instead of signing with a fallback key.
  await assert.rejects(
    () => fixture.tools.get('guild_publish_commission').execute({
      workspace: 'win/local', commission: 'x', title: 'x',
    }, fixture.exec()),
    /出站身份未配置|签名身份未加载/u,
  )
})

test('peers authenticate by signed request and public keys', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-ed25519-'))
  const receiverKey = keysModule.loadOrCreateIdentity({ file: join(tmp, 'win.pem') })
  const publisherKey = keysModule.loadOrCreateIdentity({ file: join(tmp, 'linux.pem') })
  const receiver = makeFixture({
    config: {
      defaultPermissionPreset: 'read-only',
      receiver: {
        enabled: true,
        nodeId: 'win',
        nodeName: '渲染机',
        privateKeyFile: join(tmp, 'win.pem'),
        path: '/guild/v1',
        ledgerFile: join(tmp, 'ledger.json'),
      },
      remote: [{ id: 'linux', name: '开发机', publicKey: publisherKey.publicKeyBase64 }],
    },
    workspaces: [{ id: 'w-video', title: 'video', path: '/ws/video' }],
    webServer: true,
  })
  const server = await serve(receiver.handler)
  const publisher = makeFixture({
    config: {
      defaultPermissionPreset: null,
      receiver: {
        enabled: false,
        nodeId: 'linux',
        nodeName: '开发机',
        privateKeyFile: join(tmp, 'linux.pem'),
      },
      remote: [{
        id: 'win',
        name: '渲染机',
        url: `http://127.0.0.1:${server.port}`,
        publicKey: receiverKey.publicKeyBase64,
        reconnectMinMs: 50,
        reconnectMaxMs: 100,
        timeoutMs: 2000,
        connectTimeoutMs: 1000,
        idleTimeoutMs: 5000,
      }],
    },
    workspaces: [{ id: 'local', title: 'guild', path: '/ws/local' }],
    initialSessions: [['S1', '/ws/local']],
  })
  t.after(async () => {
    for (const cleanup of [...publisher.cleanups, ...receiver.cleanups]) {
      try { cleanup() } catch {}
    }
    await server.close()
    await rm(tmp, { recursive: true, force: true })
  })

  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video', commission: 'x', title: 'ed25519',
  }, publisher.exec())
  assert.match(published.commission.notes.join('\n'), /渲染机/)
  const agent = receiverSession(receiver)
  assert.match(agent.id, /^R/)
  assert.equal(Object.hasOwn(published.commission, 'commissionSessionId'), false)
  await runReport(receiver, agent, { summary: 'signed ok' })
  const outcome = await withTimeout(publisher.services.jobs.settled(published.commission.jobId))
  assert.equal(outcome.status, 'completed')
  assert.match(outcome.result, /signed ok/)
})

test('each p2p endpoint path can be configured independently on both sides', async t => {
  const custom = {
    identity: '/custom/id',
    health: '/custom/health',
    workspaces: '/custom/ws',
    commissions: '/custom/jobs',
    commissionStatus: '/custom/jobs/status',
    append: '/custom/jobs/{commissionId}/append',
    resume: '/custom/jobs/{commissionId}/resume',
    blobUpload: '/custom/jobs/{commissionId}/files',
    blobDownload: '/custom/jobs/{commissionId}/files/{digest}',
  }
  const { tmp, receiver, publisher, requests } = await pair(t, {
    receiverConfig: { receiver: { paths: custom } },
    publisherConfig: { remote: [{ id: 'win', paths: custom }] },
  })
  const artifact = join(tmp, 'custom-path.bin')
  await writeFile(artifact, 'custom-path-bytes')
  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video',
    commission: 'custom paths',
    title: 'custom paths',
    files: [artifact],
  }, publisher.exec())
  const commissionId = published.commission.commissionId
  assert.ok(requests.some(request => request.method === 'POST' && request.url === '/custom/jobs'))
  assert.ok(requests.some(request => request.method === 'POST'
    && request.url === `/custom/jobs/${commissionId}/files`), 'publish uploads through the configured blob endpoint')
  assert.equal(receiverSession(receiver).id, receiver.created[0].sessionId)
  assert.equal(receiver.stagedFiles.length, 1, 'the receiver previews and stages the uploaded file')

  const listed = await publisher.tools.get('guild_list_workspaces').execute({}, publisher.exec())
  assert.ok(listed.workspaces.some(workspace => workspace.node === 'win'), 'workspace discovery uses the configured workspaces path')
  const collected = await publisher.tools.get('guild_collect').execute({ commissionId }, publisher.exec())
  assert.equal(collected.commission.status, 'in_progress')
  assert.ok(requests.some(request => request.method === 'POST'
    && request.url === '/custom/jobs/status'), 'status uses the configured batch query path')

  const agent = receiverSession(receiver)
  await runReport(receiver, agent, { summary: 'custom done', files: [artifact] })
  const outcome = await withTimeout(publisher.services.jobs.settled(published.commission.jobId))
  assert.equal(outcome.status, 'completed')
  assert.ok(requests.some(request => request.method === 'GET'
    && request.url.startsWith(`/custom/jobs/${commissionId}/files/`)), 'report files use the configured blob download path')
})

test('workspace descriptions come from receiver.allowedWorkspaces entries for remote rows only', async t => {
  const { publisher } = await pair(t, {
    receiverConfig: {
      receiver: {
        allowedWorkspaces: [{ id: 'w-video', description: '视频渲染' }],
      },
    },
  })
  const listed = await publisher.tools.get('guild_list_workspaces').execute({}, publisher.exec())
  const localRow = listed.workspaces.find(row => row.implementation === 'local')
  assert.equal(Object.hasOwn(localRow, 'description'), false, 'local rows do not carry a description')
  assert.equal(
    listed.workspaces.find(row => row.node === 'win' && row.id === 'w-video')?.description,
    '视频渲染',
  )
})

test('a trusted peer cannot fall back to a self-reported session id without a ledger entry', async t => {
  const { receiver, server, keys } = await pair(t)
  const peer = peerConfig(server.port, keys.receiver)
  const auth = authFor(keys.publisher, HUB_ID)
  const commissionId = 'q-victim'
  const targetId = 'R-victim'
  const target = makeSession(targetId, '/ws/video')
  target.messages.push(
    recordMessage(commissionRecordFor(commissionId, HUB_ID, targetId)),
    recordMessage({
      ...reportRecordFor(commissionId, 'TOP-SECRET-SUMMARY'),
      artifacts: [{ file: 0, description: 'SECRET-NOTE' }],
    }),
  )
  receiver.sessions.set(targetId, target)
  receiver.agents.set(targetId, { session: target })
  receiver.registry.archiveSession(targetId, { stopActivity: true })
  const messagesBefore = target.messages.length

  await assert.rejects(
    () => client.requestJson(peer, {
      method: 'POST',
      route: `/commissions/${commissionId}/append`,
      body: { commissionId, commissionSessionId: targetId, message: 'injected prompt' },
      auth,
    }),
    error => {
      assert.equal(error.status, 404)
      assert.match(error.message, /台账|归属/)
      return true
    },
  )
  assert.equal(receiver.prompts.length, 0, 'no prompt reaches the self-reported session')
  assert.equal(target.messages.length, messagesBefore)

  const status = await client.requestJson(peer, {
    method: 'POST',
    route: '/commissions/status',
    body: { commissions: [{ commissionId, commissionSessionId: targetId }] },
    auth,
  })
  assert.equal(status.ok, true)
  assert.equal(status.commissions.length, 1)
  const row = status.commissions[0]
  assert.equal(row.ok, false)
  assert.equal(row.status, 'missing')
  assert.ok(['not-found', 'forbidden'].includes(row.code))
  const serialized = JSON.stringify(row)
  assert.doesNotMatch(serialized, /TOP-SECRET-SUMMARY|SECRET-NOTE/)
  assert.equal(Object.hasOwn(row, 'summary'), false)

  await assert.rejects(
    () => client.requestJson(peer, {
      method: 'POST',
      route: `/commissions/${commissionId}/resume`,
      body: { commissionId, commissionSessionId: targetId },
      auth,
    }),
    error => {
      assert.equal(error.status, 404)
      assert.match(error.message, /台账|归属/)
      return true
    },
  )
  assert.equal(receiver.prompts.length, 0, 'resume does not wake the self-reported session')
  assert.equal(receiver.archiveCalls.length, 1, 'resume does not touch the archive registry')
  assert.equal(receiver.archived.includes(targetId), true)
  assert.equal(target.messages.length, messagesBefore)
})

test('per-node append, resume, and status use the owned ledger session over a self-reported one', async t => {
  const { receiver, server, keys } = await pair(t)
  const peer = peerConfig(server.port, keys.receiver)
  const auth = authFor(keys.publisher, HUB_ID)
  const commissionId = 'q-owned-wire'
  const created = await client.requestJson(peer, {
    method: 'POST',
    route: '/commissions',
    body: { commissionId, workspace: 'w-video', title: 'owned', commission: 'x', routing: TEST_ROUTING },
    auth,
  })
  const agent = receiver.sessions.get(created.commissionSessionId)
  assert.ok(agent)
  const decoy = makeSession('R-decoy', '/ws/video')
  receiver.sessions.set(decoy.id, decoy)
  receiver.agents.set(decoy.id, { session: decoy })

  const appended = await client.requestJson(peer, {
    method: 'POST',
    route: `/commissions/${commissionId}/append`,
    body: { commissionId, commissionSessionId: decoy.id, message: 'follow up' },
    auth,
  })
  assert.equal(appended.ok, true)
  assert.equal(appended.commissionSessionId, agent.id)
  assert.equal(receiver.prompts.at(-1).sessionId, agent.id)
  assert.equal(receiver.prompts.some(prompt => prompt.sessionId === decoy.id), false)

  receiver.registry.archiveSession(agent.id, { stopActivity: true })
  const resumed = await client.requestJson(peer, {
    method: 'POST',
    route: `/commissions/${commissionId}/resume`,
    body: { commissionId, commissionSessionId: decoy.id },
    auth,
  })
  assert.equal(resumed.ok, true)
  assert.equal(resumed.restored, true)
  assert.equal(resumed.commissionSessionId, agent.id)
  assert.equal(receiver.prompts.at(-1).sessionId, agent.id)
  assert.equal(receiver.archived.includes(agent.id), false)
  assert.equal(receiver.archived.includes(decoy.id), false)

  agent.messages.push(recordMessage(reportRecordFor(commissionId, 'owned-summary')))
  const status = await client.requestJson(peer, {
    method: 'POST',
    route: '/commissions/status',
    body: { commissions: [{ commissionId, commissionSessionId: decoy.id }] },
    auth,
  })
  const row = status.commissions[0]
  assert.equal(row.ok, true)
  assert.equal(row.commissionId, commissionId)
  assert.equal(row.commissionSessionId, agent.id)
  assert.equal(row.status, 'completed')
  assert.equal(row.summary, 'owned-summary')
})

test('a per-node ledger entry owned by another node remains forbidden', async t => {
  const otherTmp = await mkdtemp(join(tmpdir(), 'guild-other-'))
  const otherKey = keysModule.loadOrCreateIdentity({ file: join(otherTmp, 'other.pem') })
  t.after(() => rm(otherTmp, { recursive: true, force: true }))
  const { receiver, server, keys } = await pair(t, {
    receiverConfig: {
      remote: [{ id: 'other', name: '另一节点', publicKey: otherKey.publicKeyBase64 }],
    },
  })
  const peer = peerConfig(server.port, keys.receiver)
  const auth = authFor(keys.publisher, HUB_ID)
  const otherAuth = authFor(otherKey, 'other')
  const commissionId = 'q-other-owned'
  const created = await client.requestJson(peer, {
    method: 'POST',
    route: '/commissions',
    body: { commissionId, workspace: 'w-video', title: 'owner', commission: 'x', routing: TEST_ROUTING },
    auth,
  })
  const agent = receiver.sessions.get(created.commissionSessionId)
  agent.messages.push(recordMessage(reportRecordFor(commissionId, 'OWNER-SECRET')))
  const promptsBefore = receiver.prompts.length

  await assert.rejects(
    () => client.requestJson(peer, {
      method: 'POST',
      route: `/commissions/${commissionId}/append`,
      body: { commissionId, commissionSessionId: agent.id, message: 'steal' },
      auth: otherAuth,
    }),
    error => {
      assert.equal(error.status, 403)
      assert.match(error.message, /另一个节点/)
      return true
    },
  )
  await assert.rejects(
    () => client.requestJson(peer, {
      method: 'POST',
      route: `/commissions/${commissionId}/resume`,
      body: { commissionId, commissionSessionId: agent.id },
      auth: otherAuth,
    }),
    error => {
      assert.equal(error.status, 403)
      return true
    },
  )
  const status = await client.requestJson(peer, {
    method: 'POST',
    route: '/commissions/status',
    body: { commissions: [{ commissionId, commissionSessionId: agent.id }] },
    auth: otherAuth,
  })
  const row = status.commissions[0]
  assert.equal(row.ok, false)
  assert.equal(row.status, 'missing')
  assert.ok(['forbidden', 'not-found'].includes(row.code))
  assert.doesNotMatch(JSON.stringify(row), /OWNER-SECRET/)
  assert.equal(receiver.prompts.length, promptsBefore)
})

test('per-node auth refuses a ledger entry without nodeId', async () => {
  const targetId = 'R-no-node'
  const commissionId = 'q-no-node'
  const target = unitSession(targetId, [
    recordMessage(commissionRecordFor(commissionId, HUB_ID, targetId)),
    recordMessage(reportRecordFor(commissionId, 'NO-NODE-SECRET')),
  ])
  const { control, prompts, archived, unarchiveCalls } = makeUnitReceiver({
    perNode: true,
    entries: [[commissionId, {
      commissionId,
      commissionSessionId: targetId,
      workspaceId: 'w-video',
      workspace: 'video',
      path: '/ws/video',
      sandboxPermission: 'read-only',
      round: 1,
    }]],
    sessions: [target],
  })
  archived.push(targetId)
  const principal = { id: HUB_ID, name: '开发机' }

  await assert.rejects(
    () => control.appendCommission({
      commissionId,
      commissionSessionId: targetId,
      message: 'x',
    }, principal),
    error => {
      assert.equal(error.status, 403)
      assert.match(error.message, /nodeId|归属/)
      return true
    },
  )
  await assert.rejects(
    () => control.resumeCommission({ commissionId, commissionSessionId: targetId }, principal),
    error => {
      assert.equal(error.status, 403)
      return true
    },
  )
  await assert.rejects(
    () => control.statusOfCommission({ commissionId, sessionId: targetId, principal }),
    error => {
      assert.equal(error.status, 403)
      assert.doesNotMatch(error.message, /NO-NODE-SECRET/)
      return true
    },
  )
  assert.equal(prompts.length, 0)
  assert.deepEqual(unarchiveCalls, [])
  assert.equal(archived.includes(targetId), true)
})

test('non-per-node status fallback requires an owned in-session commission record', async () => {
  const principal = { id: HUB_ID, name: '开发机' }
  const owned = unitSession('R-owned', [
    recordMessage(commissionRecordFor('q-owned', HUB_ID, 'R-owned')),
    recordMessage(reportRecordFor('q-owned', 'OWNED-SUMMARY')),
  ])
  const reportOnly = unitSession('R-report-only', [
    recordMessage(reportRecordFor('q-owned', 'LEAKED-SUMMARY')),
  ])
  const otherOwner = unitSession('R-other', [
    recordMessage(commissionRecordFor('q-owned', 'other', 'R-other')),
    recordMessage(reportRecordFor('q-owned', 'OTHER-SUMMARY')),
  ])
  const cachedReport = unitSession('R-cached', [
    recordMessage(reportRecordFor('q-cached', 'CACHED-SUMMARY')),
  ])
  const { control, cache, prompts } = makeUnitReceiver({
    perNode: false,
    sessions: [owned, reportOnly, otherOwner, cachedReport],
  })

  const ok = await control.statusOfCommission({
    commissionId: 'q-owned',
    sessionId: 'R-owned',
    principal,
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.commissionSessionId, 'R-owned')
  assert.equal(ok.summary, 'OWNED-SUMMARY')

  for (const sessionId of ['R-report-only', 'R-other']) {
    await assert.rejects(
      () => control.statusOfCommission({
        commissionId: 'q-owned',
        sessionId,
        principal,
      }),
      error => {
        assert.equal(error.status, 404)
        assert.doesNotMatch(error.message, /LEAKED-SUMMARY|OTHER-SUMMARY/)
        return true
      },
    )
  }

  cache.add({
    id: 'q-cached',
    commissionSessionId: 'R-cached',
    extra: { remote: { role: 'agent', node: HUB_ID } },
  })
  const cached = await control.statusOfCommission({
    commissionId: 'q-cached',
    sessionId: 'R-cached',
    principal,
  })
  assert.equal(cached.summary, 'CACHED-SUMMARY')

  const appended = await control.appendCommission({
    commissionId: 'q-owned',
    commissionSessionId: 'R-owned',
    message: 'legacy fallback',
  }, principal)
  assert.equal(appended.commissionSessionId, 'R-owned')
  assert.equal(prompts.at(-1).sessionId, 'R-owned')
  const resumed = await control.resumeCommission({
    commissionId: 'q-owned',
    commissionSessionId: 'R-owned',
  }, principal)
  assert.equal(resumed.commissionSessionId, 'R-owned')
  assert.equal(prompts.at(-1).sessionId, 'R-owned')
})


test('remote publish requires routing metadata, persists it, shows it to the receiver, and never calls the approval card', async t => {
  const { receiver, publisher, requests } = await pair(t, {
    publisherConfig: { requireApproval: true },
    receiverConfig: {
      receiver: {
        allowedWorkspaces: [{
          id: 'w-video',
          description: '视频渲染工作区',
          descriptionUpdatedAt: '2026-12-20T00:00:00.000Z',
        }],
      },
    },
  })
  let approvalRequests = 0
  publisher.services.approval.request = async () => {
    approvalRequests += 1
    return 'allowed-once'
  }

  await assert.rejects(
    () => publisher.tools.get('guild_publish_commission').execute({
      workspace: 'win/w-video', commission: 'x', title: '缺路由原因',
      routingReason: '', routingSource: undefined,
    }, publisher.exec()),
    /routingReason|routing\.reason|routing 必填/u,
  )
  await assert.rejects(
    () => publisher.tools.get('guild_publish_commission').execute({
      workspace: 'win/w-video', commission: 'x', title: '非法来源',
      routingReason: '渲染机有 GPU', routingSource: 'rule',
    }, publisher.exec()),
    /routing\.source/u,
  )
  assert.equal(receiver.created.length, 0, 'invalid routing metadata fails before creating anything')
  assert.equal(approvalRequests, 0, 'remote publish never invokes confirmPublishCommission / the approval card')

  const listed = await publisher.tools.get('guild_list_workspaces').execute({}, publisher.exec())
  const remoteRow = listed.workspaces.find(row => row.node === 'win' && row.id === 'w-video')
  assert.equal(remoteRow.description, '视频渲染工作区')
  assert.equal(remoteRow.descriptionUpdatedAt, '2026-12-20T00:00:00.000Z')
  assert.equal(
    listed.workspaces.find(row => row.implementation === 'local')?.descriptionUpdatedAt,
    undefined,
    'local rows only carry descriptionUpdatedAt when a description provider supplies it',
  )

  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video', commission: 'x', title: '路由',
    routingReason: '渲染机有 GPU 和素材', routingSource: 'user_selected',
  }, publisher.exec())
  assert.deepEqual(published.commission.extra.routing, {
    reason: '渲染机有 GPU 和素材',
    source: 'user_selected',
  })
  assert.equal(approvalRequests, 0, 'remote publish succeeded with requireApproval: true and no approval call')
  assert.equal(receiver.created.length, 1)
  const deliveryText = receiver.prompts[0].content[0].text
  assert.match(deliveryText, /投递原因：渲染机有 GPU 和素材/u)
  assert.match(deliveryText, /目标选择来源：user_selected/u)
  assert.match(deliveryText, /工作区描述（descriptionUpdatedAt=2026-12-20T00:00:00\.000Z）：视频渲染工作区/u)

  const publishRequest = requests.filter(request =>
    request.method === 'POST' && request.url === '/guild/v1/commissions').at(-1)
  const wireBody = JSON.parse(publishRequest.body)
  assert.deepEqual(wireBody.routing, { reason: '渲染机有 GPU 和素材', source: 'user_selected' })
  assert.equal(Object.hasOwn(wireBody, 'workspaceDescriptionUpdatedAt'), false, 'publish does not carry workspace description timestamps')
  assert.equal(Object.hasOwn(wireBody, 'descriptionRevision'), false)
})

test('p2p ask and accepted flow through status fields; append answers without a new round; completed settles once', async t => {
  const { receiver, publisher, server, keys } = await pair(t, { publisherConfig: { pollIntervalMs: 30 } })
  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video', commission: '做视频', title: '交互',
  }, publisher.exec())
  const commissionId = published.commission.commissionId
  const jobId = published.commission.jobId
  const agent = receiverSession(receiver)
  const collect = () => publisher.tools.get('guild_collect').execute({ commissionId }, publisher.exec())

  const asked = await sendReport(receiver, agent, { outcome: 'ask', summary: '要保留 4K 吗？' })
  assert.equal(asked.outcome, 'ask')
  assert.equal(asked.settled, false)
  assert.equal(await waitFor(async () => (await collect()).commission.question?.text === '要保留 4K 吗？'), true, 'the initiator sees the pending question')
  let collected = await collect()
  assert.equal(collected.commission.status, 'in_progress')
  assert.equal(collected.commission.acceptance, 'pending')
  assert.equal(collected.report, undefined)
  assert.equal(publisher.services.jobs.get(jobId).status, 'running', 'ask does not settle the job')
  const wirePeer = peerConfig(server.port, keys.receiver)
  const wireAuth = authFor(keys.publisher, HUB_ID)
  const askedRow = (await client.requestJson(wirePeer, {
    method: 'POST',
    route: '/commissions/status',
    body: { commissions: [{ commissionId }] },
    auth: wireAuth,
  })).commissions[0]
  assert.equal(askedRow.status, 'in_progress', 'ask never changes the commission status')
  assert.equal(askedRow.outcome, 'ask')
  assert.equal(askedRow.acceptance, 'pending')
  assert.equal(askedRow.question.text, '要保留 4K 吗？')
  assert.equal(askedRow.reportSeq, 1)
  assert.equal(askedRow.summary, '要保留 4K 吗？')

  const answered = await publisher.tools.get('guild_append').execute({
    commissionId, message: '保留 4K',
  }, publisher.exec())
  assert.equal(answered.delivered, true)
  assert.equal(answered.commission.round, 1, 'answering a question does not open a new round')
  assert.equal(answered.commission.question, undefined)
  await waitFor(async () => (await collect()).commission.question === undefined)

  const accepted = await sendReport(receiver, agent, { outcome: 'accepted', summary: '已接受本轮' })
  assert.equal(accepted.outcome, 'accepted')
  assert.equal(accepted.settled, false)
  assert.equal(await waitFor(async () => (await collect()).commission.acceptance === 'accepted'), true)
  collected = await collect()
  assert.equal(collected.commission.status, 'in_progress')
  assert.equal(publisher.services.jobs.get(jobId).status, 'running', 'accepted does not settle the job')
  const acceptedRow = (await client.requestJson(wirePeer, {
    method: 'POST',
    route: '/commissions/status',
    body: { commissions: [{ commissionId }] },
    auth: wireAuth,
  })).commissions[0]
  assert.equal(acceptedRow.status, 'in_progress')
  assert.equal(acceptedRow.outcome, 'accepted')
  assert.equal(acceptedRow.acceptance, 'accepted')
  assert.equal(acceptedRow.reportSeq, 2)

  await sendReport(receiver, agent, { outcome: 'ask', summary: '码率用 12M 吗？' })
  assert.equal(await waitFor(async () => (await collect()).commission.question?.text === '码率用 12M 吗？'), true)
  collected = await collect()
  assert.equal(collected.commission.acceptance, 'accepted', 'ask after accepted keeps acceptance')
  assert.equal(collected.commission.status, 'in_progress')
  const answeredAgain = await publisher.tools.get('guild_append').execute({
    commissionId, message: '12M 可以',
  }, publisher.exec())
  assert.equal(answeredAgain.commission.round, 1)
  await waitFor(async () => (await collect()).commission.question === undefined)

  const completed = await sendReport(receiver, agent, { summary: '全部完成' })
  assert.equal(completed.outcome, 'completed')
  const outcome = await withTimeout(publisher.services.jobs.settled(jobId))
  assert.equal(outcome.status, 'completed')
  assert.match(outcome.result, /全部完成/u)
  assert.equal(await waitFor(async () => (await collect()).commission.status === 'completed'), true)
  collected = await collect()
  assert.equal(collected.commission.acceptance, 'accepted')
  assert.equal(collected.commission.question, undefined)
  assert.equal(collected.report.summary, '全部完成')
})

test('p2p declined forwards suggestedWorkspace and workspaceDescriptionUpdatedAt to the initiator', async t => {
  const { receiver, publisher } = await pair(t, { publisherConfig: { pollIntervalMs: 30 } })
  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video', commission: 'x', title: '拒收',
  }, publisher.exec())
  const agent = receiverSession(receiver)
  const declined = await sendReport(receiver, agent, {
    outcome: 'declined',
    summary: '本机没有 GPU',
    suggestedWorkspace: 'win/w-audio',
    workspaceDescriptionUpdatedAt: '2026-12-20T01:02:03.000Z',
  })
  assert.equal(declined.outcome, 'declined')
  assert.equal(declined.suggestedWorkspace, 'win/w-audio')
  assert.equal(declined.workspaceDescriptionUpdatedAt, '2026-12-20T01:02:03.000Z')
  const outcome = await withTimeout(publisher.services.jobs.settled(published.commission.jobId))
  assert.equal(outcome.status, 'failed')
  assert.match(outcome.detail, /没有 GPU/u)
  assert.equal(await waitFor(async () => {
    const collected = await publisher.tools.get('guild_collect').execute({ commissionId: published.commission.commissionId }, publisher.exec())
    return collected.commission.status === 'declined'
  }), true)
  const collected = await publisher.tools.get('guild_collect').execute({ commissionId: published.commission.commissionId }, publisher.exec())
  assert.equal(collected.commission.suggestedWorkspace, 'win/w-audio')
  assert.equal(collected.commission.workspaceDescriptionUpdatedAt, '2026-12-20T01:02:03.000Z')
  assert.ok(collected.commission.notes.some(note => /建议改投工作区：win\/w-audio/u.test(note)))
  assert.ok(collected.commission.notes.some(note => /guild_list_workspaces/u.test(note)))
})

test('config validates descriptionUpdatedAt as a UTC ISO-8601 timestamp', () => {
  const valid = configModule.normalizeConfig({
    receiver: {
      enabled: true,
      allowedWorkspaces: [{ id: 'w', description: 'desc', descriptionUpdatedAt: '2026-12-20T00:00:00.000Z' }],
    },
  })
  assert.equal(valid.receiver.allowedWorkspaces[0].descriptionUpdatedAt, '2026-12-20T00:00:00.000Z')
  assert.equal(valid.receiverErrors.some(message => message.includes('descriptionUpdatedAt')), false)
  const invalid = configModule.normalizeConfig({
    receiver: {
      enabled: true,
      allowedWorkspaces: [{ id: 'w', description: 'desc', descriptionUpdatedAt: '2026-12-20 00:00:00' }],
    },
  })
  assert.ok(invalid.receiverErrors.some(message => message.includes('descriptionUpdatedAt') && message.includes('ISO-8601')))
})

test('p2p remote report requires accepted before completed and rejects a second terminal report', async t => {
  const { receiver, publisher } = await pair(t, { publisherConfig: { pollIntervalMs: 30 } })
  const published = await publisher.tools.get('guild_publish_commission').execute({
    workspace: 'win/w-video', commission: 'x', title: '顺序',
  }, publisher.exec())
  const agent = receiverSession(receiver)
  await assert.rejects(
    () => sendReport(receiver, agent, { summary: '直接完成' }),
    /accepted.*completed|不能直接 completed/u,
  )
  assert.equal(
    (await publisher.tools.get('guild_collect').execute({ commissionId: published.commission.commissionId }, publisher.exec())).commission.status,
    'in_progress',
  )
  assert.equal(publisher.services.jobs.get(published.commission.jobId).status, 'running')

  await sendReport(receiver, agent, { outcome: 'accepted', summary: '接受' })
  await sendReport(receiver, agent, { summary: '完成' })
  const outcome = await withTimeout(publisher.services.jobs.settled(published.commission.jobId))
  assert.equal(outcome.status, 'completed')
  await assert.rejects(
    () => sendReport(receiver, agent, { summary: '重复终态' }),
    /已经回报过/u,
  )
})
