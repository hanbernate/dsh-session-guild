/**
 * Target extension infrastructure: registry validation, service shape, record
 * ownership, legacy target inference, and round-tripping targetKind through the
 * session-derived cache.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTargetRegistry, createTargetService, publishTargetField } from '../lib/targets/registry.js'
import { BUILTIN_TARGETS } from '../lib/targets/constants.js'
import { createTargetContext } from '../lib/targets/context.js'
import { targetKindOfRecord } from '../lib/targets/record.js'
import { questRecord } from '../lib/shared/records.js'
import { createQuestCache } from '../lib/shared/cache.js'

function registerBuiltinPublish(registry) {
  for (const target of Object.values(BUILTIN_TARGETS)) {
    registry.registerBuiltin({ ...target, publish: async () => ({}) })
  }
}

test('the registry rejects reserved names, duplicates and empty descriptors, and disposes idempotently', async () => {
  const registry = createTargetRegistry()
  registerBuiltinPublish(registry)

  assert.throws(
    () => registry.registerTarget({ kind: 'local', label: 'acme', publish() {} }),
    /kind "local" is reserved/,
  )
  assert.throws(
    () => registry.registerTarget({ kind: 'acme', label: 'guild-server', publish() {} }),
    /label "guild-server" is reserved/,
  )
  assert.throws(
    () => registry.registerTarget({ kind: 'acme', label: 'acme', description: 'nothing' }),
    /at least one operation/,
  )

  const changes = []
  const off = registry.onChange(change => changes.push(change.type))
  const dispose = registry.registerTarget({
    kind: 'acme', label: 'acme-cloud', description: 'Acme',
    publish: async () => ({}), report() {},
  })
  assert.equal(registry.get('acme').label, 'acme-cloud')
  assert.deepEqual(await registry.get('acme').publish(), {})
  assert.throws(
    () => registry.registerTarget({ kind: 'acme', label: 'other', publish() {} }),
    /kind "acme" is already registered/,
  )
  assert.throws(
    () => registry.registerTarget({ kind: 'other', label: 'acme-cloud', publish() {} }),
    /label "acme-cloud" is already used/,
  )

  dispose()
  dispose()
  assert.equal(registry.get('acme'), undefined)
  assert.deepEqual(changes, ['target-added', 'target-removed'])
  off()
})

test('the public service exposes metadata and third-party registration only', () => {
  const registry = createTargetRegistry()
  registerBuiltinPublish(registry)
  const service = createTargetService(registry)
  assert.equal(service.apiVersion, 1)
  assert.equal(service.registerBuiltin, undefined)
  assert.deepEqual(service.listTargets().map(target => target.label), ['local', 'remote', 'guild-server'])
  assert.deepEqual(service.listTargets().find(target => target.kind === 'server').capabilities, ['publish'])
  const dispose = service.registerTarget({ kind: 'acme', label: 'acme', listWorkspaces() {} })
  assert.ok(service.listTargets().some(target => target.kind === 'acme'))
  dispose()
})

test('the publish target field lists only publish-capable targets and keeps local as default', () => {
  const registry = createTargetRegistry()
  registerBuiltinPublish(registry)
  registry.registerTarget({ kind: 'acme', label: 'acme', publish() {} })
  registry.registerTarget({ kind: 'discover-only', label: 'discover-only', listWorkspaces() {} })
  const field = publishTargetField(registry)
  assert.equal(field.default, 'local')
  assert.deepEqual(field.enum, ['local', 'remote', 'guild-server', 'acme'])
  assert.match(field.description, /Acme|guild-server hubs/)
})

test('record target inference prefers targetKind and keeps the legacy fallbacks', () => {
  assert.equal(targetKindOfRecord({ record: { targetKind: 'acme', remote: { role: 'progress' } } }), 'acme')
  assert.equal(targetKindOfRecord({ record: {} }), 'local')
  assert.equal(
    targetKindOfRecord({ record: { remote: { role: 'contractor', guild: { nodeId: 'hub' } } }, role: 'contractor' }),
    'server',
  )
  assert.equal(
    targetKindOfRecord({ record: { remote: { role: 'contractor' } }, role: 'contractor' }),
    'remote',
  )
  const peers = {
    targetKindOfRecord: () => 'server',
  }
  assert.equal(
    targetKindOfRecord({ record: { remote: { role: 'client', peer: 'hub' } }, peers }),
    'server',
  )
})

test('target context stamps targetKind and refuses to mutate another target record', async () => {
  const cache = createQuestCache()
  const runtime = { cache }
  const acme = createTargetContext({ runtime, entry: { kind: 'acme', label: 'acme', description: '' } })
  const other = createTargetContext({ runtime, entry: { kind: 'other', label: 'other', description: '' } })

  await acme.quests.add({
    id: 'q-1',
    clientSessionId: 'S1',
    contractorSessionId: 'S2',
    workspace: 'w',
    workspacePath: '/w',
    sandboxPermission: 'read-only',
    status: 'in_progress',
    round: 1,
  })
  assert.equal(cache.get('q-1').targetKind, 'acme')

  await acme.quests.patch('q-1', { status: 'completed' })
  assert.equal(cache.get('q-1').status, 'completed')
  assert.equal(cache.get('q-1').targetKind, 'acme')

  assert.throws(
    () => other.quests.patch('q-1', { status: 'in_progress' }),
    /cannot modify quest q-1 owned by target "acme"/,
  )
  assert.throws(
    () => acme.quests.patch('q-1', { targetKind: 'other' }),
    /cannot change targetKind/,
  )
})

test('targetKind round-trips through the guild.quest block and a cold cache rebuild', async () => {
  const block = questRecord({
    questId: 'q-target',
    clientSessionId: 'S1',
    contractorSessionId: 'S2',
    workspace: 'w',
    workspacePath: '/w',
    sandboxPermission: 'read-only',
    delivery: 'prompt',
    round: 1,
    targetKind: 'acme',
  })
  assert.equal(block.targetKind, 'acme')

  const cache = createQuestCache()
  const session = {
    id: 'S1',
    deriveMessages: () => [
      { role: 'tool', content: [{ type: 'text', text: JSON.stringify(block) }] },
    ],
  }
  await cache.ensureClient(session)
  assert.equal(cache.get('q-target').targetKind, 'acme')

  // Old blocks have no targetKind; the legacy inference remains the caller's
  // responsibility and must not invent an extension id.
  const legacy = questRecord({
    questId: 'q-old',
    clientSessionId: 'S1',
    contractorSessionId: 'S2',
    workspace: 'w',
    workspacePath: '/w',
    sandboxPermission: 'read-only',
    delivery: 'prompt',
    round: 1,
  })
  assert.equal(legacy.targetKind, undefined)
})
