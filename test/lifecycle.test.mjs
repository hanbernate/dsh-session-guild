/**
 * Local archive cascade: one failing agent archive must not stop the rest, and
 * host read/rebuild failures on the event path must be logged, never left as
 * unhandled rejections.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lifecycle } from '../lib/local/lifecycle.js'

function makeRuntime({
  records = [],
  liveSession = async () => ({ id: 'S1' }),
  ensureClient = async () => {},
  archiveSession,
  archivedIds = [],
} = {}) {
  const warnings = []
  const archiveCalls = []
  const runtime = {
    sessions: { liveSession },
    cache: {
      ensureClient,
      byClient: () => records,
    },
    workspaces: { archivedIds: () => archivedIds },
    workspaceRegistry: archiveSession === undefined
      ? undefined
      : {
          async archiveSession(id, options) {
            archiveCalls.push([id, options])
            await archiveSession(id, options)
            if (!archivedIds.includes(id)) archivedIds.push(id)
          },
        },
    logger: { warn: message => warnings.push(message) },
  }
  return { runtime, warnings, archiveCalls, archivedIds }
}

async function settle() {
  await new Promise(resolve => setTimeout(resolve, 20))
}

test('cascadeArchive archives each local agent once and skips other implementations', async () => {
  const archivedIds = []
  const { runtime, archiveCalls } = makeRuntime({
    records: [
      { id: 'q1', implementation: 'local', commissionSessionId: 'A1' },
      { id: 'q2', implementation: 'local', commissionSessionId: 'A2' },
      { id: 'q3', implementation: 'p2p', commissionSessionId: 'R1' },
    ],
    archiveSession: async () => {},
    archivedIds,
  })

  lifecycle.cascadeArchive(runtime, { sessionId: 'S1' })
  await settle()
  lifecycle.cascadeArchive(runtime, { sessionId: 'S1' })
  await settle()

  assert.deepEqual(archiveCalls, [
    ['A1', { stopActivity: true }],
    ['A2', { stopActivity: true }],
  ])
  assert.deepEqual(archivedIds, ['A1', 'A2'])
})

test('one failed agent archive is logged and the remaining agents are still archived', async () => {
  const archivedIds = []
  const { runtime, warnings, archiveCalls } = makeRuntime({
    records: [
      { id: 'q1', implementation: 'local', commissionSessionId: 'A1' },
      { id: 'q2', implementation: 'local', commissionSessionId: 'A2' },
      { id: 'q3', implementation: 'local', commissionSessionId: 'A3' },
    ],
    archivedIds,
    archiveSession: async id => {
      if (id === 'A2') throw new Error('archive failed')
    },
  })

  lifecycle.cascadeArchive(runtime, { sessionId: 'S1' })
  await settle()

  assert.deepEqual(archiveCalls.map(call => call[0]), ['A1', 'A2', 'A3'])
  assert.deepEqual(archivedIds, ['A1', 'A3'])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /无法归档委托 S1.*A2.*archive failed/)
})

test('a liveSession failure on the cascade path is warned without an unhandled rejection', async () => {
  const { runtime, warnings, archiveCalls } = makeRuntime({
    records: [{ id: 'q1', implementation: 'local', commissionSessionId: 'A1' }],
    liveSession: async () => {
      throw new Error('live lookup failed')
    },
  })
  const unhandled = []
  const listener = reason => { unhandled.push(reason) }
  process.on('unhandledRejection', listener)
  try {
    lifecycle.cascadeArchive(runtime, { sessionId: 'S1' })
    await settle()
  } finally {
    process.off('unhandledRejection', listener)
  }

  assert.deepEqual(unhandled, [])
  assert.equal(archiveCalls.length, 0)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /无法读取或刷新委托会话 S1.*live lookup failed/)
})

test('an ensureClient failure on the cascade path is warned without an unhandled rejection', async () => {
  const { runtime, warnings, archiveCalls } = makeRuntime({
    records: [{ id: 'q1', implementation: 'local', commissionSessionId: 'A1' }],
    ensureClient: async () => {
      throw new Error('derive failed')
    },
  })
  const unhandled = []
  const listener = reason => { unhandled.push(reason) }
  process.on('unhandledRejection', listener)
  try {
    lifecycle.cascadeArchive(runtime, { sessionId: 'S1' })
    await settle()
  } finally {
    process.off('unhandledRejection', listener)
  }

  assert.deepEqual(unhandled, [])
  assert.equal(archiveCalls.length, 0)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /无法读取或刷新委托会话 S1.*derive failed/)
})
