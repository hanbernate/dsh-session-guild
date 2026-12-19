/**
 * Local/runtime hardening:
 * - `guild_report` rejects an unknown `outcome` instead of silently treating it
 *   as `completed` (entry tool and local implementation);
 * - a user-killed report job keeps its commission `cancelled` across a cold
 *   cache rebuild instead of reviving it as `in_progress`;
 * - dead `receiver.maxConcurrent` config is gone and `receiver.maxBlobBytesTotal`
 *   is normalized with its default/custom value;
 * - local commission ids carry 64 random bits and retry on a cache collision.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply } from '../index.js'
import { cache as cacheModule } from '../lib/runtime/cache.js'
import { config as runtimeConfig } from '../lib/runtime/config.js'
import { publish as localPublish } from '../lib/local/tools/publish.js'
import { report as localReport } from '../lib/local/tools/report.js'

const PRESET_SPECS = {
  'read-only': { sandbox: 'read-only', approval: 'ask' },
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
}

const COMMISSION_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u

function makeSession(id, cwd, derived = []) {
  return {
    id,
    header: { cwd },
    preset: undefined,
    events: [],
    deriveMessages: () => derived,
    append(type, data) {
      this.events.push({ type, data, seq: this.events.length })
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

function fixture({ derived = [], jobs = undefined, config = {} } = {}) {
  const client = makeSession('S1', '/ws/a', derived)
  const agent = makeSession('S2', '/ws/b')
  const sessions = new Map([['S1', client], ['S2', agent]])
  const prompts = []
  const cleanups = []
  const archived = []
  const jobsService = jobs === undefined ? makeJobs() : jobs

  const controller = {
    async create() {
      return { sessionId: 'S2' }
    },
    async prompt(request) {
      prompts.push(request)
      return { accepted: true }
    },
    async state() {
      return { running: false, active: true }
    },
  }

  const services = {
    workspaceRegistry: {
      list: () => [
        { id: 'w-a', title: 'alpha', path: '/ws/a' },
        { id: 'w-b', title: 'beta', path: '/ws/b' },
      ],
      get archivedSessionIds() {
        return archived
      },
      archiveSession(id) {
        if (!archived.includes(id)) archived.push(id)
      },
      unarchiveSession(id) {
        const index = archived.indexOf(id)
        if (index >= 0) archived.splice(index, 1)
      },
    },
    sessionController: controller,
    sessions: { get: id => sessions.get(id) },
    agents: { get: id => (id === 'S1' ? { id, session: client } : undefined) },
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
    cleanups,
    ...(jobsService === null ? {} : { jobs: jobsService }),
  }
  const built = makeCtx(services)
  apply(built.ctx, config)
  const clientExec = () => ({ agent: { id: 'S1', session: client }, signal: new AbortController().signal, callId: 'call-1', rootCallId: 'call-1' })
  const agentExec = () => ({ agent: { id: 'S2', session: agent }, signal: new AbortController().signal, callId: 'call-2' })
  return { ...built, services, client, agent, prompts, archived, clientExec, agentExec }
}

function commissionBlock(fields = {}) {
  return {
    role: 'tool',
    toolCallId: 'publish-1',
    content: [{
      type: 'text',
      text: JSON.stringify({
        kind: 'guild.commission',
        commissionId: 'q-cold',
        clientSessionId: 'S1',
        commissionSessionId: 'S2',
        workspace: 'beta',
        workspacePath: '/ws/b',
        sandboxPermission: 'read-only',
        implementation: 'local',
        delivery: 'job',
        jobId: 'guild-commission-old',
        round: 1,
        ...fields,
      }),
    }],
  }
}

function reportBlock(fields = {}) {
  return {
    role: 'tool',
    toolCallId: 'report-1',
    content: [{
      type: 'text',
      text: JSON.stringify({
        kind: 'guild.report',
        commissionId: 'q-cold',
        round: 1,
        outcome: 'completed',
        summary: '完成了',
        ...fields,
      }),
    }],
  }
}

const publishArgs = { workspace: 'beta', commission: '修一下' }

test('guild_report rejects an unknown outcome without touching commission or job state', async () => {
  const f = fixture()
  const published = await f.tools.get('guild_publish_commission').execute(publishArgs, f.clientExec())
  const jobId = published.commission.jobId
  const promptsBefore = f.prompts.length

  for (const outcome of ['Declined', 'decline', 'cancelled', null, 0]) {
    await assert.rejects(
      () => f.tools.get('guild_report').execute({ summary: '不应生效', outcome }, f.agentExec()),
      /outcome/,
      `outcome ${String(outcome)} must be rejected`,
    )
    assert.equal(f.prompts.length, promptsBefore, 'a rejected outcome delivers nothing')
    assert.equal(f.services.jobs.get(jobId).status, 'running', 'the report job stays unsettled')
    const collected = await f.tools.get('guild_collect').execute(
      { commissionId: published.commission.commissionId },
      f.clientExec(),
    )
    assert.equal(collected.commission.status, 'in_progress')
    assert.equal(collected.report, undefined)
  }

  const reported = await f.tools.get('guild_report').execute(
    { summary: '改好了', outcome: 'completed' },
    f.agentExec(),
  )
  assert.equal(reported.outcome, 'completed')
  assert.equal(reported.settled, true)
  const collected = await f.tools.get('guild_collect').execute(
    { commissionId: published.commission.commissionId },
    f.clientExec(),
  )
  assert.equal(collected.commission.status, 'completed')
  assert.equal(collected.report.summary, '改好了')
})

test('guild_report accepts the lower-case declined outcome', async () => {
  const f = fixture()
  const published = await f.tools.get('guild_publish_commission').execute(publishArgs, f.clientExec())
  const reported = await f.tools.get('guild_report').execute(
    { summary: '本机没有所需环境', outcome: 'declined' },
    f.agentExec(),
  )
  assert.equal(reported.outcome, 'declined')
  assert.equal(reported.settled, true)
  assert.equal((await f.services.jobs.settled(published.commission.jobId)).status, 'failed')
  const collected = await f.tools.get('guild_collect').execute(
    { commissionId: published.commission.commissionId },
    f.clientExec(),
  )
  assert.equal(collected.commission.status, 'declined')
})

test('the local report implementation also refuses an unknown outcome before leasing', async () => {
  let touched = false
  const cache = {
    get() {
      touched = true
      return undefined
    },
    patch() {
      touched = true
    },
  }
  await assert.rejects(
    () => localReport.reportLocalCommission({
      runtime: { cache, settings: { receiver: {} } },
      record: { id: 'q-1', round: 1, status: 'in_progress', clientSessionId: 'S1' },
      args: { summary: 'x', outcome: 'Declined' },
      exec: { agent: { session: { id: 'S2' } } },
    }),
    /outcome/,
  )
  assert.equal(touched, false, 'invalid outcome is rejected before any cache read or lease')
})

test('a killed report job rebuilds as cancelled and refuses resume/append', async () => {
  const derived = [commissionBlock({ commissionId: 'q-killed', jobId: 'job-killed' })]
  const jobs = {
    start() {
      throw new Error('not used')
    },
    get(id) {
      if (id === 'job-killed') return { id, status: 'killed' }
      if (id === 'job-cancelled') return { id, status: 'cancelled' }
      return undefined
    },
  }
  const f = fixture({ derived, jobs })

  const listed = await f.tools.get('guild_list_commissions').execute({}, f.clientExec())
  assert.equal(listed.commissions.length, 1)
  assert.equal(listed.commissions[0].commissionId, 'q-killed')
  assert.equal(listed.commissions[0].status, 'cancelled', 'the killed job maps the rebuilt record back to cancelled')

  await assert.rejects(
    () => f.tools.get('guild_append').execute(
      { commissionId: 'q-killed', message: '继续' },
      f.clientExec(),
    ),
    error => /cancelled/.test(error.message) && /发布新的委托/.test(error.message),
  )
  const resumed = await f.tools.get('guild_resume').execute({}, f.clientExec())
  assert.deepEqual(resumed.resumed, [], 'a cancelled commission is not implicitly resumed')
  const explicit = await f.tools.get('guild_resume').execute({ commissionIds: ['q-killed'] }, f.clientExec())
  assert.deepEqual(explicit.resumed, [], 'naming a cancelled commission does not resume it either')
  assert.equal(f.prompts.length, 0, 'neither append nor resume delivered a wake message')
})

test('cancelled recovery works for the agent rebuild and for the cancelled terminal status', async () => {
  const cache = cacheModule.createCommissionCache()
  cache.attachJobs({
    get(id) {
      if (id === 'job-killed') return { status: 'killed' }
      if (id === 'job-cancelled') return { status: 'cancelled' }
      if (id === 'job-running') return { status: 'running' }
      return undefined
    },
  })
  await cache.ensureAgent({
    id: 'S2',
    inheritedEventCount: 0,
    deriveMessages: () => [{
      role: 'user',
      content: commissionBlock({ commissionId: 'q-agent', jobId: 'job-cancelled' }).content,
    }],
  })
  assert.equal(cache.byAgent('S2').status, 'cancelled')

  const clientCache = cacheModule.createCommissionCache()
  clientCache.attachJobs({
    get(id) {
      if (id === 'job-killed') return { status: 'killed' }
      if (id === 'job-cancelled') return { status: 'cancelled' }
      if (id === 'job-running') return { status: 'running' }
      return undefined
    },
  })
  await clientCache.ensureClient({
    id: 'S1',
    inheritedEventCount: 0,
    deriveMessages: () => [
      commissionBlock({ commissionId: 'q-isolated', jobId: 'job-cancelled' }),
      commissionBlock({ commissionId: 'q-running', jobId: 'job-running' }),
      commissionBlock({ commissionId: 'q-done', jobId: 'job-killed' }),
      reportBlock({ commissionId: 'q-done', summary: '已交付' }),
    ],
  })
  assert.equal(clientCache.get('q-isolated').status, 'cancelled')
  assert.equal(clientCache.get('q-running').status, 'in_progress', 'a live job keeps the round open')
  assert.equal(clientCache.get('q-done').status, 'completed', 'a reported round is not downgraded by a killed job')

  // Re-folding the agent's delivered commission block after the client rebuild
  // must not reset the cancelled record back to in_progress.
  await clientCache.ensureAgent({
    id: 'S2',
    inheritedEventCount: 0,
    deriveMessages: () => [{
      role: 'user',
      content: commissionBlock({ commissionId: 'q-isolated', jobId: 'job-killed' }).content,
    }],
  })
  assert.equal(clientCache.get('q-isolated').status, 'cancelled')
  assert.equal(clientCache.byAgent('S2').status, 'cancelled')
})

test('without a jobs service (or without jobs terminal status) a rebuild stays in_progress', async () => {
  const cache = cacheModule.createCommissionCache()
  await cache.ensureClient({
    id: 'S1',
    inheritedEventCount: 0,
    deriveMessages: () => [commissionBlock({ commissionId: 'q-no-jobs', jobId: 'job-killed' })],
  })
  assert.equal(cache.get('q-no-jobs').status, 'in_progress')

  const missingJob = cacheModule.createCommissionCache()
  missingJob.attachJobs({ get: () => undefined })
  await missingJob.ensureClient({
    id: 'S1',
    inheritedEventCount: 0,
    deriveMessages: () => [commissionBlock({ commissionId: 'q-lost-job', jobId: 'job-gone' })],
  })
  assert.equal(missingJob.get('q-lost-job').status, 'in_progress')
})

test('a reopened prompt round does not inherit the previous round job id on rebuild', async () => {
  const cache = cacheModule.createCommissionCache()
  let lookedUp
  cache.attachJobs({
    get(id) {
      lookedUp = id
      return { status: 'killed' }
    },
  })
  await cache.ensureClient({
    id: 'S1',
    inheritedEventCount: 0,
    deriveMessages: () => [
      commissionBlock({ commissionId: 'q-rounds', jobId: 'job-round1' }),
      reportBlock({ commissionId: 'q-rounds', summary: '第一轮' }),
      commissionBlock({
        commissionId: 'q-rounds',
        round: 2,
        delivery: 'prompt',
        jobId: undefined,
        toolCallId: 'append-1',
      }),
    ],
  })
  const record = cache.get('q-rounds')
  assert.equal(record.round, 2)
  assert.equal(record.status, 'in_progress')
  assert.equal(record.jobId, undefined, 'round 2 was prompt-delivered, so round 1 job id is cleared')
  assert.equal(lookedUp, undefined, 'no stale job status is consulted for the new round')
})

test('receiver.maxConcurrent is gone and maxBlobBytesTotal defaults and validates', () => {
  const defaults = runtimeConfig.normalizeConfig({})
  assert.equal(defaults.receiver.maxBlobBytesTotal, 8 * 1024 * 1024 * 1024)
  assert.equal('maxConcurrent' in defaults.receiver, false)

  const custom = runtimeConfig.normalizeConfig({
    receiver: { maxBlobBytesTotal: 4096, maxConcurrent: 7 },
  })
  assert.equal(custom.receiver.maxBlobBytesTotal, 4096)
  assert.equal('maxConcurrent' in custom.receiver, false)
  assert.equal(custom.receiverErrors.length, 0, 'the removed legacy key is ignored without an error')
  assert.equal(JSON.stringify(custom.receiver).includes('maxConcurrent'), false)

  for (const invalid of [0, -1, 'lots', 1.5]) {
    const settings = runtimeConfig.normalizeConfig({ receiver: { maxBlobBytesTotal: invalid } })
    assert.equal(settings.receiver.maxBlobBytesTotal, 8 * 1024 * 1024 * 1024)
  }
})

test('local commission ids carry 64 random bits, stay unique and retry on collision', async () => {
  const f = fixture()
  const published = await f.tools.get('guild_publish_commission').execute(publishArgs, f.clientExec())
  const id = published.commission.commissionId
  assert.match(id, /^q-[0-9a-f]{16}$/u)
  assert.equal(id.length, 18)
  assert.match(id, COMMISSION_ID_SHAPE)

  const seen = new Set()
  const emptyCache = { get: () => undefined }
  for (let index = 0; index < 500; index += 1) {
    const candidate = localPublish.newCommissionId(emptyCache)
    assert.match(candidate, /^q-[0-9a-f]{16}$/u)
    assert.match(candidate, COMMISSION_ID_SHAPE)
    assert.equal(seen.has(candidate), false, 'generated ids do not repeat')
    seen.add(candidate)
  }

  let lookups = 0
  const collidingCache = {
    get() {
      lookups += 1
      return lookups <= 2 ? { id: 'taken' } : undefined
    },
  }
  const retried = localPublish.newCommissionId(collidingCache)
  assert.equal(lookups, 3, 'two collisions retry until a free id is generated')
  assert.match(retried, /^q-[0-9a-f]{16}$/u)
})
