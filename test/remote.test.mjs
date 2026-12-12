/**
 * Remote-guild integration tests.
 *
 * The receiver is a real plugin instance whose control route is served by a
 * real `node:http` server; the initiator is a second plugin instance driving
 * the same tools a model would call. Discovery, publish, report push, decline,
 * artifacts, append, auth failure, unreachable peers, and the offline rule are
 * all exercised through the actual wire path.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { normalizeConfig } from '../lib/config.js'
import { connectEvents, requestJson } from '../lib/remote/client.js'
import { loadOrCreateIdentity } from '../lib/remote/keys.js'

const HUB_ID = 'linux'
const DESKTOP_ID = 'win'
const HUB_TOKEN = 'test-hub-identity-token-1234567890'
const DESKTOP_TOKEN = 'test-desktop-identity-token-1234567890'
const HUB_AUTH = { nodeId: HUB_ID, token: HUB_TOKEN }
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
      const id = `guild-quest-${++seq}`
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
  const registrations = []
  const listeners = new Map()
  const ctx = {
    get: name => name === 'tools' ? ctx.tools : services[name],
    tools: {
      register(definition, options) {
        registrations.push({ name: definition.name, options })
        tools.set(definition.name, definition)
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
      created.push(request)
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
    cancels,
    archiveCalls,
    archived,
    cleanups,
    registry,
    presets,
    exec,
    handler: () => handler,
  }
}

async function serve(handler) {
  const server = createServer((req, res) => handler()(req, res))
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

/** Record the tool result the way the host would, so a cold read can find it. */
function recordReport(receiver, session, args, value) {
  const tool = receiver.tools.get('guild_report')
  const blocks = tool.output.render(args, value)
  session.messages.push({ role: 'tool', toolCallId: `report-${session.messages.length}`, content: blocks })
  return value
}

async function runReport(receiver, session, args) {
  const tool = receiver.tools.get('guild_report')
  const value = await tool.execute(args, { agent: { session } })
  return recordReport(receiver, session, args, value)
}


/** Create a receiver + server + initiator, and clean all three up after the test. */
async function pair(t, { receiverConfig = {}, initiatorConfig = {}, initiatorOptions = {}, receiverWorkspaces } = {}) {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-remote-'))
  const receiver = makeFixture({
    config: {
      defaultPermissionPreset: 'read-only',
      ...receiverConfig,
      control: {
        enabled: true,
        token: DESKTOP_TOKEN,
        nodeId: 'win',
        nodeName: '渲染机',
        // Trusted initiator identity: its control.token, not a shared secret.
        peers: [{ id: HUB_ID, name: '开发机', token: HUB_TOKEN }],
        path: '/guild-remote/v1',
        ledgerFile: join(tmp, 'ledger.json'),
        ...(receiverConfig.control ?? {}),
      },
    },
    workspaces: receiverWorkspaces ?? [
      { id: 'w-video', title: 'video', path: '/ws/video' },
      { id: 'w-audio', title: 'audio', path: '/ws/audio' },
    ],
    webServer: true,
  })
  const server = await serve(receiver.handler)
  const initiator = makeFixture({
    config: {
      defaultPermissionPreset: null,
      ...initiatorConfig,
      control: {
        enabled: false,
        token: HUB_TOKEN,
        nodeId: HUB_ID,
        nodeName: '开发机',
        ...(initiatorConfig.control ?? {}),
      },
      peers: [{
        id: 'win',
        name: '渲染机',
        url: `http://127.0.0.1:${server.port}`,
        token: DESKTOP_TOKEN,
        reconnectMinMs: 50,
        reconnectMaxMs: 100,
        timeoutMs: 2000,
        connectTimeoutMs: 1000,
        idleTimeoutMs: 5000,
        ...(initiatorConfig.peers?.[0] ?? {}),
      }],
    },
    workspaces: [{ id: 'local', title: 'guild', path: '/ws/local' }],
    initialSessions: [['S1', '/ws/local']],
    ...initiatorOptions,
  })
  t.after(async () => {
    for (const cleanup of [...initiator.cleanups, ...receiver.cleanups]) {
      try {
        cleanup()
      } catch {
        // Best effort.
      }
    }
    await server.close()
    await rm(tmp, { recursive: true, force: true })
  })
  return { tmp, receiver, initiator, server }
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
      return await requestJson(peer, { route: '/health', auth })
    } catch (error) {
      last = error
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  throw last
}

const peerConfig = port => ({
  id: 'win',
  name: '渲染机',
  url: `http://127.0.0.1:${port}`,
  path: '/guild-remote/v1',
  token: DESKTOP_TOKEN,
  timeoutMs: 2000,
})

test('config: invalid peers are dropped and a short control token disables the route', () => {
  const settings = normalizeConfig({
    peers: [
      { id: 'bad id', name: 'x', url: 'http://localhost:1', token: 't' },
      { id: 'ok', name: 'ok', url: 'http://localhost:2/', token: HUB_TOKEN, timeoutMs: 2000 },
    ],
    control: { enabled: true, token: 'short' },
  })
  assert.equal(settings.peers.length, 1)
  assert.equal(settings.peers[0].id, 'ok')
  assert.equal(settings.peers[0].url, 'http://localhost:2')
  assert.ok(settings.peersErrors.some(message => message.includes('bad id')))
  assert.ok(settings.controlErrors.some(message => message.includes('at least 16')))
  assert.equal(settings.control.enabled, false)
})

test('discovery merges local and peer workspaces with a peer ref and node label', async t => {
  const { initiator } = await pair(t)
  const listed = await initiator.tools.get('guild_list_workspaces').execute({}, initiator.exec())
  assert.equal(listed.workspaces[0].id, 'local')
  assert.equal(listed.workspaces[0].current, true)
  const remote = listed.workspaces.find(workspace => workspace.peer === 'win')
  assert.equal(remote.ref, 'win/w-video')
  assert.equal(remote.peerName, '渲染机')
  assert.equal(remote.current, false)
  assert.equal(listed.peers[0].ok, true)
  assert.equal(listed.peers[0].workspaceCount, 2)
})

test('publish creates a peer session and the pushed report settles the local job', async t => {
  const { tmp, receiver, initiator } = await pair(t)
  const artifact = join(tmp, 'trailer.mp4')
  await writeFile(artifact, 'video-bytes')

  const published = await initiator.tools.get('guild_publish_quest').execute({
    workspace: 'win/w-video',
    quest: '渲染预告片',
    title: '渲染预告片',
    mode: 'unattended',
    permission: 'workspace-write',
  }, initiator.exec())
  assert.equal(published.peer, 'win')
  assert.equal(published.peerName, '渲染机')
  assert.match(published.sessionId, /^R/)
  assert.equal(receiver.created.length, 1)
  assert.equal(receiver.created[0].workspaceId, 'w-video')
  const contractor = receiver.sessions.get(published.sessionId)
  assert.equal(contractor.preset, 'workspace-write')
  assert.match(receiver.prompts[0].content[0].text, /远端执行规则/)
  assert.match(receiver.prompts[0].content[0].text, /guild-receive/)
  assert.match(contractor.title, /渲染预告片.*来自「另一台机器」|渲染预告片.*from/)

  const reported = await runReport(receiver, contractor, {
    summary: '渲染完成',
    artifacts: [{ path: artifact, description: '成片' }],
  })
  assert.equal(reported.delivery, 'remote')
  const outcome = await withTimeout(initiator.services.jobs.settled(published.jobId))
  assert.equal(outcome.status, 'completed')
  assert.match(outcome.result, /渲染完成/)
  assert.match(outcome.result, /渲染机/)
  assert.match(outcome.result, /trailer\.mp4/)
  assert.match(outcome.result, /文件没有跨机传输/)

  const collected = await initiator.tools.get('guild_collect').execute({ questId: published.questId }, initiator.exec())
  assert.equal(collected.quests[0].status, 'completed')
  assert.equal(collected.quests[0].summary, '渲染完成')
  assert.equal(collected.quests[0].peerName, '渲染机')
  assert.equal(collected.quests[0].artifacts[0].exists, true)
  assert.equal(collected.quests[0].artifacts[0].bytes, Buffer.byteLength('video-bytes'))
})

test('permission is the peer default, never the initiator permission, and the ceiling is enforced', async t => {
  const { receiver, initiator } = await pair(t, {
    receiverConfig: {
      defaultPermissionPreset: null,
      control: { allowedPermissions: ['read-only', 'workspace-write'] },
    },
    initiatorConfig: { defaultPermissionPreset: null },
  })
  initiator.sessions.get('S1').preset = 'danger-full-access'

  const inherited = await initiator.tools.get('guild_publish_quest').execute({
    workspace: 'win/w-video', quest: 'x', title: 'x', mode: 'unattended',
  }, initiator.exec())
  assert.equal(inherited.permission, 'read-only', 'the peer has no caller permission to inherit')
  assert.equal(receiver.sessions.get(inherited.sessionId).preset, 'read-only')

  const explicit = await initiator.tools.get('guild_publish_quest').execute({
    workspace: 'win/w-video', quest: 'x', title: 'x', mode: 'unattended', permission: 'workspace-write',
  }, initiator.exec())
  assert.equal(explicit.permission, 'workspace-write')
  assert.equal(receiver.sessions.get(explicit.sessionId).preset, 'workspace-write')

  const before = receiver.created.length
  await assert.rejects(
    () => initiator.tools.get('guild_publish_quest').execute({
      workspace: 'win/w-video', quest: 'x', title: 'x', mode: 'unattended', permission: 'danger-full-access',
    }, initiator.exec()),
    /ceiling|forbidden/i,
  )
  assert.equal(receiver.created.length, before, 'a denied publish creates no session')
})

test('the same quest id is idempotent on the peer', async t => {
  const { receiver, server } = await pair(t)
  const body = {
    protocol: 1,
    questId: 'q-idempotent',
    workspace: 'w-video',
    title: '幂等',
    quest: '只创建一个会话',
    mode: 'unattended',
    permission: 'read-only',
    client: { sessionId: 'S1', title: 'client' },
    initiator: { nodeId: 'linux', nodeName: '开发机' },
  }
  const peer = peerConfig(server.port)
  const first = await requestJson(peer, { method: 'POST', route: '/quests', body, auth: HUB_AUTH })
  const second = await requestJson(peer, { method: 'POST', route: '/quests', body, auth: HUB_AUTH })
  assert.equal(first.sessionId, second.sessionId)
  assert.equal(second.duplicate, true)
  assert.equal(receiver.created.length, 1)
  await assert.rejects(
    () => requestJson(peer, { method: 'POST', route: '/quests', body: { ...body, quest: '不同内容' }, auth: HUB_AUTH }),
    /409|different content/,
  )
})

test('a wrong token fails clearly and creates nothing', async t => {
  const { receiver, server } = await pair(t)
  const peer = peerConfig(server.port)
  await assert.rejects(
    () => requestJson(peer, { route: '/workspaces', auth: { nodeId: HUB_ID, token: 'wrong-token-1234567890' } }),
    /401|did not match|token/,
  )
  assert.equal(receiver.created.length, 0)
})

test('an unreachable peer fails fast instead of hanging', async t => {
  const { initiator } = await pair(t, {
    initiatorConfig: {
      peers: [{
        id: 'down',
        name: '离线机',
        url: 'http://127.0.0.1:1',
        token: DESKTOP_TOKEN,
        timeoutMs: 500,
        connectTimeoutMs: 500,
        reconnectMinMs: 50,
        reconnectMaxMs: 100,
      }],
    },
  })
  await assert.rejects(
    () => initiator.tools.get('guild_publish_quest').execute({
      workspace: 'down/w-video', quest: 'x', title: 'x',
    }, initiator.exec()),
    /无法连接|unreachable/,
  )
})

test('offline keeps the quest in_progress and surfaces a note, never an automatic failure', async t => {
  const { receiver, initiator, server } = await pair(t)
  const published = await initiator.tools.get('guild_publish_quest').execute({
    workspace: 'win/w-video', quest: 'x', title: 'x', mode: 'unattended',
  }, initiator.exec())
  assert.ok(published.jobId)
  await server.close()
  const collected = await initiator.tools.get('guild_collect').execute({ questId: published.questId }, initiator.exec())
  assert.equal(collected.quests[0].status, 'in_progress')
  assert.match(collected.quests[0].note, /不可达|离线/)
  assert.equal(initiator.services.jobs.get(published.jobId).status, 'running', 'no automatic failed/unknown settlement')
  assert.ok(receiver)
})

test('a declined report settles the job as failed with the reason', async t => {
  const { receiver, initiator } = await pair(t)
  const published = await initiator.tools.get('guild_publish_quest').execute({
    workspace: 'win/w-video', quest: '渲染', title: '渲染', mode: 'unattended',
  }, initiator.exec())
  const contractor = receiver.sessions.get(published.sessionId)
  const declined = await runReport(receiver, contractor, { outcome: 'declined', summary: '本机没有 GPU' })
  assert.equal(declined.outcome, 'declined')
  const outcome = await withTimeout(initiator.services.jobs.settled(published.jobId))
  assert.equal(outcome.status, 'failed')
  assert.match(outcome.detail, /declined/)
  assert.match(outcome.detail, /没有 GPU/)
  const collected = await initiator.tools.get('guild_collect').execute({ questId: published.questId }, initiator.exec())
  assert.equal(collected.quests[0].status, 'declined')
  assert.match(collected.quests[0].note, /没有 GPU/)
})

test('remote append opens round 2 and the next report settles the second job', async t => {
  const { receiver, initiator } = await pair(t)
  const published = await initiator.tools.get('guild_publish_quest').execute({
    workspace: 'win/w-video', quest: '第一轮', title: '两轮', mode: 'unattended',
  }, initiator.exec())
  const contractor = receiver.sessions.get(published.sessionId)
  await runReport(receiver, contractor, { summary: '第一轮结论' })
  await withTimeout(initiator.services.jobs.settled(published.jobId))

  const appended = await initiator.tools.get('guild_append').execute({
    sessionId: published.sessionId,
    message: '再补一轮',
  }, initiator.exec())
  assert.equal(appended.round, 2)
  assert.ok(appended.jobId)
  assert.notEqual(appended.jobId, published.jobId)
  assert.match(receiver.prompts.at(-1).content[0].text, /round=2/)

  await runReport(receiver, contractor, { summary: '第二轮结论' })
  const outcome = await withTimeout(initiator.services.jobs.settled(appended.jobId))
  assert.equal(outcome.status, 'completed')
  assert.match(outcome.result, /第二轮结论/)
  const collected = await initiator.tools.get('guild_collect').execute({ questId: published.questId }, initiator.exec())
  assert.equal(collected.quests[0].round, 2)
  assert.equal(collected.quests[0].summary, '第二轮结论')
})

test('a rebuilt remote record whose peer was removed fails collect with a clear note', async t => {
  const fixture = makeFixture({
    config: { defaultPermissionPreset: null, peers: [] },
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
        kind: 'guild.quest',
        questId: 'q-old',
        clientSessionId: 'S1',
        contractorSessionId: 'R9',
        workspace: 'video',
        workspacePath: '/ws/video',
        permission: 'read-only',
        mode: 'unattended',
        round: 1,
        delivery: 'job',
        jobId: 'j-old',
        remote: { role: 'client', peer: 'win', peerName: '渲染机', questId: 'q-old' },
      }),
    }],
  })
  const collected = await fixture.tools.get('guild_collect').execute({}, fixture.exec())
  assert.equal(collected.quests[0].status, 'in_progress')
  assert.equal(collected.quests[0].peer, 'win')
  assert.match(collected.quests[0].note, /不在本机 peers 配置/)
})

test('a remote-only initiator without a local workspace registry still discovers and publishes', async t => {
  const { initiator } = await pair(t, { initiatorOptions: { omitRegistry: true } })
  const listed = await initiator.tools.get('guild_list_workspaces').execute({}, initiator.exec())
  assert.match(listed.localError, /workspaceRegistry is not mounted/)
  assert.ok(listed.workspaces.some(workspace => workspace.peer === 'win'))
  const published = await initiator.tools.get('guild_publish_quest').execute({
    workspace: 'win/w-video', quest: 'x', title: 'x', mode: 'unattended',
  }, initiator.exec())
  assert.equal(published.peer, 'win')
  assert.match(published.sessionId, /^R/)
})

test('per-peer tokens receive only their own report events', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-peer-isolation-'))
  const receiver = makeFixture({
    config: {
      defaultPermissionPreset: 'read-only',
      control: {
        enabled: true,
        token: DESKTOP_TOKEN,
        peers: [
          { id: 'peer-a', name: 'A', token: 'token-peer-a-123456' },
          { id: 'peer-b', name: 'B', token: 'token-peer-b-123456' },
        ],
        nodeId: 'win',
        nodeName: '渲染机',
        path: '/guild-remote/v1',
        ledgerFile: join(tmp, 'ledger.json'),
      },
    },
    workspaces: [{ id: 'w-video', title: 'video', path: '/ws/video' }],
    webServer: true,
  })
  const server = await serve(receiver.handler)
  const controller = new AbortController()
  const eventsA = []
  const eventsB = []
  t.after(async () => {
    controller.abort()
    for (const cleanup of receiver.cleanups) {
      try { cleanup() } catch {}
    }
    await server.close()
    await rm(tmp, { recursive: true, force: true })
  })

  const publish = (auth, questId) => requestJson(
    { id: 'client', name: 'client', url: `http://127.0.0.1:${server.port}`, path: '/guild-remote/v1', token: DESKTOP_TOKEN, timeoutMs: 3000 },
    {
      method: 'POST',
      route: '/quests',
      auth,
      body: {
        protocol: 1,
        questId,
        workspace: 'w-video',
        title: questId,
        quest: 'x',
        mode: 'unattended',
        client: { sessionId: 'S1', title: 'client' },
        initiator: { nodeId: auth.nodeId, nodeName: auth.nodeId },
      },
    },
  )
  const authA = { nodeId: 'peer-a', token: 'token-peer-a-123456' }
  const authB = { nodeId: 'peer-b', token: 'token-peer-b-123456' }
  const a = await publish(authA, 'q-a')
  const b = await publish(authB, 'q-b')

  const open = async (auth, events) => {
    let ready
    const readyPromise = new Promise(resolve => { ready = resolve })
    void connectEvents(
      { id: 'client', name: 'client', url: `http://127.0.0.1:${server.port}`, path: '/guild-remote/v1', token: DESKTOP_TOKEN, connectTimeoutMs: 2000, idleTimeoutMs: 5000 },
      {
        signal: controller.signal,
        auth,
        onReady: () => ready(),
        onEvent: (_name, payload) => events.push(payload),
      },
    ).catch(() => {})
    await readyPromise
  }
  await open(authA, eventsA)
  await open(authB, eventsB)

  const report = receiver.tools.get('guild_report')
  await report.execute({ summary: 'A done' }, { agent: { session: receiver.sessions.get(a.sessionId) } })
  const waitFor = async (list, ms = 2000) => {
    const start = Date.now()
    while (list.length === 0 && Date.now() - start < ms) await new Promise(resolve => setTimeout(resolve, 10))
  }
  await waitFor(eventsA)
  assert.equal(eventsA[0].questId, 'q-a')
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(eventsB.length, 0, 'peer B must not receive peer A report')

  await report.execute({ summary: 'B done' }, { agent: { session: receiver.sessions.get(b.sessionId) } })
  await waitFor(eventsB)
  assert.equal(eventsB[0].questId, 'q-b')
  assert.equal(eventsA.filter(event => event.questId === 'q-b').length, 0)
})

test('config: control.listen requires a concrete interface and a valid port', () => {
  const valid = normalizeConfig({
    control: { enabled: true, token: HUB_TOKEN, listen: { host: '192.168.1.20', port: 3099 } },
  })
  assert.deepEqual(valid.control.listen, { host: '192.168.1.20', port: 3099 })
  assert.deepEqual(
    normalizeConfig({ control: { enabled: true, token: HUB_TOKEN, listen: true } }).control.listen,
    { port: 3080 },
  )
  assert.deepEqual(
    normalizeConfig({ control: { enabled: true, token: HUB_TOKEN, listen: { port: 3099 } } }).control.listen,
    { port: 3099 },
  )
  assert.deepEqual(
    normalizeConfig({ control: { enabled: true, token: HUB_TOKEN, listen: { host: '192.168.1.20' } } }).control.listen,
    { host: '192.168.1.20', port: 3080 },
  )
  const wildcard = normalizeConfig({
    control: { enabled: true, token: HUB_TOKEN, listen: { host: '0.0.0.0', port: 3099 } },
  })
  assert.equal(wildcard.control.listen, undefined)
  assert.ok(wildcard.controlErrors.some(message => message.includes('wildcard')))
  const hostname = normalizeConfig({
    control: { enabled: true, token: HUB_TOKEN, listen: { host: 'localhost', port: 3099 } },
  })
  assert.equal(hostname.control.listen, undefined)
  assert.ok(hostname.controlErrors.some(message => message.includes('literal')))
})

test('control.listen opens a dedicated listener even when a host web server exists', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-dedicated-'))
  const port = await freePort()
  const receiver = makeFixture({
    config: {
      defaultPermissionPreset: 'read-only',
      control: {
        enabled: true,
        token: DESKTOP_TOKEN,
        nodeId: 'win',
        nodeName: '渲染机',
        peers: [{ id: HUB_ID, name: '开发机', token: HUB_TOKEN }],
        path: '/guild-remote/v1',
        ledgerFile: join(tmp, 'ledger.json'),
        listen: { host: '127.0.0.1', port },
      },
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
  assert.equal(receiver.handler(), undefined, 'control.listen must not register on the host web server')
  const peer = { id: 'win', name: '渲染机', url: `http://127.0.0.1:${port}`, path: '/guild-remote/v1', token: DESKTOP_TOKEN, timeoutMs: 3000 }
  const health = await waitForHealth(peer, HUB_AUTH)
  assert.equal(health.ok, true)
  assert.equal(health.node.id, 'win')
  const listed = await requestJson(peer, { route: '/workspaces', auth: HUB_AUTH })
  assert.deepEqual(listed.workspaces, [{ id: 'w-video', title: 'video', path: '/ws/video' }])
  const created = await requestJson(peer, {
    method: 'POST',
    route: '/quests',
    auth: HUB_AUTH,
    body: {
      protocol: 1,
      questId: 'q-dedicated',
      workspace: 'w-video',
      title: 'dedicated',
      quest: 'x',
      mode: 'unattended',
      client: { sessionId: 'S1', title: 'client' },
      initiator: { nodeId: 'linux', nodeName: '开发机' },
    },
  })
  assert.equal(created.ok, true)
  assert.equal(receiver.created.length, 1)
})

test('config: one local identity token plus trusted peer tokens', () => {
  const settings = normalizeConfig({
    control: { enabled: true, nodeId: 'hub', token: HUB_TOKEN },
    peers: [{ id: 'winbox', name: '渲染机', url: 'http://127.0.0.1:3080', token: DESKTOP_TOKEN }],
  })
  assert.equal(settings.control.enabled, true)
  assert.equal(settings.control.token, HUB_TOKEN, 'control.token is the local identity')
  assert.deepEqual(settings.control.trustedPeers, [{
    id: 'winbox', name: '渲染机', token: DESKTOP_TOKEN,
  }], 'peers[].token is the trusted remote identity')
  assert.equal(settings.peers[0].token, DESKTOP_TOKEN)

  const missingLocal = normalizeConfig({
    control: { enabled: true, nodeId: 'hub' },
    peers: [{ id: 'winbox', name: '渲染机', url: 'http://127.0.0.1:3080', token: DESKTOP_TOKEN }],
  })
  assert.equal(missingLocal.control.enabled, false)
  assert.ok(missingLocal.controlErrors.some(message => message.includes('identity token')))

  const noTrust = normalizeConfig({
    control: { enabled: true, nodeId: 'hub', token: HUB_TOKEN },
  })
  assert.equal(noTrust.control.enabled, false)
  assert.ok(noTrust.controlErrors.some(message => message.includes('trusted peer token')))
})

test('ed25519 peers authenticate by signed request and public keys', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-ed25519-'))
  const receiverKey = loadOrCreateIdentity({ file: join(tmp, 'win.pem') })
  const initiatorKey = loadOrCreateIdentity({ file: join(tmp, 'linux.pem') })
  const receiver = makeFixture({
    config: {
      defaultPermissionPreset: 'read-only',
      control: {
        enabled: true,
        auth: 'ed25519',
        nodeId: 'win',
        nodeName: '渲染机',
        privateKeyFile: join(tmp, 'win.pem'),
        peers: [{ id: 'linux', name: '开发机', publicKey: initiatorKey.publicKeyBase64 }],
        path: '/guild-remote/v1',
        ledgerFile: join(tmp, 'ledger.json'),
      },
    },
    workspaces: [{ id: 'w-video', title: 'video', path: '/ws/video' }],
    webServer: true,
  })
  const server = await serve(receiver.handler)
  const initiator = makeFixture({
    config: {
      defaultPermissionPreset: null,
      control: {
        enabled: false,
        auth: 'ed25519',
        nodeId: 'linux',
        nodeName: '开发机',
        privateKeyFile: join(tmp, 'linux.pem'),
      },
      peers: [{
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
    for (const cleanup of [...initiator.cleanups, ...receiver.cleanups]) {
      try { cleanup() } catch {}
    }
    await server.close()
    await rm(tmp, { recursive: true, force: true })
  })

  const published = await initiator.tools.get('guild_publish_quest').execute({
    workspace: 'win/w-video', quest: 'x', title: 'ed25519', mode: 'unattended',
  }, initiator.exec())
  assert.equal(published.peer, 'win')
  assert.match(published.sessionId, /^R/)
  const contractor = receiver.sessions.get(published.sessionId)
  await runReport(receiver, contractor, { summary: 'signed ok' })
  const outcome = await withTimeout(initiator.services.jobs.settled(published.jobId))
  assert.equal(outcome.status, 'completed')
  assert.match(outcome.result, /signed ok/)
})
