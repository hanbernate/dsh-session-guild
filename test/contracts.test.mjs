/**
 * Contract implementation infrastructure: registry validation, service shape,
 * record ownership, legacy implementation inference, and round-tripping through
 * the session-derived cache.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registry as registryModule } from '../lib/contracts/registry.js'
import { constants } from '../lib/contracts/constants.js'
import { implementationContext } from '../lib/contracts/context.js'
import { fileProtocols as fileProtocolsModule } from '../lib/contracts/file-protocols.js'
import { fileFlow } from '../lib/shared/file-flow.js'
import { records } from '../lib/shared/records.js'
import { cache as cacheModule } from '../lib/runtime/cache.js'

function registerBuiltinPublish(registry) {
  for (const implementation of Object.values(constants.BUILTIN_IMPLEMENTATIONS)) {
    registry.registerBuiltin({ ...implementation, publish: async () => ({}) })
  }
}

test('the registry rejects reserved names, duplicates and empty descriptors, and disposes idempotently', async () => {
  const registry = registryModule.createImplementationRegistry()
  registerBuiltinPublish(registry)

  assert.throws(
    () => registry.registerImplementation({ kind: 'local', label: 'acme', publish() {} }),
    /kind "local" 预留给内置 implementation/,
  )
  assert.throws(
    () => registry.registerImplementation({ kind: 'acme', label: 'guild-server', publish() {} }),
    /label "guild-server" 预留给内置 implementation/,
  )
  assert.throws(
    () => registry.registerImplementation({ kind: 'acme', label: 'acme', description: 'nothing' }),
    /必须至少实现一个操作/,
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
    /kind "acme" 已注册/,
  )
  assert.throws(
    () => registry.registerImplementation({ kind: 'other', label: 'acme-cloud', publish() {} }),
    /label "acme-cloud" 已被 implementation "acme" 使用/,
  )

  dispose()
  dispose()
  assert.equal(registry.get('acme'), undefined)
  assert.deepEqual(changes, ['implementation-added', 'implementation-removed'])
  off()
})

test('the public service exposes metadata and third-party registration only', () => {
  const registry = registryModule.createImplementationRegistry()
  registerBuiltinPublish(registry)
  const service = registryModule.createImplementationService(registry)
  assert.equal(service.apiVersion, 1)
  assert.equal(service.registerBuiltin, undefined)
  assert.deepEqual(service.listImplementations().map(implementation => implementation.label), ['local', 'p2p', 'guild-server'])
  assert.deepEqual(service.listImplementations().find(implementation => implementation.kind === 'server').capabilities, ['publish'])
  const dispose = service.registerImplementation({ kind: 'acme', label: 'acme', listWorkspaces() {} })
  assert.ok(service.listImplementations().some(implementation => implementation.kind === 'acme'))
  dispose()
})

test('file protocols keep one location and pass opaque extra data through', async () => {
  const registry = fileProtocolsModule.createFileProtocolRegistry()
  assert.throws(
    () => registry.registerFileProtocol({ protocol: 'local', pull() {} }),
    /protocol "local" 预留给内置文件协议/,
  )
  assert.throws(
    () => registry.registerFileProtocol({ protocol: 'acme', pull() {}, nope: true }),
    /未知字段 "nope"/,
  )
  assert.throws(
    () => registry.registerFileProtocol({ protocol: 'acme' }),
    /至少实现 export 或 pull/,
  )

  const seen = []
  const dispose = registry.registerFileProtocol({
    protocol: 'acme',
    label: 'acme',
    description: 'Acme storage',
    export: async () => ({
      extra: { replicas: ['a', 'b'], retry: { max: 2 } },
      bytes: 9,
      sha256: 'sha256:acme',
      ignored: 'not part of a file reference',
    }),
    pull: async ({ location }) => {
      seen.push(location.extra)
      return { path: '/tmp/acme-file', extra: { trace: 'opaque' } }
    },
  })
  const file = await fileFlow.exportFileWithProtocol({
    protocols: registry,
    protocol: 'acme',
    source: { kind: 'path', name: 'acme.txt', path: '/not/read/by/the/export' },
  })
  assert.deepEqual(file, {
    name: 'acme.txt',
    bytes: 9,
    sha256: 'sha256:acme',
    location: {
      protocol: 'acme',
      extra: { replicas: ['a', 'b'], retry: { max: 2 } },
    },
  })
  assert.equal(Object.hasOwn(file, 'ignored'), false, 'protocol-specific returns stay in extra')

  const pulled = await fileFlow.pullFileSource({ protocols: registry, file, request: { sameNode: false } })
  assert.deepEqual(seen, [{ replicas: ['a', 'b'], retry: { max: 2 } }])
  assert.equal(pulled.source.kind, 'path')
  assert.equal(pulled.source.name, 'acme.txt')
  assert.deepEqual(pulled.extra, { trace: 'opaque' })
  dispose()
  assert.equal(registry.get('acme'), undefined)
})

test('a local-scope file protocol is refused for a remote pull', async () => {
  const registry = fileProtocolsModule.createFileProtocolRegistry()
  const dispose = registry.registerFileProtocol({
    protocol: 'acme-local',
    scope: 'local',
    pull: async () => ({ path: '/tmp/x' }),
  })
  await assert.rejects(
    () => fileFlow.pullFileSource({
      protocols: registry,
      file: { name: 'x', location: { protocol: 'acme-local' } },
      request: { sameNode: false },
    }),
    /只允许在本节点读取/,
  )
  dispose()
})

test('the public service carries file protocol registration', () => {
  const registry = registryModule.createImplementationRegistry()
  registerBuiltinPublish(registry)
  const fileProtocols = fileProtocolsModule.createFileProtocolRegistry()
  const service = registryModule.createImplementationService(registry, fileProtocols)
  const dispose = service.registerFileProtocol({
    protocol: 'acme-drive',
    label: 'acme-drive',
    pull: async () => ({ path: '/tmp/x' }),
  })
  assert.deepEqual(service.listFileProtocols().map(protocol => protocol.protocol), ['acme-drive'])
  dispose()
  assert.deepEqual(service.listFileProtocols(), [])
})

test('the publish implementation field lists only publish-capable implementations and keeps local as default', () => {
  const registry = registryModule.createImplementationRegistry()
  registerBuiltinPublish(registry)
  registry.registerImplementation({ kind: 'acme', label: 'acme', publish() {} })
  registry.registerImplementation({ kind: 'discover-only', label: 'discover-only', listWorkspaces() {} })
  const field = registryModule.publishImplementationField(registry)
  assert.equal(field.default, 'local')
  assert.deepEqual(field.enum, ['local', 'p2p', 'guild-server', 'acme'])
  assert.match(field.description, /Acme|Guild Server/)
})

test('dispatch resolve reads the recorded implementation and checks the operation', () => {
  const registry = registryModule.createImplementationRegistry()
  registerBuiltinPublish(registry)
  registry.registerImplementation({ kind: 'acme', label: 'acme', report: async () => ({}) })

  assert.equal(registry.resolve('acme', 'report').entry, registry.get('acme'))
  assert.equal(registry.require('acme', 'report'), registry.get('acme'))
  assert.deepEqual(registry.resolve('acme', 'append'), {
    error: 'implementation "acme"（acme）不支持 append',
  })
  assert.deepEqual(registry.resolve('nope', 'append'), {
    error: 'implementation "nope" 未安装或已卸载',
  })
  assert.deepEqual(registry.resolve(undefined, 'append'), {
    error: '委托记录缺少 implementation 字段',
  })
  assert.throws(() => registry.require('acme', 'append'), /不支持 append/)
  assert.throws(() => registry.require(undefined, 'append'), /缺少 implementation 字段/)
})

test('implementation context stamps ownership and refuses to mutate another implementation record', async () => {
  const cache = cacheModule.createCommissionCache()
  const runtime = { cache }
  const acme = implementationContext.createImplementationContext({ runtime, entry: { kind: 'acme', label: 'acme', description: '' } })
  const other = implementationContext.createImplementationContext({ runtime, entry: { kind: 'other', label: 'other', description: '' } })
  assert.equal('commissionRecord' in acme.records, false)
  assert.equal('reportRecord' in acme.records, false)
  assert.equal(acme.records.RECORD_KIND.Report, 'guild.report')
  assert.throws(() => acme.records.recordOf({ kind: 'unknown' }), /未知的 record 类型/)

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
    /implementation "other" 无法修改由 implementation "acme" 拥有的委托 q-1/,
  )
  assert.throws(
    () => acme.commissions.patch('q-1', { implementation: 'other' }),
    /不能更改委托归属的 implementation/,
  )
})

test('implementation round-trips through the guild.commission block and a cold cache rebuild', async () => {
  const block = records.recordOf({
    kind: records.RECORD_KIND.Commission,
    commissionId: 'q-target',
    clientSessionId: 'S1',
    commissionSessionId: 'S2',
    workspace: 'w',
    workspacePath: '/w',
    sandboxPermission: 'read-only',
    delivery: 'prompt',
    round: 1,
    implementation: 'acme',
    extra: { node: 'peer-a', nodeName: 'Peer A', custom: { retries: 2 } },
  })
  assert.equal(block.implementation, 'acme')
  assert.deepEqual(block.extra, { node: 'peer-a', nodeName: 'Peer A', custom: { retries: 2 } })

  const cache = cacheModule.createCommissionCache()
  const session = {
    id: 'S1',
    deriveMessages: () => [
      { role: 'tool', content: [{ type: 'text', text: JSON.stringify(block) }] },
    ],
  }
  await cache.ensureClient(session)
  assert.equal(cache.get('q-target').implementation, 'acme')
  assert.deepEqual(cache.get('q-target').extra, {
    node: 'peer-a',
    nodeName: 'Peer A',
    custom: { retries: 2 },
  })

  // Old blocks have no implementation; the legacy inference remains the caller's
  // responsibility and must not invent an extension id.
  const legacy = records.recordOf({
    kind: records.RECORD_KIND.Commission,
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
