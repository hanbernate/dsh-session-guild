/**
 * Default node identity:
 * - an omitted nodeId is a SHA-256 hex hash of local hardware facts plus the
 *   generation timestamp;
 * - the generated id is persisted once remote features are configured, so the
 *   node keeps its identity across restarts;
 * - an omitted nodeName is the machine's server name.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { config as configModule } from '../lib/runtime/config.js'

const NODE_ID_SHAPE = /^[a-f0-9]{64}$/u

async function isolateHarnessHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'guild-node-identity-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  })
  return home
}

test('config: omitted nodeId and nodeName use generated hash and server name defaults', async t => {
  await isolateHarnessHome(t)
  const settings = configModule.normalizeConfig({})
  assert.match(settings.receiver.nodeId, NODE_ID_SHAPE)
  assert.equal(settings.receiver.nodeName, hostname().trim(), 'nodeName defaults to the server name')
  assert.equal(settings.receiver.description, settings.receiver.nodeName)

  const again = configModule.normalizeConfig({})
  assert.equal(again.receiver.nodeId, settings.receiver.nodeId, 'one process keeps one fallback id')

  const named = configModule.normalizeConfig({ receiver: { nodeName: '渲染机' } })
  assert.equal(named.receiver.nodeName, '渲染机')
  assert.equal(named.receiver.description, '渲染机')
})

test('config: generated nodeId is persisted and reused when remote features use it', async t => {
  const home = await isolateHarnessHome(t)
  const raw = {
    receiver: { enabled: true },
    remote: [{ id: 'hub', publicKey: 'peer-public-key' }],
  }
  const prepared = configModule.prepareNodeIdentity(raw, {})
  assert.match(prepared.receiver.nodeId, NODE_ID_SHAPE)
  const file = join(home, 'session-guild', 'node-id')
  assert.equal((await readFile(file, 'utf8')).trim(), prepared.receiver.nodeId)
  assert.equal(configModule.normalizeConfig(prepared).receiver.nodeId, prepared.receiver.nodeId)
  assert.equal(configModule.normalizeConfig({}).receiver.nodeId, prepared.receiver.nodeId)

  const reused = configModule.prepareNodeIdentity({
    receiver: { enabled: false },
    guildServer: [{ id: 'hub', url: 'http://127.0.0.1:8080' }],
  }, {})
  assert.equal(reused.receiver.nodeId, prepared.receiver.nodeId, 'the file is the stable identity')
})

test('config: explicit nodeId and local-only profiles do not create a generated id file', async t => {
  const home = await isolateHarnessHome(t)
  const file = join(home, 'session-guild', 'node-id')
  const explicit = configModule.prepareNodeIdentity({
    receiver: { enabled: true, nodeId: 'winbox' },
    remote: [{ id: 'hub', publicKey: 'peer-public-key' }],
  }, {})
  assert.equal(explicit.receiver.nodeId, 'winbox')
  assert.equal(existsSync(file), false)

  configModule.prepareNodeIdentity({ receiver: { enabled: false } }, {})
  assert.equal(existsSync(file), false)
})
