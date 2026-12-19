/**
 * Commission file delivery: local staging, auto-forward, fallback, report files,
 * and the content-addressed blob store used by peer transfers.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { config as configModule } from '../lib/runtime/config.js'
import { blobs } from '../lib/p2p/blobs.js'

const PRESET_SPECS = {
  'read-only': { sandbox: 'read-only', approval: 'ask' },
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
}

function makeSession(id, cwd) {
  return {
    id,
    header: { cwd },
    preset: undefined,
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
      records.set(id, { id, hooks })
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
    on() {
      return () => {}
    },
    logger: { info() {}, warn() {} },
  }
  return { ctx, tools }
}

function fixture({ files = true, attachments = true, config = {} } = {}) {
  const client = makeSession('S1', '/ws/a')
  const agent = makeSession('S2', '/ws/b')
  const sessions = new Map([['S1', client], ['S2', agent]])
  const agents = new Map([['S1', { session: client }], ['S2', { session: agent }]])
  const prompts = []
  const staged = []
  const cleanups = []
  let receipt = 0

  const presets = {
    current: session => session.preset ?? 'read-only',
    catalog: () => ({
      options: Object.keys(PRESET_SPECS).map(value => ({ value, name: value })),
      defaultOptions: Object.keys(PRESET_SPECS).map(value => ({ value, name: value })),
      defaultPreset: 'read-only',
    }),
    resolve: name => PRESET_SPECS[name],
    set: (session, name) => { session.preset = name },
  }

  const controller = {
    async create() {
      return { sessionId: 'S2' }
    },
    async prompt(request) {
      const session = sessions.get(request.sessionId)
      prompts.push(request)
      session.messages.push({ role: 'user', content: request.content, source: { rpcId: request.requestId } })
      return { accepted: true }
    },
    async state() {
      return { running: false, active: true }
    },
  }

  const uploads = files
    ? {
        async uploadStream({ data, name }) {
          let bytes = 0
          for await (const chunk of data) bytes += chunk.length
          const file = { attachmentId: `sha256:${String(++receipt).padStart(64, '0')}`, name, bytes }
          staged.push(file)
          return { receiptId: `receipt-${receipt}`, file }
        },
      }
    : undefined

  const services = {
    workspaceRegistry: {
      list: () => [{ id: 'w-a', title: 'alpha', path: '/ws/a' }, { id: 'w-b', title: 'beta', path: '/ws/b' }],
      get archivedSessionIds() { return [] },
      archiveSession() {},
      unarchiveSession() { return true },
    },
    sessionController: controller,
    sessions: { get: id => sessions.get(id) },
    agents: { get: id => agents.get(id) },
    permissionPresets: presets,
    sessionTitle: {
      get: session => ({ title: session.title }),
      rename: (session, title) => { session.title = title; return { title } },
    },
    approval: { overrideOf: () => undefined, request: async () => 'allowed-once' },
    workingDirectory: { get: session => session.header.cwd },
    sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) },
    jobs: makeJobs(),
    cleanups,
    ...(uploads === undefined ? {} : { fileUploads: uploads }),
    ...(attachments
      ? {
          attachments: {
            async *readFileStream(ref) {
              yield Buffer.from(ref.body ?? '')
            },
          },
        }
      : {}),
  }

  const built = makeCtx(services)
  apply(built.ctx, { defaultPermissionPreset: null, ...config })
  const exec = (sessionId = 'S1') => ({
    agent: { session: sessions.get(sessionId) },
    signal: new AbortController().signal,
    callId: 'call-1',
    rootCallId: 'call-1',
  })
  return { ...built, sessions, agents, prompts, staged, exec, services }
}

/** Record a tool result's rendered blocks as messages, the way the host does. */
function record(tools, name, args, value, session) {
  const tool = tools.get(name)
  let blocks = tool.output.render(args, value)
  if (typeof tool.projectContent === 'function') {
    blocks = tool.projectContent({ arguments: args }, { isError: false, value, content: blocks }) ?? blocks
  }
  session.messages.push({ role: 'tool', toolCallId: `${name}-${session.messages.length}`, content: blocks })
  return value
}

function blocksOf(request) {
  return (request?.content ?? [])
    .filter(block => block?.type === 'text')
    .map(block => {
      try {
        return JSON.parse(block.text)
      } catch {
        return undefined
      }
    })
    .filter(record => record !== undefined && typeof record.kind === 'string')
}

test('config: file limits have defaults and inconsistent bounds are refused', () => {
  const defaults = configModule.normalizeConfig({})
  assert.equal(defaults.receiver.maxFilesPerSet, 20)
  assert.equal(defaults.receiver.acceptFiles, true)
  assert.ok(defaults.receiver.maxFileSetBytes >= defaults.receiver.maxFileBytes)
  const broken = configModule.normalizeConfig({
    receiver: {
      maxFileBytes: 100,
      maxFileSetBytes: 50,
    },
  })
  assert.ok(broken.receiverErrors.some(message => message.includes('maxFileSetBytes')))
  const disabled = configModule.normalizeConfig({ receiver: { acceptFiles: false } })
  assert.equal(disabled.receiver.acceptFiles, false)
})

test('local publish stages explicit files and records their metadata', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-files-'))
  const path = join(tmp, 'spec.txt')
  await writeFile(path, 'hello')
  try {
    const f = fixture()
    const published = await f.tools.get('guild_publish_commission').execute({
      workspace: 'beta', commission: 'x', files: [path],
    }, f.exec())
    assert.equal(published.commission.status, 'in_progress')
    assert.equal(published.commission.round, 1)
    assert.equal(published.commission.delivery, 'job')
    assert.equal(published.commission.files.length, 1)
    assert.equal(published.commission.files[0].name, 'spec.txt')
    assert.equal(published.commission.files[0].bytes, 5)
    assert.deepEqual(published.commission.files[0].location, {
      protocol: 'local',
      extra: { path },
    })
    const request = f.prompts.find(item => item.sessionId === 'S2')
    assert.equal(request.content.filter(block => block.type === 'file').length, 1)
    const block = blocksOf(request).find(item => item.kind === 'guild.commission')
    assert.equal(block.files[0].name, 'spec.txt')
    assert.equal(block.files[0].location.protocol, 'local')
    // The tool result carries the same metadata, so a rebuild sees it.
    const tool = f.tools.get('guild_publish_commission')
    const rendered = tool.output.render({}, published)
    const content = tool.projectContent({}, { isError: false, value: published, content: rendered }) ?? rendered
    const durable = blocksOf({ content }).find(item => item.kind === 'guild.commission')
    assert.equal(durable.files[0].bytes, 5)
    assert.equal(durable.files[0].location.protocol, 'local')
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('publish auto-forwards the newest user message attachments', async () => {
  const f = fixture()
  f.sessions.get('S1').messages.push({
    role: 'user',
    content: [{ type: 'file', attachment: { attachmentId: 'sha256:aa', name: 'attached.txt', bytes: 8, body: 'attached' } }],
  })
  const published = await f.tools.get('guild_publish_commission').execute({ workspace: 'beta', commission: 'x' }, f.exec())
  assert.equal(published.commission.files[0].name, 'attached.txt')
  assert.equal(published.commission.files[0].bytes, 8)
  assert.equal(f.staged.some(file => file.name === 'attached.txt'), true)
})

test('publish without fileUploads falls back to local read-only paths', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-files-'))
  const path = join(tmp, 'spec.txt')
  await writeFile(path, 'hello')
  try {
    const f = fixture({ files: false })
    const published = await f.tools.get('guild_publish_commission').execute({
      workspace: 'beta', commission: 'x', files: [path],
    }, f.exec())
    assert.equal(published.commission.files.length, 1)
    assert.equal(published.commission.files[0].name, 'spec.txt')
    assert.deepEqual(published.commission.files[0].location, {
      protocol: 'local',
      extra: { path },
    })
    const request = f.prompts.find(item => item.sessionId === 'S2')
    const text = request.content.find(block => block.type === 'text').text
    assert.match(text, /spec\.txt/)
    assert.match(text, /fileUploads/)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('append stages files for the next instruction', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-files-'))
  const path = join(tmp, 'patch.diff')
  await writeFile(path, 'diff')
  try {
    const f = fixture()
    const published = await f.tools.get('guild_publish_commission').execute({
      workspace: 'beta', commission: 'x', title: 'x',
    }, f.exec())
    const appended = await f.tools.get('guild_append').execute({
      commissionId: published.commission.commissionId, message: 'apply this', files: [path],
    }, f.exec())
    assert.equal(appended.delivered, true)
    assert.equal(appended.commission.status, 'in_progress')
    assert.equal(appended.commission.round, 1)
    assert.equal(appended.commission.files[0].name, 'patch.diff')
    const request = f.prompts.at(-1)
    assert.equal(request.content.filter(block => block.type === 'file').length, 1)
    const block = blocksOf(request).find(item => item.kind === 'guild.commission')
    assert.equal(block.files[0].name, 'patch.diff')
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('prompt-delivered reports carry the files on the report message', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-files-'))
  const artifact = join(tmp, 'out.txt')
  await writeFile(artifact, 'prompt-result')
  try {
    const f = fixture({ config: { reportDelivery: 'prompt' } })
    const published = await f.tools.get('guild_publish_commission').execute({
      workspace: 'beta', commission: 'x', title: 'x',
    }, f.exec())
    const agent = f.sessions.get('S2')
    record(f.tools, 'guild_publish_commission', {}, published, agent)
    const reported = await f.tools.get('guild_report').execute({
      summary: 'done', files: [artifact],
    }, f.exec('S2'))
    assert.equal(reported.delivery, 'prompt')
    assert.equal(reported.files[0].name, 'out.txt')
    const message = f.sessions.get('S1').messages.find(item =>
      item.role === 'user' && item.content.some(block => block.type === 'file'))
    assert.ok(message)
    const block = blocksOf({ content: message.content }).find(item => item.kind === 'guild.report')
    assert.equal(block.files[0].name, 'out.txt')
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('a report with files posts a file message and settles the job', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'guild-files-'))
  const artifact = join(tmp, 'out.bin')
  await writeFile(artifact, 'result')
  try {
    const f = fixture()
    const published = await f.tools.get('guild_publish_commission').execute({
      workspace: 'beta', commission: 'x', title: 'x',
    }, f.exec())
    const agent = f.sessions.get('S2')
    // The commission was delivered into the agent; its own tool result records
    // the commission block so guild_report can find it.
    record(f.tools, 'guild_publish_commission', {}, published, agent)

    const reported = await f.tools.get('guild_report').execute({
      summary: 'done', files: [artifact],
    }, f.exec('S2'))
    assert.equal(reported.files[0].name, 'out.bin')
    const outcome = await f.services.jobs.settled(published.commission.jobId)
    assert.equal(outcome.status, 'completed')
    assert.match(outcome.result, /out\.bin/)
    const fileMessage = f.sessions.get('S1').messages.find(message =>
      message.role === 'user' && message.content.some(block => block.type === 'file'))
    assert.ok(fileMessage)
    assert.match(String(fileMessage.source.rpcId), /:files$/)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('p2p blob store is content-addressed, per-commission, and never expires files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'guild-blobs-'))
  try {
    const store = blobs.createBlobStore({ root, maxFileBytes: 1024, maxBytesPerCommission: 64 })
    const stored = await store.put('q-commission-1', [Buffer.from('blob-bytes')])
    assert.match(stored.digest, /^sha256:[a-f0-9]{64}$/)
    assert.equal(stored.bytes, 10)
    const path = await store.getPath('q-commission-1', stored.digest)
    assert.ok(path)
    assert.equal(await readFile(path, 'utf8'), 'blob-bytes')
    assert.ok(path.includes(encodeURIComponent('q-commission-1')), 'files are stored under the commission id')
    assert.equal(store.prune, undefined, 'the p2p store has no plugin cleanup pass')
    assert.equal(await store.getPath('q-commission-2', stored.digest), undefined, 'another commission cannot read it')
    assert.equal(await store.getPath('q-commission-1', 'sha256:' + '0'.repeat(64)), undefined)
    await assert.rejects(
      () => store.put('q-commission-1', [Buffer.alloc(100)]),
      error => error.code === 'blob-quota',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
