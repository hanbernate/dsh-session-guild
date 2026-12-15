/**
 * Contract implementation infrastructure: registry validation, service shape,
 * record ownership, legacy implementation inference, and round-tripping through
 * the session-derived cache.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createImplementationRegistry, createImplementationService, publishImplementationField } from '../lib/contracts/registry.js'
import { BUILTIN_IMPLEMENTATIONS } from '../lib/contracts/constants.js'
import { createImplementationContext } from '../lib/contracts/context.js'
import { implementationOfRecord } from '../lib/contracts/record.js'
import { commissionRecord } from '../lib/shared/records.js'
import { createCommissionCache } from '../lib/shared/cache.js'

function registerBuiltinPublish(registry) {
  for (const implementation of Object.values(BUILTIN_IMPLEMENTATIONS)) {
    registry.registerBuiltin({ ...implementation, publish: async () => ({}) })
  }
}

test('the registry rejects reserved names, duplicates and empty descriptors, and disposes idempotently', async () => {
  const registry = createImplementationRegistry()
  registerBuiltinPublish(registry)

  assert.throws(
    () => registry.registerImplementation({ kind: 'local', label: 'acme', publish() {} }),
    /kind "local" is reserved/,
  )
  assert.throws(
    () => registry.registerImplementation({ kind: 'acme', label: 'guild-server', publish() {} }),
    /label "guild-server" is reserved/,
  )
  assert.throws(
    () => registry.registerImplementation({ kind: 'acme', label: 'acme', description: 'nothing' }),
    /at least one operation/,
  )

  const changes = []
  const off = registry.onChange(change => changes.push(change.type))
  const dispose = registry.registerImplementation({
    kind: 'acme', label: 'acme-cloud', description: 'Acme',
    publish: async () => ({}), report() {},
  })
  assert.equal(registry.get('acme').label, 'acme-cloud')
  assert.deepEqual(await registry.get('acme').publish(), {})
  assert.throws(
    () => registry.registerImplementation({ kind: 'acme', label: 'other', publish() {} }),
    /kind "acme" is already registered/,
  )
  assert.throws(
    () => registry.registerImplementation({ kind: 'other', label: 'acme-cloud', publish() {} }),
    /label "acme-cloud" is already used/,
  )

  dispose()
  dispose()
  assert.equal(registry.get('acme'), undefined)
  assert.deepEqual(changes, ['implementation-added', 'implementation-removed'])
  off()
})

test('the public service exposes metadata and third-party registration only', () => {
  const registry = createImplementationRegistry()
  registerBuiltinPublish(registry)
  const service = createImplementationService(registry)
  assert.equal(service.apiVersion, 1)
  assert.equal(service.registerBuiltin, undefined)
  assert.deepEqual(service.listImplementations().map(implementation => implementation.label), ['local', 'remote', 'guild-server'])
  assert.deepEqual(service.listImplementations().find(implementation => implementation.kind === 'server').capabilities, ['publish'])
  const dispose = service.registerImplementation({ kind: 'acme', label: 'acme', listWorkspaces() {} })
  assert.ok(service.listImplementations().some(implementation => implementation.kind === 'acme'))
  dispose()
})

test('the publish implementation field lists only publish-capable implementations and keeps local as default', () => {
  const registry = createImplementationRegistry()
  registerBuiltinPublish(registry)
  registry.registerImplementation({ kind: 'acme', label: 'acme', publish() {} })
  registry.registerImplementation({ kind: 'discover-only', label: 'discover-only', listWorkspaces() {} })
  const field = publishImplementationField(registry)
  assert.equal(field.default, 'local')
  assert.deepEqual(field.enum, ['local', 'remote', 'guild-server', 'acme'])
  assert.match(field.description, /Acme|Guild Server/)
})

test('record dispatch requires the implementation field', () => {
  assert.equal(implementationOfRecord({ record: { implementation: 'acme', remote: { role: 'progress' } } }), 'acme')
  assert.equal(implementationOfRecord({ record: {} }), undefined)
  assert.equal(implementationOfRecord({ record: { remote: { role: 'client', peer: 'win' } } }), undefined)
})

test('implementation context stamps ownership and refuses to mutate another implementation record', async () => {
  const cache = createCommissionCache()
  const runtime = { cache }
  const acme = createImplementationContext({ runtime, entry: { kind: 'acme', label: 'acme', description: '' } })
  const other = createImplementationContext({ runtime, entry: { kind: 'other', label: 'other', description: '' } })

  await acme.commissions.add({
    id: 'q-1',
    clientSessionId: 'S1',
    commissionSessionId: 'S2',
    workspace: 'w',
    workspacePath: '/w',
    sandboxPermission: 'read-only',
    status: 'in_progress',
    round: 1,
  })
  assert.equal(cache.get('q-1').implementation, 'acme')

  await acme.commissions.patch('q-1', { status: 'completed' })
  assert.equal(cache.get('q-1').status, 'completed')
  assert.equal(cache.get('q-1').implementation, 'acme')

  assert.throws(
    () => other.commissions.patch('q-1', { status: 'in_progress' }),
    /cannot modify commission q-1 owned by implementation "acme"/,
  )
  assert.throws(
    () => acme.commissions.patch('q-1', { implementation: 'other' }),
    /cannot change implementation/,
  )
})

test('implementation round-trips through the guild.commission block and a cold cache rebuild', async () => {
  const block = commissionRecord({
    commissionId: 'q-target',
    clientSessionId: 'S1',
    commissionSessionId: 'S2',
    workspace: 'w',
    workspacePath: '/w',
    sandboxPermission: 'read-only',
    delivery: 'prompt',
    round: 1,
    implementation: 'acme',
  })
  assert.equal(block.implementation, 'acme')

  const cache = createCommissionCache()
  const session = {
    id: 'S1',
    deriveMessages: () => [
      { role: 'tool', content: [{ type: 'text', text: JSON.stringify(block) }] },
    ],
  }
  await cache.ensureClient(session)
  assert.equal(cache.get('q-target').implementation, 'acme')

  // Old blocks have no implementation; the legacy inference remains the caller's
  // responsibility and must not invent an extension id.
  const legacy = commissionRecord({
    commissionId: 'q-old',
    clientSessionId: 'S1',
    commissionSessionId: 'S2',
    workspace: 'w',
    workspacePath: '/w',
    sandboxPermission: 'read-only',
    delivery: 'prompt',
    round: 1,
  })
  assert.equal(legacy.implementation, undefined)
})
