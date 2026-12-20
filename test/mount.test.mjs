/**
 * Mount-level behaviour: the plugin registers its whole tool set from apply,
 * publishes a commission into a fresh session, restores an archived agent, and
 * cascades archives from either host event.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply } from '../index.js'
import { commissionView } from '../lib/shared/commission-view.js'
import { publishRender } from '../lib/shared/publish-render.js'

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

/** Poll until check holds; avoids a fixed sleep racing the async archive cascade. */
async function waitFor(check, ms = 3000) {
  const start = Date.now()
  while (!(await check()) && Date.now() - start < ms) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return await check()
}

const PRESET_SPECS = {
  'read-only': { sandbox: 'read-only', approval: 'ask' },
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
  'danger-full-access': { sandbox: 'danger-full-access', approval: 'ask' },
}

function fixture({ withController = true } = {}) {
  const client = makeSession('S1', '/ws/a')
  const agent = makeSession('S2', '/ws/b')
  const sessions = new Map([['S1', client], ['S2', agent]])
  const archived = []
  const created = []
  const prompts = []
  const archiveCalls = []
  const cleanups = []
  const counters = { archivedIdsReads: 0 }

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
      counters.archivedIdsReads += 1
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
    permissionPresets: presets,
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
  return { ...built, services, client, agent, archived, created, prompts, archiveCalls, counters, exec, clientAgent }
}

test('apply registers all seven Guild tools', () => {
  const f = fixture()
  assert.deepEqual([...f.tools.keys()].sort(), [
    'guild_append',
    'guild_collect',
    'guild_list_commissions',
    'guild_list_workspaces',
    'guild_publish_commission',
    'guild_report',
    'guild_resume',
  ])
  assert.equal(f.registrations.length, 7)
})

test('publish creates a agent and delivers the requirement with a commit signal', async () => {
  const f = fixture()
  const published = await f.tools.get('guild_publish_commission').execute({ workspace: 'beta', commission: 'x' }, f.exec())
  assert.equal(published.commission.sandboxPermission, 'read-only')
  assert.equal(f.agent.preset, 'read-only')
  assert.equal(f.created.length, 1)
  assert.equal(f.prompts.length, 1)
  assert.equal(f.prompts[0].signal.aborted, false)
})

test('resume restores and wakes an archived agent', async () => {
  const f = fixture()
  await f.tools.get('guild_publish_commission').execute({ workspace: 'beta', commission: 'x' }, f.exec())
  f.archived.push('S2')

  const resumed = await f.tools.get('guild_resume').execute({}, f.exec())
  assert.equal(resumed.resumed[0].restored, true)
  assert.equal(resumed.resumed[0].delivered, true)
  assert.equal(resumed.resumed[0].commission.status, 'in_progress')
  assert.equal(resumed.resumed[0].commission.commissionSessionId, undefined)
  assert.equal(f.archived.includes('S2'), false)
})

test('both host archive events cascade the agent archive with stopActivity', async () => {
  for (const event of ['workspace/session-stop', 'workspace/session-archived']) {
    // Each event gets its own fixture so a leftover call from one iteration can
    // never satisfy the assertion for the other event.
    const f = fixture()
    await f.tools.get('guild_publish_commission').execute({ workspace: 'beta', commission: 'x' }, f.exec())
    assert.equal(f.listeners.has(event), true, `${event} must be subscribed`)
    const [listener] = f.listeners.get(event)
    const callsBefore = f.archiveCalls.length

    await listener({ sessionId: 'S1' })
    assert.equal(
      await waitFor(() => f.archiveCalls.length === callsBefore + 1),
      true,
      `${event} must archive the commissionSession exactly once`,
    )
    assert.equal(f.archiveCalls.length, callsBefore + 1)
    assert.equal(f.archiveCalls.at(-1)[0], 'S2')
    assert.deepEqual(f.archiveCalls.at(-1)[1], { stopActivity: true })

    // A repeated event is a no-op once the agent is archived: wait until the
    // cascade has re-read the archived set, then confirm no new archive call.
    const readsBefore = f.counters.archivedIdsReads
    await listener({ sessionId: 'S1' })
    assert.equal(
      await waitFor(() => f.counters.archivedIdsReads > readsBefore),
      true,
      `${event} must re-check the archived set for a repeated event`,
    )
    assert.equal(f.archiveCalls.length, callsBefore + 1, `${event} must not archive the agent twice`)
  }
})

test('append keeps the delivered follow-up when observation fails', async () => {
  const f = fixture()
  const published = await f.tools.get('guild_publish_commission').execute({ workspace: 'beta', commission: 'x' }, f.exec())
  f.services.sessions.get = () => {
    throw new Error('host read failed')
  }
  const deliveredBefore = f.prompts.length

  const appended = await f.tools.get('guild_append').execute({
    commissionId: published.commission.commissionId,
    message: 'next step',
  }, f.exec())

  assert.equal(appended.delivered, true)
  assert.equal(appended.commission.commissionId, published.commission.commissionId)
  assert.equal(appended.commission.status, 'in_progress')
  assert.equal(appended.commission.round, 1)
  assert.equal(appended.commission.running, false, 'a failed observation reports the safe default')
  assert.ok(
    appended.commission.notes?.some(note => /无法观察 commissionSession 状态：host read failed/.test(note)),
    'the result records why running is unknown',
  )
  assert.equal(f.prompts.length, deliveredBefore + 1, 'the follow-up was still delivered')
})

test('append reports the live running state when observation succeeds', async () => {
  const f = fixture()
  const published = await f.tools.get('guild_publish_commission').execute({ workspace: 'beta', commission: 'x' }, f.exec())
  f.services.sessionController.state = async () => ({ running: true, active: true })

  const appended = await f.tools.get('guild_append').execute({
    commissionId: published.commission.commissionId,
    message: 'next step',
  }, f.exec())

  assert.equal(appended.delivered, true)
  assert.equal(appended.commission.running, true)
  assert.equal(appended.commission.notes, undefined, 'no observation failure note is added')
})

test('resume still wakes the agent and reports a note when observation fails', async () => {
  const f = fixture()
  await f.tools.get('guild_publish_commission').execute({ workspace: 'beta', commission: 'x' }, f.exec())
  f.archived.push('S2')
  f.services.sessions.get = () => {
    throw new Error('host read failed')
  }
  const deliveredBefore = f.prompts.length

  const resumed = await f.tools.get('guild_resume').execute({}, f.exec())

  assert.equal(resumed.resumed.length, 1)
  assert.equal(resumed.resumed[0].restored, true)
  assert.equal(resumed.resumed[0].delivered, true)
  assert.equal(resumed.resumed[0].commission.status, 'in_progress')
  assert.ok(
    resumed.resumed[0].commission.notes?.some(note => /无法观察 commissionSession 状态：host read failed/.test(note)),
    'the resume result records the failed observation',
  )
  assert.equal(f.prompts.length, deliveredBefore + 1, 'the agent was still woken')
  assert.equal(f.archived.includes('S2'), false)
})

test('list_commissions degrades to a note when local observation fails, keeping the record', async () => {
  const f = fixture()
  const published = await f.tools.get('guild_publish_commission').execute({ workspace: 'beta', commission: 'x' }, f.exec())
  const originalGet = f.services.sessions.get
  f.services.sessions.get = () => {
    throw new Error('host read failed')
  }

  const failed = await f.tools.get('guild_list_commissions').execute({}, f.exec())
  assert.equal(failed.commissions.length, 1)
  assert.equal(failed.commissions[0].commissionId, published.commission.commissionId)
  assert.equal(failed.commissions[0].status, 'in_progress')
  assert.equal(failed.commissions[0].round, 1)
  assert.equal(failed.commissions[0].archived, undefined, 'unknown archive state is not reported as false')
  assert.equal(failed.commissions[0].running, undefined, 'unknown running state is not reported as false')
  assert.ok(
    failed.commissions[0].notes?.some(note => /无法观察 commissionSession 状态：host read failed/.test(note)),
    'the row explains the unavailable observation',
  )

  f.services.sessions.get = originalGet
  const observed = await f.tools.get('guild_list_commissions').execute({}, f.exec())
  assert.equal(observed.commissions[0].archived, false)
  assert.equal(observed.commissions[0].running, false)
})

test('a profile without sessionController still registers every tool', async () => {
  const f = fixture({ withController: false })
  assert.equal(f.tools.size, 7)
  assert.deepEqual([...f.tools.keys()].sort(), [
    'guild_append',
    'guild_collect',
    'guild_list_commissions',
    'guild_list_workspaces',
    'guild_publish_commission',
    'guild_report',
    'guild_resume',
  ])
  const listed = await f.tools.get('guild_list_workspaces').execute({}, f.exec())
  assert.ok(listed.workspaces.some(row => row.implementation === 'local'))
})

test('the implementation parameter defaults to local and its enum comes from the registry', () => {
  const f = fixture()
  const implementation = f.tools.get('guild_publish_commission').parameters.properties.implementation
  assert.equal(implementation.default, 'local')
  assert.deepEqual(implementation.enum, ['local', 'p2p', 'guild-server'])
})

test('the default permission text shows the localized preset label', () => {
  const f = fixture()
  const sandboxPermission = f.tools.get('guild_publish_commission').parameters.properties.sandboxPermission
  assert.match(sandboxPermission.description, /以「仅可查看」启动/)
})

test('a publish result exposes only the public Commission and unknown implementations are rejected before side effects', async () => {
  const f = fixture()
  const published = await f.tools.get('guild_publish_commission').execute({ workspace: 'beta', commission: 'x' }, f.exec())
  assert.deepEqual(Object.keys(published).sort(), ['commission'])
  const commission = published.commission
  assert.deepEqual(Object.keys(commission).sort(), [
    'acceptance',
    'commissionId',
    'delivery',
    'implementation',
    'notes',
    'round',
    'sandboxPermission',
    'status',
    'title',
    'workspace',
  ])
  assert.equal(commission.commissionId.length > 0, true)
  assert.equal(commission.title, 'x')
  assert.equal(commission.workspace, 'beta')
  assert.equal(commission.status, 'in_progress')
  assert.equal(commission.acceptance, 'pending')
  assert.equal(commission.round, 1)
  assert.equal(commission.delivery, 'prompt')
  assert.equal(commission.sandboxPermission, 'read-only')
  assert.ok(Array.isArray(commission.notes))
  for (const internal of [
    'clientSessionId',
    'commissionSessionId',
    'path',
    'workspacePath',
    'node',
    'nodeName',
    'sandboxPermissionKnown',
  ]) {
    assert.equal(commission[internal], undefined, `${internal} must not appear on a public Commission`)
  }

  const tool = f.tools.get('guild_publish_commission')
  assert.deepEqual(Object.keys(tool.output.schema.properties).sort(), ['commission'])
  assert.deepEqual(tool.output.schema.required, ['commission'])
  const commissionSchema = tool.output.schema.properties.commission
  assert.deepEqual(Object.keys(commissionSchema.properties).sort(), [
    'acceptance',
    'archived',
    'commissionId',
    'delivery',
    'extra',
    'files',
    'implementation',
    'jobId',
    'notes',
    'question',
    'round',
    'running',
    'sandboxPermission',
    'status',
    'suggestedWorkspace',
    'title',
    'workspace',
    'workspaceDescriptionUpdatedAt',
  ])
  assert.deepEqual(commissionSchema.required, ['commissionId', 'title', 'workspace', 'status', 'round'])
  assert.equal(commissionSchema.additionalProperties, false)
  assert.equal(commissionSchema.properties.commissionSessionId, undefined)
  assert.equal(commissionSchema.properties.node, undefined)
  assert.equal(commissionSchema.properties.nodeName, undefined)
  assert.deepEqual(commissionSchema.properties.notes, { type: 'array', items: { type: 'string' } })
  const extraSchema = commissionSchema.properties.extra
  assert.equal(extraSchema.type, undefined)
  assert.equal(extraSchema.properties, undefined)
  assert.equal(extraSchema.required, undefined)
  assert.equal(extraSchema.additionalProperties, undefined)
  const receipt = tool.output.render({ workspace: 'beta', commission: 'x' }, published)
  assert.equal(receipt.length, 1)
  assert.deepEqual(JSON.parse(receipt[0].text), published)
  const content = tool.projectContent({}, { isError: false, value: published, content: receipt }) ?? receipt
  const block = content.map(item => {
    try { return JSON.parse(item.text) } catch { return undefined }
  }).find(item => item?.kind === 'guild.commission')
  assert.equal(block.commissionId, commission.commissionId)
  assert.equal(block.clientSessionId, 'S1')
  assert.equal(block.commissionSessionId, 'S2')
  assert.equal(block.workspacePath, '/ws/b')
  assert.equal(block.implementation, 'local')
  assert.equal(block.round, 1)
  await assert.rejects(
    () => f.tools.get('guild_publish_commission').execute({ implementation: 'nope', workspace: 'beta', commission: 'y' }, f.exec()),
    /未知的 implementation "nope"；可选值：local, p2p, guild-server/,
  )
  assert.equal(f.created.length, 1, 'an unknown implementation must not create another session')
})

test('only guild_publish_commission carries implementation; the other tools derive it from the cache', async () => {
  const f = fixture()
  for (const name of ['guild_list_workspaces', 'guild_list_commissions', 'guild_collect', 'guild_append', 'guild_resume', 'guild_report']) {
    assert.equal(f.tools.get(name).parameters.properties.implementation, undefined, `${name} has no implementation parameter`)
  }
  assert.equal(f.tools.get('guild_publish_commission').parameters.properties.implementation.default, 'local')

  const published = await f.tools.get('guild_publish_commission').execute(
    { implementation: 'local', workspace: 'beta', commission: 'x' },
    f.exec(),
  )
  assert.equal(published.commission.sandboxPermission, 'read-only')

  // A local workspace cannot be reached through the p2p module.
  await assert.rejects(
    () => f.tools.get('guild_publish_commission').execute({ implementation: 'p2p', workspace: 'beta', commission: 'y' }, f.exec()),
    /未知工作区/,
  )

  // The record-derived tools follow the cached record, with no implementation argument.
  const agentExec = () => ({ agent: { session: f.agent }, signal: new AbortController().signal, callId: 'call-2' })
  const listed = await f.tools.get('guild_list_commissions').execute({}, f.exec())
  assert.equal(listed.commissions.length, 1)
  assert.equal(listed.commissions[0].workspace, 'beta')
  assert.equal(listed.commissions[0].commissionSessionId, undefined)
  assert.equal((await f.tools.get('guild_report').execute({ summary: 'done' }, agentExec())).delivered, true)
})

test('a third-party plugin registers an implementation through sessionGuild and tools dispatch to it', async () => {
  const f = fixture()
  const service = f.provided.get('sessionGuild')
  assert.equal(service.apiVersion, 1)
  assert.deepEqual(service.listImplementations().map(implementation => implementation.label), ['local', 'p2p', 'guild-server'])
  assert.equal(service.registerBuiltin, undefined, 'the public service cannot register or replace built-ins')

  const seen = []
  let sequence = 0
  const dispose = service.registerImplementation({
    kind: 'acme',
    label: 'acme',
    description: 'Acme cloud',
    listWorkspaces: async (_request, { createContext }) => {
      const context = createContext()
      assert.equal(context.kind, 'acme')
      return { workspaces: [{ id: 'w-acme', title: 'Acme', current: false, ref: 'acme-w' }] }
    },
    publish: async ({ args, exec }, { createContext }) => {
      const context = createContext()
      seen.push({ kind: context.kind, label: context.label, commission: args.commission })
      const commissionId = `q-acme-${++sequence}`
      const commissionSessionId = sequence === 1 ? 'S2' : `S-acme-${sequence}`
      const notes = ['acme implementation']
      await context.commissions.add({
        id: commissionId,
        clientSessionId: String(exec.agent.session.id),
        commissionSessionId,
        workspace: String(args.workspace),
        workspacePath: '/acme',
        sandboxPermission: 'read-only',
        commission: String(args.commission),
        label: String(args.title ?? 'acme'),
        status: 'in_progress',
        delivery: 'prompt',
        round: 1,
      })
      const pendingBlock = publishRender.publishCommissionBlock({
        commissionId,
        sessionId: commissionSessionId,
        clientSessionId: String(exec.agent.session.id),
        workspace: String(args.workspace),
        path: '/acme',
        sandboxPermission: 'read-only',
        status: 'in_progress',
        round: 1,
        implementation: context.kind,
        notes,
      })
      return {
        pendingBlock,
        result: {
          commission: commissionView.commissionView({
            commissionId,
            clientSessionId: String(exec.agent.session.id),
            commissionSessionId,
            workspace: String(args.workspace),
            workspacePath: '/acme',
            sandboxPermission: 'read-only',
            commission: String(args.commission),
            label: String(args.title ?? 'acme'),
            status: 'in_progress',
            delivery: 'prompt',
            round: 1,
            notes,
            extra: { node: 'n-acme', nodeName: 'Acme Node', transport: { retries: 2 } },
          }),
        },
      }
    },
    observe: async () => ({ archived: false, running: false }),
    refresh: async () => undefined,
    report: async ({ record, args }, { createContext }) => {
      const context = createContext()
      await context.commissions.patch(record.id, {
        status: 'completed',
        summary: String(args.summary),
        round: record.round ?? 1,
      })
      return {
        delivered: false,
        delivery: 'remote',
        settled: false,
        to: '',
        commissionId: record.id,
        round: record.round ?? 1,
        outcome: 'completed',
      }
    },
  })

  let implementation = f.tools.get('guild_publish_commission').parameters.properties.implementation
  assert.ok(implementation.enum.includes('acme'), 'registering an implementation refreshes the publish enum')

  const listed = await f.tools.get('guild_list_workspaces').execute({}, f.exec())
  assert.equal(listed.workspaces.find(row => row.implementation === 'acme')?.id, 'w-acme')
  assert.deepEqual(
    Object.keys(listed.workspaces.find(row => row.implementation === 'acme')).sort(),
    ['current', 'id', 'implementation', 'title'],
    'workspace rows expose reference fields only',
  )
  assert.equal(listed.implementations.find(row => row.implementation === 'acme')?.kind, 'acme')
  for (const row of listed.implementations) {
    assert.deepEqual(Object.keys(row).sort(), ['implementation', 'kind'])
  }

  const published = await f.tools.get('guild_publish_commission').execute({
    implementation: 'acme',
    workspace: 'w-acme',
    commission: 'do the thing',
    title: 'acme commission',
  }, f.exec())
  assert.deepEqual(Object.keys(published).sort(), ['commission'])
  assert.ok(published.commission.notes.includes('acme implementation'))
  assert.equal(published.commission.title, 'acme commission')
  assert.equal(published.commission.workspace, 'w-acme')
  assert.equal(published.commission.commissionSessionId, undefined)
  assert.equal(published.commission.node, undefined)
  assert.equal(published.commission.nodeName, undefined)
  assert.deepEqual(published.commission.extra, {
    node: 'n-acme',
    nodeName: 'Acme Node',
    transport: { retries: 2 },
  })
  assert.deepEqual(seen, [{ kind: 'acme', label: 'acme', commission: 'do the thing' }])

  const agentExec = () => ({
    agent: { session: f.agent },
    signal: new AbortController().signal,
    callId: 'call-agent',
  })
  const reported = await f.tools.get('guild_report').execute({ summary: 'first done' }, agentExec())
  assert.equal(reported.outcome, 'completed')

  // A second open commission verifies discovery/refresh after the extension leaves.
  const second = await f.tools.get('guild_publish_commission').execute({
    implementation: 'acme',
    workspace: 'w-acme',
    commission: 'second commission',
    title: 'acme second',
  }, f.exec())
  assert.equal(
    (await f.tools.get('guild_list_commissions').execute({}, f.exec())).commissions.find(item => item.commissionId === published.commission.commissionId)?.status,
    'completed',
  )

  dispose()
  implementation = f.tools.get('guild_publish_commission').parameters.properties.implementation
  assert.equal(implementation.enum.includes('acme'), false, 'disposing an implementation removes it from the publish enum')

  const listedAfterDispose = await f.tools.get('guild_list_commissions').execute({}, f.exec())
  const disposedRow = listedAfterDispose.commissions.find(item => item.commissionId === second.commission.commissionId)
  assert.equal(disposedRow.archived, undefined, 'unavailable observation must not report a false archive fact')
  assert.equal(disposedRow.running, undefined, 'unavailable observation must not report a false running fact')
  assert.ok(
    disposedRow.notes.some(note => /implementation "acme" 未安装或已卸载/.test(note)),
    'list reports an uninstalled implementation in notes',
  )

  const open = await f.tools.get('guild_collect').execute({ commissionId: second.commission.commissionId }, f.exec())
  assert.ok(
    open.commission.notes.some(note => /implementation "acme" 未安装或已卸载/.test(note)),
    'collect reports an uninstalled implementation in notes',
  )
  await assert.rejects(
    () => f.tools.get('guild_append').execute({ commissionId: published.commission.commissionId, message: 'next' }, f.exec()),
    /implementation "acme" 未安装或已卸载/,
  )
})

test('a failing discovery implementation is omitted from the result', async () => {
  const f = fixture()
  const service = f.provided.get('sessionGuild')
  service.registerImplementation({
    kind: 'broken',
    label: 'broken',
    listWorkspaces: async () => {
      throw new Error('offline')
    },
  })
  service.registerImplementation({
    kind: 'reported-error',
    label: 'reported-error',
    listWorkspaces: async () => ({
      workspaces: [{ id: 'ignored', title: 'Ignored', current: false }],
      error: 'unavailable',
    }),
  })

  const listed = await f.tools.get('guild_list_workspaces').execute({}, f.exec())
  assert.equal(listed.implementations.some(row => row.implementation === 'broken'), false)
  assert.equal(listed.implementations.some(row => row.implementation === 'reported-error'), false)
  assert.equal(listed.workspaces.some(row => row.implementation === 'reported-error'), false)
  assert.equal(listed.implementations.some(row => row.implementation === 'local'), true)
})

test('discovery rows keep only references to nodes and implementations', async () => {
  const f = fixture()
  const service = f.provided.get('sessionGuild')
  service.registerImplementation({
    kind: 'chatty',
    label: 'chatty',
    listWorkspaces: async () => ({
      workspaces: [{
        id: 'w-chatty',
        title: 'Chatty',
        current: false,
        node: 'n',
        peerName: 'duplicated',
        ref: 'p/w-chatty',
        nodeName: 'duplicated node',
      }],
      nodes: [{
        id: 'n',
        name: 'Peer',
        url: 'http://peer.invalid',
        groups: ['g'],
        ok: false,
        workspaceCount: 3,
        error: 'duplicated status',
      }],
    }),
  })

  const listed = await f.tools.get('guild_list_workspaces').execute({}, f.exec())
  assert.deepEqual(
    listed.workspaces.find(row => row.implementation === 'chatty'),
    {
      id: 'w-chatty',
      title: 'Chatty',
      current: false,
      implementation: 'chatty',
      node: 'n',
    },
  )
  assert.deepEqual(
    listed.nodes.find(row => row.implementation === 'chatty'),
    {
      id: 'n',
      name: 'Peer',
      url: 'http://peer.invalid',
      groups: ['g'],
      implementation: 'chatty',
    },
  )
})

test('tool schemas expose one opaque file location and collect returns one nested report', () => {
  const f = fixture()
  const fileArrays = [
    f.tools.get('guild_publish_commission').output.schema.properties.commission.properties.files,
    f.tools.get('guild_append').output.schema.properties.commission.properties.files,
    f.tools.get('guild_collect').output.schema.properties.commission.properties.files,
    f.tools.get('guild_report').output.schema.properties.files,
    f.tools.get('guild_list_commissions').output.schema.properties.commissions.items.properties.files,
    f.tools.get('guild_resume').output.schema.properties.resumed.items.properties.commission.properties.files,
    f.tools.get('guild_collect').output.schema.properties.report.properties.files,
  ]
  for (const files of fileArrays) {
    const ref = files.items
    assert.deepEqual(ref.required, ['name', 'location'])
    const location = ref.properties.location
    assert.deepEqual(location.required, ['protocol'])
    assert.equal(location.properties.extra.type, undefined)
    assert.equal(location.properties.extra.properties, undefined)
    assert.equal(location.properties.extra.required, undefined)
    assert.equal(location.properties.extra.additionalProperties, undefined)
  }

  const collect = f.tools.get('guild_collect')
  assert.deepEqual(collect.parameters.required, ['commissionId'])
  const schema = collect.output.schema
  assert.equal(schema.properties.commissions, undefined)
  assert.equal(schema.properties.summary, undefined)
  assert.equal(schema.properties.artifacts, undefined)
  assert.equal(schema.properties.files, undefined)
  assert.equal(schema.properties.outcome, undefined)
  assert.deepEqual(schema.properties.report.required, ['commissionId', 'round', 'outcome'])
  assert.ok(schema.properties.report.properties.summary)
  assert.ok(schema.properties.report.properties.artifacts)
  assert.ok(schema.properties.report.properties.files)

  const publishSchema = f.tools.get('guild_publish_commission').output.schema
  const appendSchema = f.tools.get('guild_append').output.schema
  const listSchema = f.tools.get('guild_list_commissions').output.schema
  const resumeSchema = f.tools.get('guild_resume').output.schema
  assert.deepEqual(Object.keys(publishSchema.properties).sort(), ['commission'])
  assert.deepEqual(publishSchema.required, ['commission'])
  assert.deepEqual(Object.keys(appendSchema.properties).sort(), ['commission', 'delivered'])
  assert.deepEqual(appendSchema.required.sort(), ['commission', 'delivered'])
  assert.deepEqual(Object.keys(schema.properties).sort(), ['commission', 'report'])
  assert.deepEqual(schema.required, ['commission'])
  assert.deepEqual(Object.keys(listSchema.properties).sort(), ['commissions'])
  assert.deepEqual(listSchema.required, ['commissions'])
  assert.deepEqual(listSchema.properties.commissions.items, publishSchema.properties.commission)
  assert.deepEqual(Object.keys(resumeSchema.properties).sort(), ['resumed'])
  assert.deepEqual(resumeSchema.properties.resumed.items.required, ['commission', 'restored', 'delivered'])
})
