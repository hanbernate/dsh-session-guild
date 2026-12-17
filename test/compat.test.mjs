import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compat } from '../lib/shared/compat.js'

const PRESET_SPECS = {
  'read-only': { sandbox: 'read-only', approval: 'ask' },
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
  'danger-full-access': { sandbox: 'danger-full-access', approval: 'ask' },
}

test('the host contract cascades on both archive events', () => {
  assert.deepEqual(compat.ARCHIVE_EVENTS, ['workspace/session-archived', 'workspace/session-stop'])
  assert.equal(Object.isFrozen(compat.ARCHIVE_EVENTS), true)
})

test('catalogPresetOptions normalizes the catalog and skips unresolvable entries', () => {
  const presets = {
    catalog: () => ({
      defaultOptions: [
        { value: 'read-only', name: '只读' },
        { value: 'auto' },
        { value: '' },
      ],
    }),
    resolve: value => value === 'auto' ? undefined : PRESET_SPECS[value],
  }
  assert.deepEqual(compat.catalogPresetOptions(presets), [
    { value: 'read-only', name: '只读', sandbox: 'read-only', approval: 'ask' },
  ])
  assert.deepEqual(compat.catalogPresetOptions(undefined), [])
  assert.deepEqual(compat.catalogPresetOptions({ catalog: () => { throw new Error('nope') } }), [])
})

test('directoryOf prefers workingDirectory.get and falls back to the durable header', () => {
  const session = { header: { cwd: '/header' } }
  assert.equal(compat.directoryOf({ get: () => '/service' }, { session }), '/service')
  assert.equal(compat.directoryOf({ get: () => undefined }, { session }), '/header')
  assert.equal(compat.directoryOf({ get: () => { throw new Error('gone') } }, { session }), '/header')
  assert.equal(compat.directoryOf(undefined, { session }), '/header')
  assert.equal(compat.directoryOf(undefined, undefined), undefined)
})

test('sessionState reports live flags and degrades to undefined', async () => {
  const controller = { state: async () => ({ running: true, active: false }) }
  assert.deepEqual(await compat.sessionState(controller, 'S2', new AbortController().signal), { running: true, active: false })
  assert.equal(await compat.sessionState({}, 'S2'), undefined)
  assert.equal(await compat.sessionState({ state: async () => { throw new Error('gone') } }, 'S2'), undefined)
})

test('unarchiveSession wakes the agent and propagates host failures', async () => {
  let called
  assert.equal(await compat.unarchiveSession({ unarchiveSession: id => { called = id } }, 'S2'), true)
  assert.equal(called, 'S2')
  await assert.rejects(
    () => compat.unarchiveSession({ unarchiveSession: async () => { throw new Error('no') } }, 'S2'),
    /no/,
  )
})

test('archiveSession asks the host to stop activity', async () => {
  const calls = []
  await compat.archiveSession({ archiveSession: (...args) => { calls.push(args) } }, 'S2')
  assert.deepEqual(calls, [['S2', { stopActivity: true }]])
})

test('serviceOf returns the service or undefined, never throwing', () => {
  assert.equal(compat.serviceOf({ get: () => 'tools' }, 'tools'), 'tools')
  assert.equal(compat.serviceOf({ get: () => { throw new Error('not composed') } }, 'sessionController'), undefined)
})
