/**
 * Mount-level behaviour: the plugin registers its whole tool set from apply,
 * publishes a quest into a fresh session, restores an archived contractor, and
 * cascades archives from either host event.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply } from '../index.js'

function makeSession(id, cwd) {
  return {
    id,
    header: { cwd },
    preset: undefined,
    title: undefined,
    events: [],
    append(type, data) {
      const event = { type, data, seq: this.events.length, time: Date.now() }
      this.events.push(event)
      return event
    },
  }
}

function makeCtx(services) {
  const tools = new Map()
  const registrations = []
  const listeners = new Map()
  const provided = new Map()
  const ctx = {
    get: name => name === 'tools' ? ctx.tools : services[name],
    tools: {
      register(definition) {
        registrations.push({ name: definition.name })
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
    provide(name, value) {
      provided.set(name, value)
      ctx[name] = value
      return () => {
        provided.delete(name)
        delete ctx[name]
      }
    },
    logger: { info() {}, warn() {} },
  }
  return { ctx, tools, registrations, listeners, provided }
}

const PRESET_SPECS = {
  'read-only': { sandbox: 'read-only', approval: 'ask' },
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
  'danger-full-access': { sandbox: 'danger-full-access', approval: 'ask' },
}

function fixture({ withController = true } = {}) {
  const client = makeSession('S1', '/ws/a')
  const contractor = makeSession('S2', '/ws/b')
  const sessions = new Map([['S1', client], ['S2', contractor]])
  const archived = []
  const created = []
  const prompts = []
  const archiveCalls = []
  const cleanups = []

  const controller = {
    async create(request) {
      created.push(request)
      return { sessionId: 'S2' }
    },
    async prompt(request, signal) {
      prompts.push({ request, signal })
      return { accepted: true }
    },
    async state() {
      return { running: false, active: true }
    },
  }

  const presets = {
    current: () => 'read-only',
    resolve: name => {
      if (PRESET_SPECS[name] === undefined) throw new Error(`unknown preset ${name}`)
      return PRESET_SPECS[name]
    },
    set: (session, name) => { session.preset = name },
    catalog: () => ({
      options: Object.keys(PRESET_SPECS).map(value => ({ value, name: value })),
      defaultOptions: Object.keys(PRESET_SPECS).map(value => ({ value, name: value })),
      defaultPreset: 'read-only',
    }),
  }

  const registry = {
    list: () => [
      { id: 'w-a', title: 'alpha', path: '/ws/a' },
      { id: 'w-b', title: 'beta', path: '/ws/b' },
    ],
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
    workspaceRegistry: registry,
    sessionController: withController ? controller : undefined,
    permissionPresets: withController ? presets : undefined,
    sessions: { get: id => sessions.get(id) },
    agents: { get: id => (id === 'S1' ? { session: client } : undefined) },
    sessionTitle: { get: () => ({ title: 'A' }), rename: () => ({ title: 'renamed' }) },
    approval: { overrideOf: () => undefined, request: async () => 'allowed-once' },
    workingDirectory: { get: session => session.header.cwd },
    sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) },
    cleanups,
  }
  const built = makeCtx(services)
  const clientAgent = { session: client }
  const exec = () => ({ agent: clientAgent, signal: new AbortController().signal, callId: 'call-1' })
  apply(built.ctx, {})
  return { ...built, services, client, contractor, archived, created, prompts, archiveCalls, exec, clientAgent }
}

test('apply registers discovery and all six quest tools once the Session controller is composed', () => {
  const f = fixture()
  assert.deepEqual([...f.tools.keys()].sort(), [
    'guild_append',
    'guild_collect',
    'guild_list_quests',
    'guild_list_workspaces',
    'guild_publish_quest',
    'guild_report',
    'guild_resume',
  ])
  assert.equal(f.registrations.length, 7)
})

test('publish creates a contractor and delivers the requirement with a commit signal', async () => {
  const f = fixture()
  const published = await f.tools.get('guild_publish_quest').execute({ workspace: 'beta', quest: 'x' }, f.exec())
  assert.equal(published.sandboxPermission, 'read-only')
  assert.equal(f.contractor.preset, 'read-only')
  assert.equal(f.created.length, 1)
  assert.equal(f.prompts.length, 1)
  assert.equal(f.prompts[0].signal.aborted, false)
})

test('resume restores and wakes an archived contractor', async () => {
  const f = fixture()
  await f.tools.get('guild_publish_quest').execute({ workspace: 'beta', quest: 'x' }, f.exec())
  f.archived.push('S2')

  const resumed = await f.tools.get('guild_resume').execute({}, f.exec())
  assert.equal(resumed.resumed[0].restored, true)
  assert.equal(resumed.resumed[0].delivered, true)
  assert.equal(f.archived.includes('S2'), false)
})

test('both host archive events cascade the contractor archive with stopActivity', async () => {
  const f = fixture()
  await f.tools.get('guild_publish_quest').execute({ workspace: 'beta', quest: 'x' }, f.exec())
  for (const event of ['workspace/session-stop', 'workspace/session-archived']) {
    assert.equal(f.listeners.has(event), true, `${event} must be subscribed`)
    const [listener] = f.listeners.get(event)
    await listener({ sessionId: 'S1' })
    await new Promise(done => setTimeout(done, 10))
    assert.equal(f.archiveCalls.at(-1)[0], 'S2')
    assert.deepEqual(f.archiveCalls.at(-1)[1], { stopActivity: true })
  }
})

test('a profile without sessionController keeps discovery only', async () => {
  const f = fixture({ withController: false })
  assert.deepEqual([...f.tools.keys()], ['guild_list_workspaces'])
})

test('the target parameter defaults to local and its enum comes from the registry', () => {
  const f = fixture()
  const target = f.tools.get('guild_publish_quest').parameters.properties.target
  assert.equal(target.default, 'local')
  assert.deepEqual(target.enum, ['local', 'remote', 'guild-server'])
})

test('a publish result records targetKind and unknown targets are rejected before side effects', async () => {
  const f = fixture()
  const published = await f.tools.get('guild_publish_quest').execute({ workspace: 'beta', quest: 'x' }, f.exec())
  assert.equal(published.targetKind, 'local')
  await assert.rejects(
    () => f.tools.get('guild_publish_quest').execute({ target: 'nope', workspace: 'beta', quest: 'y' }, f.exec()),
    /unknown target "nope"; use one of: local, remote, guild-server/,
  )
  assert.equal(f.created.length, 1, 'an unknown target must not create another session')
})

test('only guild_publish_quest carries target; the other tools derive it from the cache', async () => {
  const f = fixture()
  for (const name of ['guild_list_workspaces', 'guild_list_quests', 'guild_collect', 'guild_append', 'guild_resume', 'guild_report']) {
    assert.equal(f.tools.get(name).parameters.properties.target, undefined, `${name} has no target parameter`)
  }
  assert.equal(f.tools.get('guild_publish_quest').parameters.properties.target.default, 'local')

  const published = await f.tools.get('guild_publish_quest').execute(
    { target: 'local', workspace: 'beta', quest: 'x' },
    f.exec(),
  )
  assert.equal(published.sandboxPermission, 'read-only')

  // A local workspace cannot be reached through the remote module.
  await assert.rejects(
    () => f.tools.get('guild_publish_quest').execute({ target: 'remote', workspace: 'beta', quest: 'y' }, f.exec()),
    /unknown workspace/,
  )

  // The record-derived tools follow the cached record, with no target argument.
  const contractorExec = () => ({ agent: { session: f.contractor }, signal: new AbortController().signal, callId: 'call-2' })
  assert.equal((await f.tools.get('guild_list_quests').execute({}, f.exec())).quests.length, 1)
  assert.equal((await f.tools.get('guild_report').execute({ summary: 'done' }, contractorExec())).delivered, true)
})

test('a third-party plugin registers a target through sessionGuild and tools dispatch to it', async () => {
  const f = fixture()
  const service = f.provided.get('sessionGuild')
  assert.equal(service.apiVersion, 1)
  assert.deepEqual(service.listTargets().map(target => target.label), ['local', 'remote', 'guild-server'])
  assert.equal(service.registerBuiltin, undefined, 'the public service cannot register or replace built-ins')

  const seen = []
  let sequence = 0
  const dispose = service.registerTarget({
    kind: 'acme',
    label: 'acme',
    description: 'Acme cloud',
    listWorkspaces: async (_request, context) => {
      assert.equal(context.kind, 'acme')
      return { workspaces: [{ id: 'w-acme', title: 'Acme', current: false, ref: 'acme-w' }] }
    },
    publish: async ({ args, exec }, context) => {
      seen.push({ kind: context.kind, label: context.label, quest: args.quest })
      const questId = `q-acme-${++sequence}`
      const contractorSessionId = sequence === 1 ? 'S2' : `S-acme-${sequence}`
      await context.quests.add({
        id: questId,
        clientSessionId: String(exec.agent.session.id),
        contractorSessionId,
        workspace: String(args.workspace),
        workspacePath: '/acme',
        sandboxPermission: 'read-only',
        quest: String(args.quest),
        label: String(args.title ?? 'acme'),
        status: 'in_progress',
        delivery: 'prompt',
        round: 1,
      })
      return {
        questId,
        sessionId: contractorSessionId,
        clientSessionId: String(exec.agent.session.id),
        workspace: String(args.workspace),
        path: '/acme',
        sandboxPermission: 'read-only',
        status: 'in_progress',
        round: 1,
        notes: ['acme target'],
      }
    },
    observe: async () => ({ archived: false, running: false }),
    refresh: async () => undefined,
    report: async ({ record, args }, context) => {
      await context.quests.patch(record.id, {
        status: 'completed',
        summary: String(args.summary),
        round: record.round ?? 1,
      })
      return {
        delivered: false,
        delivery: 'remote',
        settled: false,
        to: '',
        questId: record.id,
        round: record.round ?? 1,
        outcome: 'completed',
      }
    },
  })

  let target = f.tools.get('guild_publish_quest').parameters.properties.target
  assert.ok(target.enum.includes('acme'), 'registering a target refreshes the publish enum')

  const listed = await f.tools.get('guild_list_workspaces').execute({}, f.exec())
  assert.equal(listed.workspaces.find(row => row.target === 'acme')?.id, 'w-acme')
  assert.equal(listed.targets.find(row => row.target === 'acme')?.ok, true)

  const published = await f.tools.get('guild_publish_quest').execute({
    target: 'acme',
    workspace: 'w-acme',
    quest: 'do the thing',
    title: 'acme quest',
  }, f.exec())
  assert.equal(published.targetKind, 'acme')
  assert.deepEqual(seen, [{ kind: 'acme', label: 'acme', quest: 'do the thing' }])

  const contractorExec = () => ({
    agent: { session: f.contractor },
    signal: new AbortController().signal,
    callId: 'call-contractor',
  })
  const reported = await f.tools.get('guild_report').execute({ summary: 'first done' }, contractorExec())
  assert.equal(reported.outcome, 'completed')

  // A second open quest verifies discovery/refresh after the extension leaves.
  await f.tools.get('guild_publish_quest').execute({
    target: 'acme',
    workspace: 'w-acme',
    quest: 'second quest',
    title: 'acme second',
  }, f.exec())
  assert.equal(
    (await f.tools.get('guild_list_quests').execute({}, f.exec())).quests.find(item => item.questId === published.questId)?.status,
    'completed',
  )

  dispose()
  target = f.tools.get('guild_publish_quest').parameters.properties.target
  assert.equal(target.enum.includes('acme'), false, 'disposing a target removes it from the publish enum')

  const collected = await f.tools.get('guild_collect').execute({}, f.exec())
  const open = collected.quests.find(item => item.title === 'acme second')
  assert.match(open.note, /target "acme" is not installed/)
  await assert.rejects(
    () => f.tools.get('guild_append').execute({ sessionId: String(published.sessionId), message: 'next' }, f.exec()),
    /target "acme" is not installed/,
  )
})
