import assert from 'node:assert/strict'
import { test } from 'node:test'
import { endpoints } from '../lib/p2p/endpoints.js'
import { config } from '../lib/runtime/config.js'

test('p2p endpoints default to /guild/v1 and can be overridden per endpoint', () => {
  const defaults = endpoints.defaults()
  assert.equal(defaults.identity, '/guild/v1/identity')
  assert.equal(defaults.append, '/guild/v1/commissions/{commissionId}/append')
  assert.equal(defaults.blobDownload, '/guild/v1/commissions/{commissionId}/blobs/{digest}')

  const errors = []
  const paths = endpoints.normalizePaths({
    identity: '/custom/id',
    blobDownload: '/custom/files/{commissionId}/{digest}',
  }, '/ignored/default', errors, 'test.paths')
  assert.deepEqual(errors, [])
  assert.equal(paths.identity, '/custom/id')
  assert.equal(paths.workspaces, '/ignored/default/workspaces')
  assert.equal(paths.blobDownload, '/custom/files/{commissionId}/{digest}')

  const bad = []
  endpoints.normalizePaths({
    identity: '/custom/{commissionId}',
    blobDownload: '/custom/files/{commissionId}',
    unknown: '/custom',
  }, '/guild/v1', bad, 'test.paths')
  assert.equal(bad.length, 3)

  const settings = config.normalizeConfig({
    receiver: { enabled: false, paths: { identity: '/custom/id' } },
    remote: [{ id: 'win', url: 'http://127.0.0.1:9', paths: { workspaces: '/custom/workspaces' } }],
    guildServer: [{ id: 'hub', url: 'http://127.0.0.1:10' }],
  })
  assert.equal(settings.receiver.path, '/guild/v1')
  assert.equal(settings.receiver.paths.identity, '/custom/id')
  assert.equal(settings.remote[0].path, '/guild/v1')
  assert.equal(settings.remote[0].paths.workspaces, '/custom/workspaces')
  assert.equal(settings.pollIntervalMs, 60000)
  assert.equal(settings.remote[0].pollIntervalMs, undefined)
  assert.equal(settings.guildServer[0].path, '/guild-remote/v1')
})

test('endpoint matching, filling, and host registrations use the configured paths', () => {
  const paths = endpoints.normalizePaths({
    append: '/custom/jobs/{commissionId}/append',
    blobDownload: '/custom/jobs/{commissionId}/files/{digest}',
  }, '/guild/v1')
  const filled = endpoints.clientRoute(
    { path: '/guild/v1', paths },
    'blobDownload',
    { commissionId: 'q-1', digest: 'sha256:abc' },
  )
  assert.equal(filled, '/custom/jobs/q-1/files/sha256:abc')
  assert.deepEqual(
    endpoints.match(paths, filled),
    { endpoint: 'blobDownload', params: { commissionId: 'q-1', digest: 'sha256:abc' } },
  )
  assert.deepEqual(
    endpoints.match(paths, '/guild/v1/commissions/status'),
    { endpoint: 'commissionStatus', params: {} },
    'static endpoints win over templates with placeholders',
  )
  const registrations = endpoints.routeRegistrations(paths)
  assert.ok(registrations.some(route => route.kind === 'exact' && route.path === '/guild/v1/identity'))
  assert.ok(registrations.some(route => route.kind === 'prefix' && route.path === '/custom/jobs'))
  assert.equal(
    registrations.filter(route => route.kind === 'prefix' && route.path === '/custom/jobs').length,
    1,
    'overlapping dynamic endpoints share one host prefix registration',
  )
})
