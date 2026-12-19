/**
 * Publishing a commission with an explicit model.
 *
 * G1: the agent runs the model named on the publish, from its first model
 * step, and the deployment default model is untouched.
 * G2: a route that is invalid or unavailable fails **before** the requirement
 * is delivered, so no commission ever runs on the wrong model.
 *
 * The contracts pinned here:
 * - `provider` + `model` (and optional `reasoningEffort`) are applied with
 *   `agents.get(sessionId).model.select`, i.e. to that Session only;
 * - `sessionController.selectModel` is only the degraded path, and its
 *   deployment-default side effect is stated in the notes;
 * - neither argument keeps today's behaviour (deployment default, no note);
 * - a host with no way to select a model refuses an explicit selection.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply } from '../index.js'

const PRESET_SPECS = {
  'read-only': { sandbox: 'read-only', approval: 'ask' },
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
}

/** The deployment default is a value the plugin must never rewrite by hand. */
const DEPLOYMENT_DEFAULT = { provider: 'deploy', model: 'default-model' }

const CATALOG = {
  default: DEPLOYMENT_DEFAULT,
  routableProviders: ['opencode-go'],
  groups: [{
    id: 'opencode-go',
    name: 'OpenCode Go',
    models: [
      {
        id: 'deepseek-v4.1-flash',
        name: 'Flash',
        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
      },
      { id: 'mimo-v2.6-flash', name: 'MiMo' },
    ],
  }],
  failures: [],
}

function makeSession(id, cwd) {
  return {
    id,
    header: { cwd },
    preset: undefined,
    events: [],
    append(type, data) {
      this.events.push({ type, data, seq: this.events.length })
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

/** Parse every pure-JSON text block a tool result/prompt carries. */
function recordsOf(request) {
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

function fixture({ catalog = true, agentModel = true, selectModel = true, llm } = {}) {
  const client = makeSession('S1', '/ws/a')
  const agent = makeSession('S2', '/ws/b')
  const sessions = new Map([['S1', client], ['S2', agent]])
  const prompts = []
  const created = []
  const selectModelCalls = []
  const order = []
  const cleanups = []

  const controller = {
    async create() {
      created.push('S2')
      return { sessionId: 'S2' }
    },
    async prompt(request) {
      prompts.push(request)
      order.push('prompt')
      return { accepted: true }
    },
    async state() {
      return { running: false, active: true }
    },
  }
  if (catalog) controller.modelCatalog = async () => CATALOG
  if (selectModel) {
    controller.selectModel = async request => {
      selectModelCalls.push(request)
      order.push('selectModel')
      return { selected: request }
    }
  }

  const agentAgent = {
    id: 'S2',
    session: agent,
    model: {
      selected: undefined,
      select(value) {
        this.selected = value
        order.push('session-select')
      },
      current() {
        return this.selected
      },
    },
  }
  const services = {
    workspaceRegistry: {
      list: () => [
        { id: 'w-a', title: 'alpha', path: '/ws/a' },
        { id: 'w-b', title: 'beta', path: '/ws/b' },
      ],
      get archivedSessionIds() {
        return []
      },
      archiveSession() {},
    },
    sessionController: controller,
    sessions: { get: id => sessions.get(id) },
    agents: {
      get: id => {
        if (id === 'S1') return { id, session: client }
        if (id === 'S2' && agentModel) return agentAgent
        return undefined
      },
    },
    permissionPresets: {
      current: () => 'read-only',
      catalog: () => ({
        options: Object.keys(PRESET_SPECS).map(value => ({ value, name: value })),
        defaultOptions: Object.keys(PRESET_SPECS).map(value => ({ value, name: value })),
        defaultPreset: 'read-only',
      }),
      resolve: name => PRESET_SPECS[name],
      set: (session, name) => { session.preset = name },
    },
    sessionTitle: { get: () => ({ title: 'A' }), rename: () => ({ title: 'renamed' }) },
    approval: { overrideOf: () => undefined, request: async () => 'allowed-once' },
    workingDirectory: { get: session => session.header.cwd },
    sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) },
    ...(llm === undefined ? {} : { llm }),
    cleanups,
  }
  const built = makeCtx(services)
  apply(built.ctx, {})
  const clientExec = () => ({ agent: { id: 'S1', session: client }, signal: new AbortController().signal, callId: 'call-1', rootCallId: 'call-1' })
  return { ...built, services, client, agent, created, prompts, selectModelCalls, order, agentAgent, clientExec }
}

const base = { workspace: 'beta', commission: '只读评审一次 diff' }

test('G1: a publish selection applies to the agent session before its first model step', async () => {
  const f = fixture()
  const published = await f.tools.get('guild_publish_commission').execute({
    ...base,
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'high',
  }, f.clientExec())

  assert.deepEqual(published.commission.extra.selection, {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'high',
  })
  assert.deepEqual(f.agentAgent.model.selected, published.commission.extra.selection)
  assert.equal(f.selectModelCalls.length, 0, 'the deployment-default path must not run when Agent-level selection exists')
  assert.deepEqual(f.order, ['session-select', 'prompt'], 'the selection lands before the requirement that starts the first model step')

  // The deployment default is a catalog value this plugin never writes.
  assert.deepEqual(DEPLOYMENT_DEFAULT, { provider: 'deploy', model: 'default-model' })

  // The delivered commission block carries the selection and round 1.
  const block = recordsOf(f.prompts[0]).find(record => record.kind === 'guild.commission')
  assert.deepEqual(block.extra.selection, published.commission.extra.selection)
  assert.equal(block.round, 1)

  // The client can see the model through the commission list.
  const listed = await f.tools.get('guild_list_commissions').execute({}, f.clientExec())
  assert.deepEqual(listed.commissions[0].extra.selection, {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'high',
  })
  assert.equal(listed.commissions[0].round, 1)
})

test('G2: an unknown provider fails before delivery and names the session', async () => {
  const f = fixture()
  await assert.rejects(
    () => f.tools.get('guild_publish_commission').execute({ ...base, provider: 'nope', model: 'x' }, f.clientExec()),
    error => /会话 S2/.test(error.message) && /不在宿主模型目录中/.test(error.message),
  )
  assert.equal(f.prompts.length, 0, 'no requirement reached the agent')
  assert.equal(f.agentAgent.model.selected, undefined)
  assert.equal(f.selectModelCalls.length, 0)
  const listed = await f.tools.get('guild_list_commissions').execute({}, f.clientExec())
  assert.deepEqual(listed.commissions, [])
})

test('G2: an unknown model and an unsupported effort fail before delivery', async () => {
  const unknownModel = fixture()
  await assert.rejects(
    () => unknownModel.tools.get('guild_publish_commission').execute(
      { ...base, provider: 'opencode-go', model: 'gpt-9' },
      unknownModel.clientExec(),
    ),
    error => /会话 S2/.test(error.message) && /provider "opencode-go" 下没有模型 "gpt-9"/.test(error.message),
  )
  assert.equal(unknownModel.prompts.length, 0)

  const unknownEffort = fixture()
  await assert.rejects(
    () => unknownEffort.tools.get('guild_publish_commission').execute(
      { ...base, provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'ultra' },
      unknownEffort.clientExec(),
    ),
    error => /会话 S2/.test(error.message) && /不支持 reasoning effort "ultra"/.test(error.message),
  )
  assert.equal(unknownEffort.prompts.length, 0)

  // A model that advertises no reasoning at all cannot honour an effort.
  const noReasoning = fixture()
  await assert.rejects(
    () => noReasoning.tools.get('guild_publish_commission').execute(
      { ...base, provider: 'opencode-go', model: 'mimo-v2.6-flash', reasoningEffort: 'high' },
      noReasoning.clientExec(),
    ),
    /未声明任何 reasoning effort/,
  )
  assert.equal(noReasoning.prompts.length, 0)
})

test('provider and model must be given together, before anything is created', async () => {
  const f = fixture()
  await assert.rejects(
    () => f.tools.get('guild_publish_commission').execute({ ...base, provider: 'opencode-go' }, f.clientExec()),
    /provider 和 model 必须同时提供/,
  )
  await assert.rejects(
    () => f.tools.get('guild_publish_commission').execute({ ...base, model: 'deepseek-v4.1-flash' }, f.clientExec()),
    /provider 和 model 必须同时提供/,
  )
  await assert.rejects(
    () => f.tools.get('guild_publish_commission').execute({ ...base, reasoningEffort: 'high' }, f.clientExec()),
    /reasoningEffort 需要同时提供 provider 和 model/,
  )
  assert.equal(f.created.length, 0, 'a precondition failure creates no Session')
  assert.equal(f.prompts.length, 0)
})

test('a host without Agent-level selection falls back to selectModel and says the default changed', async () => {
  const f = fixture({ agentModel: false })
  const published = await f.tools.get('guild_publish_commission').execute({
    ...base,
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'low',
  }, f.clientExec())

  assert.deepEqual(f.selectModelCalls, [{
    sessionId: 'S2',
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'low',
  }])
  assert.deepEqual(published.commission.extra.selection, {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'low',
  })
  assert.ok(
    published.commission.notes.some(note => note.includes('部署默认模型')),
    `the default-rewrite side effect must be stated: ${published.commission.notes.join(' | ')}`,
  )
})

test('a host with no selection capability refuses instead of running the default', async () => {
  const f = fixture({ catalog: false, agentModel: false, selectModel: false })
  await assert.rejects(
    () => f.tools.get('guild_publish_commission').execute(
      { ...base, provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
      f.clientExec(),
    ),
    error => /会话 S2/.test(error.message) && /既未提供 agent\.model\.select，也未提供 sessionController\.selectModel/.test(error.message),
  )
  assert.equal(f.prompts.length, 0, 'nothing was delivered, so no wrong model ran')
})

test('without a catalog the llm registry validates the route', async () => {
  const f = fixture({
    catalog: false,
    llm: { resolveCallConfig: async config => {
      if (config.model !== 'deepseek-v4.1-flash') throw new Error(`unknown model ${config.model}`)
      return config
    } },
  })
  const published = await f.tools.get('guild_publish_commission').execute(
    { ...base, provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
    f.clientExec(),
  )
  assert.equal(published.commission.extra.selection.model, 'deepseek-v4.1-flash')

  const rejected = fixture({
    catalog: false,
    llm: { resolveCallConfig: async () => { throw new Error('unknown route') } },
  })
  await assert.rejects(
    () => rejected.tools.get('guild_publish_commission').execute(
      { ...base, provider: 'opencode-go', model: 'gpt-9' },
      rejected.clientExec(),
    ),
    error => /会话 S2/.test(error.message) && /unknown route/.test(error.message),
  )
  assert.equal(rejected.prompts.length, 0)
})

test('without any directory the publish proceeds but records that availability was unverified', async () => {
  const f = fixture({ catalog: false })
  const published = await f.tools.get('guild_publish_commission').execute(
    { ...base, provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
    f.clientExec(),
  )
  assert.ok(published.commission.notes.some(note => note.includes('无法在投递前确认')))
  assert.equal(f.prompts.length, 1)
})

test('omitting the model keeps the previous behaviour exactly', async () => {
  const f = fixture()
  const published = await f.tools.get('guild_publish_commission').execute(base, f.clientExec())

  // Local publish stores a model selection under `commission.extra.selection`;
  // omitting the model must not create that object at all, not merely omit a
  // top-level field the schema never had.
  assert.equal(published.commission.extra, undefined, 'no selection means no extra payload')
  assert.equal('extra' in published.commission, false)
  assert.equal('selection' in published.commission, false)
  assert.equal(f.agentAgent.model.selected, undefined)
  assert.equal(f.selectModelCalls.length, 0)
  assert.equal(f.prompts.length, 1)
  const block = recordsOf(f.prompts[0]).find(record => record.kind === 'guild.commission')
  assert.equal(block.extra, undefined, 'an unselected commission block never gains a selection payload')
  assert.equal('selection' in block, false, 'an unselected commission never gains a selection field')
  assert.equal(block.round, 1)
  assert.equal(published.commission.notes.some(note => note.includes('模型')), false)
  const listed = await f.tools.get('guild_list_commissions').execute({}, f.clientExec())
  assert.equal(listed.commissions[0].extra, undefined, 'an unselected listed commission has no selection payload')
  assert.equal('selection' in listed.commissions[0], false)
  assert.equal('model' in listed.commissions[0], false)
})
