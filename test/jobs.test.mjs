/**
 * Job-carried report delivery.
 *
 * A commission's report is a background job owned by the client session: publishing
 * registers it and returns immediately, `guild_report` settles it with the
 * summary as `JobOutcome.result`, and the client reads that result with
 * `job_output`. Nothing is admitted as a `user/message` through
 * `sessionController.prompt` — the client must not open a turn just because it
 * waits for a agent.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply } from '../index.js'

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
    events: [],
    append(type, data) {
      this.events.push({ type, data, seq: this.events.length, time: Date.now() })
    },
  }
}

/** A fake jobs service: `start` stores the producer's hooks and keeps `done`. */
function makeJobs() {
  const records = new Map()
  let seq = 0
  return {
    start(spec) {
      const id = `guild-commission-${++seq}`
      const hooks = spec.run({ id, append() {}, updateProgress() {} })
      const record = { id, spec, hooks, status: 'running' }
      // Mirror the registry's terminal projection: the view's status flips
      // when the producer's done promise settles.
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
  const cleanups = []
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
      if (typeof cleanup === 'function') cleanups.push(cleanup)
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

function fixture({ jobs = true, cold = false, config = {} } = {}) {
  const client = makeSession('S1', '/ws/a')
  const agent = makeSession('S2', '/ws/b')
  const sessions = new Map([['S1', client], ['S2', agent]])
  const prompts = []
  const cancels = []
  const cleanups = []
  let coldPage = { records: [], hasMore: false }

  const controller = {
    async create() {
      return { sessionId: 'S2' }
    },
    async prompt(request) {
      prompts.push(request)
      return { accepted: true }
    },
    cancel(request) {
      cancels.push(request)
      return { accepted: true }
    },
    async state() {
      return { running: false, active: true }
    },
    async events() {
      return coldPage
    },
  }

  const presets = {
    current: () => 'read-only',
    catalog: () => ({
      options: Object.keys(PRESET_SPECS).map(value => ({ value, name: value })),
      defaultOptions: Object.keys(PRESET_SPECS).map(value => ({ value, name: value })),
      defaultPreset: 'read-only',
    }),
    resolve: name => PRESET_SPECS[name],
    set: (session, name) => { session.preset = name },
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
    agents: { get: id => (id === 'S1' ? { id, session: client } : undefined) },
    permissionPresets: presets,
    sessionTitle: { get: () => ({ title: 'A' }), rename: () => ({ title: 'renamed' }) },
    approval: { overrideOf: () => undefined, request: async () => 'allowed-once' },
    workingDirectory: { get: session => session.header.cwd },
    sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) },
    cleanups,
    ...(jobs ? { jobs: makeJobs() } : {}),
  }
  const built = makeCtx(services)
  apply(built.ctx, config)

  const clientExec = () => ({ agent: { id: 'S1', session: client }, signal: new AbortController().signal, callId: 'call-1', rootCallId: 'call-1' })
  const agentExec = () => ({ agent: { id: 'S2', session: agent }, signal: new AbortController().signal, callId: 'call-2' })

  return {
    ...built,
    services,
    client,
    agent,
    prompts,
    cancels,
    clientExec,
    agentExec,
    setColdPage(page) { coldPage = page },
    goCold() {
      sessions.delete('S2')
    },
  }
}

const publishArgs = { workspace: 'beta', commission: '修一下' }

test('publishing registers an owner-fenced job and never waits for it', async () => {
  const f = fixture()
  const published = await f.tools.get('guild_publish_commission').execute(publishArgs, f.clientExec())

  assert.match(published.commission.jobId, /^guild-commission-/)
  assert.equal(published.commission.status, 'in_progress')
  assert.equal(published.commission.round, 1)
  assert.equal(published.commission.delivery, 'job')
  assert.equal('commissionSessionId' in published.commission, false)
  const job = f.services.jobs.get(published.commission.jobId)
  assert.equal(job.spec.kind, 'guild-commission')
  assert.equal(job.spec.owner, 'S1', 'the job belongs to the client session, so its disposal cancels it')
  assert.equal(job.spec.label, `${published.commission.commissionId} → beta`)
  assert.equal(f.prompts.length, 1, 'only the agent receives a prompt')
  assert.equal(f.prompts[0].sessionId, 'S2')

  const listed = await f.tools.get('guild_collect').execute({ commissionId: published.commission.commissionId }, f.clientExec())
  assert.equal(listed.commission.jobId, published.commission.jobId)
  assert.equal(listed.commission.status, 'in_progress')
})

test('guild_report settles the job result instead of prompting the client', async () => {
  const f = fixture()
  const published = await f.tools.get('guild_publish_commission').execute(publishArgs, f.clientExec())
  const reported = await f.tools.get('guild_report').execute({ summary: '改好了' }, f.agentExec())

  assert.equal(reported.settled, true)
  assert.equal(reported.delivered, true)
  assert.equal(reported.jobId, published.commission.jobId)
  assert.equal(f.prompts.length, 1, 'the report did not admit a user message')
  assert.deepEqual(await f.services.jobs.settled(published.commission.jobId), {
    status: 'completed',
    result: '改好了',
    detail: '由 S2 回报',
  })

  const collected = await f.tools.get('guild_collect').execute({ commissionId: published.commission.commissionId }, f.clientExec())
  assert.equal(collected.commission.status, 'completed')
  assert.equal(collected.report.summary, '改好了')

  await assert.rejects(
    () => f.tools.get('guild_report').execute({ summary: 'again' }, f.agentExec()),
    /已经回报过/,
  )
})

test('commission and report lengths are model-decided: no plugin-side caps', async () => {
  // Stale config keys from older profiles must no longer bound either side.
  const f = fixture({ config: { maxCommissionChars: 1, summaryChars: 1 } })
  const longCommission = `修一下${'细'.repeat(25000)}`
  const longSummary = `改好了${'报'.repeat(15000)}`

  const published = await f.tools.get('guild_publish_commission').execute(
    { ...publishArgs, commission: longCommission }, f.clientExec(),
  )
  assert.ok(published.commission.jobId)
  // The commission text is delivered whole; the plugin appends its reporting rule
  // after it, so the requirement is no longer the tail of the message.
  assert.equal(f.prompts[0].content[0].text.includes(longCommission), true, 'the full commission is delivered')
  assert.equal(
    f.services.jobs.get(published.commission.jobId).spec.outputLimitBytes, undefined,
    'the job keeps unbounded output; the host bounds what reaches the model',
  )

  const reported = await f.tools.get('guild_report').execute({ summary: longSummary }, f.agentExec())
  assert.equal(reported.settled, true)
  assert.deepEqual(await f.services.jobs.settled(published.commission.jobId), {
    status: 'completed',
    result: longSummary,
    detail: '由 S2 回报',
  })
  const collected = await f.tools.get('guild_collect').execute({ commissionId: published.commission.commissionId }, f.clientExec())
  assert.equal(collected.report.summary, longSummary, 'the whole summary survives into the commission record')
})

test('a killed job stops the agent and marks the commission cancelled', async () => {
  const f = fixture()
  const published = await f.tools.get('guild_publish_commission').execute(publishArgs, f.clientExec())
  f.services.jobs.kill(published.commission.jobId, 'cancelled by the user')

  assert.deepEqual(await f.services.jobs.settled(published.commission.jobId), { status: 'killed', detail: 'cancelled by the user' })
  assert.deepEqual(f.cancels.at(-1), { sessionId: 'S2' })
  const collected = await f.tools.get('guild_collect').execute({ commissionId: published.commission.commissionId }, f.clientExec())
  assert.equal(collected.commission.status, 'cancelled')
})

test('a report that arrives after the job is gone is recorded, not delivered as a message', async () => {
  const f = fixture()
  const published = await f.tools.get('guild_publish_commission').execute(publishArgs, f.clientExec())
  // Owner disposal (or a restart) settles the job before the agent reports.
  f.services.jobs.kill(published.commission.jobId, 'owner disposed')

  const reported = await f.tools.get('guild_report').execute({ summary: '晚到的结果' }, f.agentExec())
  assert.equal(reported.delivery, 'job')
  assert.equal(reported.settled, false)
  assert.equal(reported.delivered, false)
  assert.equal(reported.jobId, undefined)
  assert.equal(f.prompts.length, 1, 'a late report never falls back to a client prompt')

  const collected = await f.tools.get('guild_collect').execute({ commissionId: published.commission.commissionId }, f.clientExec())
  assert.equal(collected.commission.status, 'completed')
  assert.equal(collected.report.summary, '晚到的结果')
})

test('a cold agent report is recovered from its message-aligned history', async () => {
  const f = fixture()
  const published = await f.tools.get('guild_publish_commission').execute(publishArgs, f.clientExec())
  f.goCold()
  f.setColdPage({
    records: [{
      type: 'event',
      event: {
        type: 'tool/result',
        seq: 7,
        time: 1,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'tool',
            content: [{
              type: 'text',
              text: JSON.stringify({
                kind: 'guild.report',
                commissionId: published.commission.commissionId,
                round: 1,
                outcome: 'completed',
                summary: '冷读到的结果',
                artifacts: [{ path: '/tmp/cold-out.txt', exists: true, bytes: 3 }],
                files: [{
                  name: 'cold.txt',
                  bytes: 3,
                  sha256: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                  location: { protocol: 'local', extra: { path: '/tmp/cold.txt' } },
                }],
              }),
            }],
          },
        },
      },
    }],
    hasMore: false,
  })

  const collected = await f.tools.get('guild_collect').execute({ commissionId: published.commission.commissionId }, f.clientExec())
  assert.equal(collected.commission.status, 'completed')
  assert.equal(collected.report.summary, '冷读到的结果')
  assert.equal(collected.report.artifacts[0].path, '/tmp/cold-out.txt')
  assert.equal(collected.report.files[0].location.extra.path, '/tmp/cold.txt')
})

test('reportDelivery: prompt keeps the legacy user-message delivery', async () => {
  const f = fixture({ config: { reportDelivery: 'prompt' } })
  const published = await f.tools.get('guild_publish_commission').execute(publishArgs, f.clientExec())
  assert.equal(published.commission.jobId, undefined)
  assert.equal(published.commission.delivery, 'prompt')

  const reported = await f.tools.get('guild_report').execute({ summary: '改好了' }, f.agentExec())
  assert.equal(reported.delivery, 'prompt')
  assert.equal(reported.delivered, true)
  assert.equal(f.prompts.length, 2)
  assert.equal(f.prompts[1].sessionId, 'S1')
  assert.equal(f.prompts[1].requestId, `report:${published.commission.commissionId}`)
})

test('prompt delivery also carries the full, untruncated summary', async () => {
  const f = fixture({ config: { reportDelivery: 'prompt' } })
  const published = await f.tools.get('guild_publish_commission').execute(publishArgs, f.clientExec())
  const longSummary = `改好了${'报'.repeat(15000)}`
  const reported = await f.tools.get('guild_report').execute({ summary: longSummary }, f.agentExec())

  assert.equal(reported.delivery, 'prompt')
  assert.equal(f.prompts[1].content[0].text.endsWith(longSummary), true)
  const collected = await f.tools.get('guild_collect').execute({ commissionId: published.commission.commissionId }, f.clientExec())
  assert.equal(collected.report.summary, longSummary)
})

test('auto falls back to prompt delivery when the host has no jobs service', async () => {
  const f = fixture({ jobs: false })
  const published = await f.tools.get('guild_publish_commission').execute(publishArgs, f.clientExec())
  assert.equal(published.commission.jobId, undefined)
  assert.equal(published.commission.delivery, 'prompt')
  assert.match(published.commission.notes.join('\n'), /没有后台任务服务|后台任务不可用/)

  const reported = await f.tools.get('guild_report').execute({ summary: '改好了' }, f.agentExec())
  assert.equal(reported.delivery, 'prompt')
  assert.equal(f.prompts.length, 2)
})

test('reportDelivery: job refuses to publish without a jobs service', async () => {
  const f = fixture({ jobs: false, config: { reportDelivery: 'job' } })
  await assert.rejects(
    () => f.tools.get('guild_publish_commission').execute(publishArgs, f.clientExec()),
    /没有后台任务可以承载其回报/,
  )
  assert.equal(f.prompts.length, 0)
})

/* ----------------------- instance reload (HMR) ----------------------- */

test('an HMR reload loses the settlement handle: the report is recorded and collect flags the zombie job', async () => {
  const f = fixture()
  const published = await f.tools.get('guild_publish_commission').execute(publishArgs, f.clientExec())
  const delivered = f.prompts.at(-1)

  // Both sides of the conversation are durable Session messages; a fresh
  // instance rebuilds its cache from exactly these, as after a real reload.
  f.agent.deriveMessages = () => [{ role: 'user', content: delivered.content }]
  f.client.deriveMessages = () => [{ role: 'tool', toolCallId: 'call-1', content: delivered.content }]

  // The reload: the Loader re-applies the entry over the same host services
  // (same job registry) but a fresh plugin instance. The receiver map is
  // instance-local, so the settlement handle for the predecessor's job is gone.
  const reloaded = makeCtx(f.services)
  apply(reloaded.ctx, {})

  const reported = await reloaded.tools.get('guild_report').execute({ summary: '热重载后的回报' }, f.agentExec())
  assert.equal(reported.settled, false, 'the new instance has no handle for the old job')
  assert.equal(reported.delivered, false, 'nothing reached the task the predecessor registered')
  assert.equal(reported.jobId, undefined, 'the result names only a job this instance settled')
  assert.match(reported.note, /仍在运行/)
  assert.match(reported.note, /job_kill/)
  assert.equal(f.prompts.length, 1, 'a lost handle never falls back to a client prompt')
  assert.equal(f.services.jobs.get(published.commission.jobId).status, 'running', 'the job keeps its slot')

  // The report is still recorded durably. The client's pull path carries the
  // signal the lost notice could not settle: completed record + still-running
  // job + the action that frees the slot without touching the record.
  const collected = await reloaded.tools.get('guild_collect').execute({ commissionId: published.commission.commissionId }, f.clientExec())
  assert.equal(collected.commission.status, 'completed')
  assert.equal(collected.report.summary, '热重载后的回报')
  const reloadNotes = collected.commission.notes.join('\n')
  assert.match(reloadNotes, new RegExp(published.commission.jobId))
  assert.match(reloadNotes, /job_kill/)
})

test('a report whose settlement handle was lost is flagged by guild_collect with the cleanup action', async () => {
  const f = fixture()
  const published = await f.tools.get('guild_publish_commission').execute(publishArgs, f.clientExec())
  const delivered = f.prompts.at(-1)

  // The agent's Session log: the delivered commission block now, the
  // guild_report result once the report has executed (a cold rebuild reads
  // exactly these two).
  const log = [{ role: 'user', content: delivered.content }]
  f.agent.deriveMessages = () => [...log]

  // A fresh instance has its own empty receiver map: the report finds no
  // handle, the job keeps running, and no notice ever fires.
  const stray = makeCtx(f.services)
  apply(stray.ctx, {})
  const reported = await stray.tools.get('guild_report').execute({ summary: '句柄丢失的回报' }, f.agentExec())
  assert.equal(reported.settled, false)
  assert.equal(reported.delivered, false)
  assert.match(reported.note, /仍在运行/)
  assert.match(reported.note, /job_kill/)
  assert.equal(f.services.jobs.get(published.commission.jobId).status, 'running', 'the job keeps its slot')

  log.push({
    role: 'tool',
    toolCallId: 'call-2',
    content: [{ type: 'text', text: JSON.stringify({ kind: 'guild.report', commissionId: published.commission.commissionId, round: 1, summary: '句柄丢失的回报' }) }],
  })

  // The client's pull path carries the signal the notice never delivered:
  // completed record + still-running job + the action that frees the slot
  // without touching the completed record.
  const collected = await f.tools.get('guild_collect').execute({ commissionId: published.commission.commissionId }, f.clientExec())
  assert.equal(collected.commission.status, 'completed')
  assert.equal(collected.report.summary, '句柄丢失的回报')
  const lostNotes = collected.commission.notes.join('\n')
  assert.match(lostNotes, new RegExp(published.commission.jobId))
  assert.match(lostNotes, /job_kill/)
})
