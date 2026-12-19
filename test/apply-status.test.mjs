/**
 * Shared remote-status application with each implementation's own policy.
 *
 * The failure classification and pending-descriptor ownership are exercised
 * directly through `applyRemoteStatus` so timeout/unreachable/server can all be
 * covered without waiting for real network timeouts.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { applyStatus } from '../lib/shared/apply-status.js'
import { cache as cacheModule } from '../lib/runtime/cache.js'
import { guildServerStatus } from '../lib/guild-server/status.js'
import { p2pStatus } from '../lib/p2p/status.js'
import { RemoteNodeError } from '../lib/shared/protocol.js'
import { statusPolicy } from '../lib/shared/status-policy.js'

const sha256 = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`
const digest = sha256(Buffer.from('direct'))
const directFile = {
  name: 'direct.bin',
  bytes: 6,
  sha256: digest,
  location: { protocol: 'guild-server', extra: { digest } },
}
const limits = { maxFileBytes: 1024, maxFilesPerSet: 10, maxFileSetBytes: 4096, maxArtifacts: 50 }

function makeRecord(id = 'q-policy') {
  return {
    id,
    implementation: 'server',
    clientSessionId: 'S1',
    commissionSessionId: 'S2',
    workspace: 'w',
    workspacePath: '/w',
    sandboxPermission: 'read-only',
    status: 'in_progress',
    round: 1,
    extra: { remote: { role: 'client', node: 'hub', nodeName: 'Hub' } },
  }
}

async function applyWithError({
  error,
  policy,
  node = { id: 'hub', name: 'Hub' },
  record = makeRecord(),
}) {
  const cache = cacheModule.createCommissionCache()
  cache.add(record)
  const deliveries = []
  const pulls = []
  let applied
  let thrown
  try {
    applied = await applyStatus.applyRemoteStatus({
      cache,
      commissionJobs: {
        deliver(...args) {
          deliveries.push(args)
        },
      },
      node,
      record: cache.get(record.id),
      status: {
        status: 'completed',
        outcome: 'completed',
        round: 1,
        summary: '直接回报',
        artifacts: [],
        files: [directFile],
      },
      protocols: {
        require: () => ({
          protocol: 'guild-server',
          label: 'guild-server',
          scope: 'remote',
          pull: async input => {
            pulls.push({ file: input.file, request: input })
            throw error
          },
        }),
      },
      fileUploads: {
        uploadStream: async () => {
          throw new Error('a failed pull must not stage bytes')
        },
      },
      limits,
      policy,
    })
  } catch (caught) {
    thrown = caught
  }
  return { stored: cache.get(record.id), deliveries, pulls, applied, thrown }
}

test('guild-server status policy keeps pending files for retryable failures and clears them on permanent settlement', async () => {
  for (const code of ['timeout', 'unreachable', 'server']) {
    const error = new RemoteNodeError(`暂时失败 ${code}`, { code, peer: 'hub' })
    const result = await applyWithError({ error, policy: guildServerStatus })
    assert.equal(result.thrown, error)
    assert.equal(result.applied, undefined)
    assert.equal(result.stored.status, 'in_progress')
    assert.match(result.stored.note, /附件拉取失败/u)
    assert.equal(Array.isArray(result.stored.pendingFiles), true)
    assert.equal(result.stored.pendingFiles.length, 1)
    assert.equal(result.stored.pendingFilesRound, 1)
    assert.equal(result.deliveries.length, 0)
    assert.equal(result.pulls[0].request.namespace, 'hub', 'guild-server pull requests carry the node namespace')
  }

  for (const error of [
    new RemoteNodeError('附件已过期', { code: 'not-found', status: 410, peer: 'hub' }),
    new Error('文件超过本机单文件上限'),
  ]) {
    const result = await applyWithError({ error, policy: guildServerStatus })
    assert.equal(result.thrown, undefined)
    assert.equal(result.applied, true)
    assert.equal(result.stored.status, 'completed')
    assert.equal(result.stored.pendingFiles, undefined)
    assert.equal(result.stored.pendingFilesRound, undefined)
    assert.match(result.stored.note, /文件未取回/u)
    assert.match(result.stored.extra.report.result, /文件未取回/u)
    assert.equal(result.deliveries.length, 1)
    assert.equal(result.deliveries[0][1].status, 'completed')
    assert.match(result.deliveries[0][1].result, /文件未取回/u)
  }
})

test('p2p status policy settles permanent failures with a note and propagates retryable ones', async () => {
  const retryable = new RemoteNodeError('连接超时', { code: 'timeout', peer: 'peer' })
  const waiting = await applyWithError({
    error: retryable,
    policy: p2pStatus,
    node: { id: 'peer', name: 'Peer' },
  })
  assert.equal(waiting.thrown, retryable)
  assert.equal(waiting.stored.status, 'in_progress')
  assert.equal(waiting.stored.pendingFiles, undefined)
  assert.equal(waiting.deliveries.length, 0)
  assert.equal(Object.hasOwn(waiting.pulls[0].request, 'namespace'), false, 'p2p pull requests carry no namespace')

  const permanent = await applyWithError({
    error: new RemoteNodeError('附件不存在', { code: 'not-found', peer: 'peer' }),
    policy: p2pStatus,
    node: { id: 'peer', name: 'Peer' },
  })
  assert.equal(permanent.thrown, undefined)
  assert.equal(permanent.applied, true)
  assert.equal(permanent.stored.status, 'completed')
  assert.equal(permanent.stored.pendingFiles, undefined)
  assert.match(permanent.stored.note, /文件未取回/u)
  assert.match(permanent.stored.extra.report.result, /文件未取回/u)
  assert.equal(permanent.deliveries.length, 1)
  assert.match(permanent.deliveries[0][1].result, /文件未取回/u)
})

test('status policies implement the shared interface completely', () => {
  assert.equal(statusPolicy.is(p2pStatus), true)
  assert.equal(statusPolicy.is(guildServerStatus), true)
  assert.equal(statusPolicy.is({}), false)
  assert.equal(statusPolicy.is({ ...p2pStatus, extra: () => {} }), false)
  assert.throws(
    () => statusPolicy.define({ ...p2pStatus, isRetryableFileError: undefined }),
    /status policy.*缺少方法 "isRetryableFileError"/u,
  )
  assert.throws(
    () => statusPolicy.define({ ...p2pStatus, unexpected: () => {} }),
    /status policy.*未知字段 "unexpected"/u,
  )
})
