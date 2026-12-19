import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  diagnose,
  evaluateClock,
  render,
} from '../scripts/guild-doctor.mjs'
import { config as runtimeConfig } from '../lib/runtime/config.js'

const scriptPath = fileURLToPath(new URL('../scripts/guild-doctor.mjs', import.meta.url))
const repoRoot = resolve(dirname(scriptPath), '..')

async function createTemp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'guild-doctor-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function createKey(dir) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const privateKeyFile = join(dir, 'node-key.pem')
  await writeFile(
    privateKeyFile,
    privateKey.export({ type: 'pkcs8', format: 'pem' }),
    { mode: 0o600 },
  )
  const der = publicKey.export({ type: 'spki', format: 'der' })
  return {
    privateKeyFile,
    publicKey: Buffer.from(der).toString('base64url'),
    fingerprint: createHash('sha256').update(der).digest('base64url'),
  }
}

function settingsFor(keyFile, overrides = {}) {
  return runtimeConfig.normalizeConfig({
    auth: 'ed25519',
    receiver: { nodeId: 'local-node', privateKeyFile: keyFile },
    ...overrides,
  })
}

function respondJson(res, status, payload, headers = {}) {
  const text = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(text)
}

async function startStub(t, handler) {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const entry = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }
      requests.push(entry)
      try {
        handler(entry, res)
      } catch (error) {
        res.destroy(error)
      }
    })
  })
  await new Promise((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  t.after(async () => {
    server.closeAllConnections?.()
    await new Promise(resolveClose => server.close(() => resolveClose()))
  })
  const { port } = server.address()
  return { port, base: `http://127.0.0.1:${port}`, requests }
}

function runDoctor(args) {
  return new Promise(resolveRun => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: repoRoot,
      env: { ...process.env },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000)
    child.on('close', code => {
      clearTimeout(timer)
      resolveRun({ code, stdout, stderr })
    })
  })
}

function segmentsOf(diagnosis) {
  return Object.fromEntries(diagnosis.segments.map(segment => [segment.name, segment]))
}

async function writeJsonConfig(dir, config) {
  const file = join(dir, 'cordis.patch.yml')
  await writeFile(file, JSON.stringify([{ id: 'session-guild', config }]), 'utf8')
  return file
}

test('guildServer target uses signed POST /availableNodes and unified envelope, no p2p /identity', async t => {
  const dir = await createTemp(t)
  const key = await createKey(dir)
  const stub = await startStub(t, (_request, res) => {
    respondJson(res, 200, {
      code: '',
      error: null,
      traceId: null,
      data: { nodes: [], workspaces: [] },
    })
  })
  const settings = settingsFor(key.privateKeyFile, {
    guildServer: [{ id: 'hub', url: stub.base }],
  })
  assert.deepEqual(settings.guildServerErrors, [])
  const diagnosis = await diagnose({
    peer: settings.guildServer[0],
    settings,
    receiver: settings.receiver,
  })
  assert.equal(diagnosis.ok, true)
  const segments = segmentsOf(diagnosis)
  assert.equal(segments.config.status, 'ok')
  assert.equal(segments.config.detail.includes('不需要节点公钥'), true)
  assert.equal(segments.http.status, 'skipped')
  assert.equal(segments.clock.status, 'ok')
  assert.equal(segments.keys.status, 'skipped')
  assert.equal(segments.sign.status, 'ok')
  assert.equal(segments.pair.status, 'skipped')
  assert.equal(diagnosis.segments.some(segment => segment.status === 'failed'), false)

  assert.equal(stub.requests.length, 1)
  const [request] = stub.requests
  assert.equal(request.method, 'POST')
  assert.equal(request.url, '/guild-remote/v1/availableNodes')
  assert.equal(request.headers['x-guild-node'], 'local-node')
  assert.ok(request.headers['x-guild-signature'])
  const parts = String(request.headers['x-guild-auth']).split('.')
  assert.equal(parts.length, 4)
  assert.equal(parts[0], 'POST')
  assert.equal(parts[1], '/guild-remote/v1/availableNodes')
  assert.equal(parts[2], createHash('sha256').update(request.body).digest('base64url'))
  assert.equal(JSON.parse(request.body).bom.nodes.id, '')
  assert.match(render({ peer: settings.guildServer[0], receiver: settings.receiver }, diagnosis), /\[guild-server\]/u)
})

test('guildServer rejection reports envelope code, error and traceId', async t => {
  const dir = await createTemp(t)
  const key = await createKey(dir)
  const stub = await startStub(t, (_request, res) => {
    respondJson(res, 401, {
      code: 'unauthorized',
      error: '节点 "local-node" 不在受信任公钥列表中',
      traceId: 'trace-abc',
      data: null,
    })
  })
  const settings = settingsFor(key.privateKeyFile, {
    guildServer: [{ id: 'hub', url: stub.base }],
  })
  const diagnosis = await diagnose({
    peer: settings.guildServer[0],
    settings,
    receiver: settings.receiver,
  })
  assert.equal(diagnosis.ok, false)
  const segments = segmentsOf(diagnosis)
  assert.equal(segments.config.status, 'ok')
  assert.equal(segments.sign.status, 'failed')
  assert.match(segments.sign.detail, /code="unauthorized"/u)
  assert.match(segments.sign.detail, /不在受信任公钥列表中/u)
  assert.match(segments.sign.detail, /traceId=trace-abc/u)
  assert.match(segments.sign.hint, /Guild Server 未接受本机签名/u)
  assert.match(segments.sign.hint, /公钥/u)
  assert.equal(stub.requests.length, 1)
  assert.equal(stub.requests[0].method, 'POST')
  assert.equal(stub.requests[0].url, '/guild-remote/v1/availableNodes')
  const text = render({ peer: settings.guildServer[0], receiver: settings.receiver }, diagnosis)
  assert.match(text, /✖ sign/u)
  assert.match(text, /第一个失败段是 sign/u)
})

test('guildServer success requires the unified envelope, not body.ok', async t => {
  const dir = await createTemp(t)
  const key = await createKey(dir)
  const stub = await startStub(t, (_request, res) => {
    respondJson(res, 200, { ok: true })
  })
  const settings = settingsFor(key.privateKeyFile, {
    guildServer: [{ id: 'hub', url: stub.base }],
  })
  const diagnosis = await diagnose({
    peer: settings.guildServer[0],
    settings,
    receiver: settings.receiver,
  })
  assert.equal(diagnosis.ok, false)
  const segments = segmentsOf(diagnosis)
  assert.equal(segments.sign.status, 'failed')
  assert.match(segments.sign.detail, /统一信封/u)
  assert.match(segments.sign.hint, /path|前缀|版本/u)
})

test('direct p2p target checks GET /identity and signed GET /workspaces', async t => {
  const dir = await createTemp(t)
  const key = await createKey(dir)
  const stub = await startStub(t, (request, res) => {
    if (request.url === '/guild/v1/identity') {
      respondJson(res, 200, {
        ok: true,
        node: { id: 'peer' },
        auth: { algorithm: 'ed25519', publicKey: key.publicKey, fingerprint: key.fingerprint },
      })
      return
    }
    if (request.url === '/guild/v1/workspaces') {
      respondJson(res, 200, { ok: true, workspaces: [] })
      return
    }
    respondJson(res, 404, { ok: false, error: 'not found' })
  })
  const settings = settingsFor(key.privateKeyFile, {
    remote: [{ id: 'peer', url: stub.base, publicKey: key.publicKey }],
  })
  const diagnosis = await diagnose({
    peer: settings.remote[0],
    settings,
    receiver: settings.receiver,
  })
  assert.equal(diagnosis.ok, true)
  const segments = segmentsOf(diagnosis)
  for (const name of ['config', 'dns', 'tcp', 'http', 'clock', 'keys', 'sign', 'pair']) {
    assert.equal(segments[name].status, 'ok', `${name}: ${segments[name].detail}`)
  }
  assert.deepEqual(stub.requests.map(request => `${request.method} ${request.url}`), [
    'GET /guild/v1/identity',
    'GET /guild/v1/workspaces',
  ])
  const signRequest = stub.requests[1]
  assert.match(String(signRequest.headers['x-guild-auth']), /^GET\.\/guild\/v1\/workspaces\./u)
})

test('skipped keys check does not fail an otherwise healthy direct target (and malformed Date yields no NaN)', async t => {
  const dir = await createTemp(t)
  const key = await createKey(dir)
  const stub = await startStub(t, (request, res) => {
    if (request.url === '/guild/v1/identity') {
      respondJson(res, 200, {
        ok: true,
        node: { id: 'peer' },
        auth: { algorithm: 'ed25519' },
      }, { date: 'not-a-date' })
      return
    }
    if (request.url === '/guild/v1/workspaces') {
      respondJson(res, 200, { ok: true, workspaces: [] })
      return
    }
    respondJson(res, 404, { ok: false, error: 'not found' })
  })
  const settings = settingsFor(key.privateKeyFile, {
    remote: [{ id: 'peer', url: stub.base, publicKey: key.publicKey }],
  })
  const diagnosis = await diagnose({
    peer: settings.remote[0],
    settings,
    receiver: settings.receiver,
  })
  assert.equal(diagnosis.ok, true)
  const segments = segmentsOf(diagnosis)
  assert.equal(segments.keys.status, 'skipped')
  assert.match(segments.keys.detail, /未公开 auth\.publicKey/u)
  assert.equal(segments.clock.status, 'skipped')
  assert.match(segments.clock.detail, /Date 头无法解析/u)
  assert.equal(JSON.stringify(diagnosis).includes('NaN'), false)
  assert.equal(diagnosis.segments.some(segment => segment.status === 'failed'), false)
})

test('direct signed request rejection is explained as a failed sign segment', async t => {
  const dir = await createTemp(t)
  const key = await createKey(dir)
  const stub = await startStub(t, (request, res) => {
    if (request.url === '/guild/v1/identity') {
      respondJson(res, 200, {
        ok: true,
        node: { id: 'peer' },
        auth: { algorithm: 'ed25519', publicKey: key.publicKey, fingerprint: key.fingerprint },
      })
      return
    }
    if (request.url === '/guild/v1/workspaces') {
      respondJson(res, 401, {
        ok: false,
        code: 'unauthorized',
        error: '节点 "local-node" 不在受信任公钥列表中',
      })
      return
    }
    respondJson(res, 404, { ok: false, error: 'not found' })
  })
  const settings = settingsFor(key.privateKeyFile, {
    remote: [{ id: 'peer', url: stub.base, publicKey: key.publicKey }],
  })
  const diagnosis = await diagnose({
    peer: settings.remote[0],
    settings,
    receiver: settings.receiver,
  })
  assert.equal(diagnosis.ok, false)
  const segments = segmentsOf(diagnosis)
  assert.equal(segments.keys.status, 'ok')
  assert.equal(segments.sign.status, 'failed')
  assert.match(segments.sign.detail, /HTTP 401/u)
  assert.match(segments.sign.detail, /不在受信任公钥列表中/u)
  assert.match(segments.sign.hint, /remote\[\]\.publicKey/u)
  const text = render({ peer: settings.remote[0], receiver: settings.receiver }, diagnosis)
  assert.match(text, /第一个失败段是 sign/u)
})

test('valid inbound-only remote without url is diagnosed as skipped, not a crash', async t => {
  const dir = await createTemp(t)
  const key = await createKey(dir)
  const settings = settingsFor(key.privateKeyFile, {
    remote: [{ id: 'inbound-only', publicKey: key.publicKey }],
  })
  const diagnosis = await diagnose({
    peer: settings.remote[0],
    settings,
    receiver: settings.receiver,
  })
  assert.equal(diagnosis.ok, true)
  assert.equal(diagnosis.segments.some(segment => segment.status === 'failed'), false)
  const segments = segmentsOf(diagnosis)
  assert.equal(segments.config.status, 'skipped')
  assert.match(segments.config.detail, /没有出站 url/u)
  assert.equal(segments.sign.status, 'skipped')
  assert.match(segments.sign.detail, /没有出站 url/u)
  assert.equal(JSON.stringify(diagnosis).includes('NaN'), false)
  const text = render({ peer: settings.remote[0], receiver: settings.receiver }, diagnosis)
  assert.match(text, /跳过/u)
  assert.match(text, /通过/u)
})

test('invalid auth (normalizeConfig null) is displayed as invalid, not ed25519', async t => {
  const dir = await createTemp(t)
  const key = await createKey(dir)
  const settings = settingsFor(key.privateKeyFile, {
    auth: 'bogus',
    remote: [{ id: 'inbound-only', publicKey: key.publicKey }],
  })
  assert.equal(settings.auth, null)
  const diagnosis = await diagnose({
    peer: settings.remote[0],
    settings,
    receiver: settings.receiver,
  })
  assert.equal(diagnosis.ok, false)
  const segments = segmentsOf(diagnosis)
  assert.equal(segments.config.status, 'failed')
  assert.match(segments.config.detail, /auth 无效（normalizeConfig 返回 null）/u)
  assert.doesNotMatch(segments.config.detail, /auth=ed25519/u)
  const text = render({ peer: settings.remote[0], receiver: settings.receiver }, diagnosis)
  assert.doesNotMatch(text, /auth=ed25519/u)
  assert.match(text, /auth 无效/u)
})

test('evaluateClock handles missing, malformed and skewed Date headers without NaN', () => {
  const now = Date.parse('2026-12-19T12:00:00Z')
  const missing = evaluateClock(undefined, now)
  assert.equal(missing.status, 'skipped')
  assert.equal(JSON.stringify(missing).includes('NaN'), false)

  const malformed = evaluateClock('not-a-date', now)
  assert.equal(malformed.status, 'skipped')
  assert.match(malformed.detail, /Date 头无法解析/u)
  assert.equal(JSON.stringify(malformed).includes('NaN'), false)

  const good = evaluateClock(new Date(now).toUTCString(), now)
  assert.equal(good.status, 'ok')
  assert.match(good.detail, /\+0s/u)

  const stale = evaluateClock(new Date(now - 400 * 1000).toUTCString(), now)
  assert.equal(stale.status, 'failed')
  assert.match(stale.detail, /-400s/u)
  assert.match(stale.hint, /对时/u)
})

test('CLI exits 0 for a valid guildServer target using a JSON patch config', async t => {
  const dir = await createTemp(t)
  const key = await createKey(dir)
  const stub = await startStub(t, (_request, res) => {
    respondJson(res, 200, {
      code: '',
      error: null,
      traceId: null,
      data: { nodes: [], workspaces: [] },
    })
  })
  const configFile = await writeJsonConfig(dir, {
    auth: 'ed25519',
    receiver: { nodeId: 'local-node', privateKeyFile: key.privateKeyFile },
    guildServer: [{ id: 'hub', url: stub.base }],
  })
  const result = await runDoctor(['hub', '--json', '--config', configFile])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stderr, '')
  const output = JSON.parse(result.stdout)
  assert.equal(output.ok, true)
  assert.equal(output.local.auth, 'ed25519')
  assert.equal(output.node.kind, 'server')
  const segments = Object.fromEntries(output.segments.map(segment => [segment.name, segment]))
  assert.equal(segments.config.status, 'ok')
  assert.equal(segments.sign.status, 'ok')
  assert.equal(segments.http.status, 'skipped')
  assert.equal(segments.keys.status, 'skipped')
  assert.equal(segments.pair.status, 'skipped')
  assert.equal(output.segments.some(segment => segment.status === 'failed'), false)
  assert.equal(stub.requests.length, 1)
  assert.equal(stub.requests[0].url, '/guild-remote/v1/availableNodes')
})

test('CLI exits 0 with skipped segments for an inbound-only remote (no url)', async t => {
  const dir = await createTemp(t)
  const key = await createKey(dir)
  const configFile = await writeJsonConfig(dir, {
    auth: 'ed25519',
    receiver: { nodeId: 'local-node', privateKeyFile: key.privateKeyFile },
    remote: [{ id: 'inbound-only', publicKey: key.publicKey }],
  })
  const result = await runDoctor(['inbound-only', '--json', '--config', configFile])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stderr, '')
  const output = JSON.parse(result.stdout)
  assert.equal(output.ok, true)
  assert.equal(output.segments.every(segment => segment.status === 'skipped'), true)
  assert.match(output.segments[0].detail, /没有出站 url/u)
})

test('CLI exits 2 on a real guildServer failure and prints the failed segment', async t => {
  const dir = await createTemp(t)
  const key = await createKey(dir)
  const stub = await startStub(t, (_request, res) => {
    respondJson(res, 401, {
      code: 'unauthorized',
      error: '不在受信任公钥列表中',
      traceId: 'trace-cli',
      data: null,
    })
  })
  const configFile = await writeJsonConfig(dir, {
    auth: 'ed25519',
    receiver: { nodeId: 'local-node', privateKeyFile: key.privateKeyFile },
    guildServer: [{ id: 'hub', url: stub.base }],
  })
  const result = await runDoctor(['hub', '--json', '--config', configFile])
  assert.equal(result.code, 2, result.stderr)
  assert.equal(result.stderr, '')
  const output = JSON.parse(result.stdout)
  assert.equal(output.ok, false)
  const sign = output.segments.find(segment => segment.name === 'sign')
  assert.equal(sign.status, 'failed')
  assert.match(sign.detail, /trace-cli/u)
  assert.match(sign.hint, /Guild Server/u)
  assert.equal(output.segments.some(segment => segment.name === 'http' && segment.status === 'failed'), false)
})

test('CLI exits 1 on invalid auth without presenting it as ed25519', async t => {
  const dir = await createTemp(t)
  const key = await createKey(dir)
  const configFile = await writeJsonConfig(dir, {
    auth: 'bogus',
    receiver: { nodeId: 'local-node', privateKeyFile: key.privateKeyFile },
    remote: [{ id: 'inbound-only', publicKey: key.publicKey }],
  })
  const result = await runDoctor(['inbound-only', '--json', '--config', configFile])
  assert.equal(result.code, 1)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /配置有误/u)
  assert.match(result.stderr, /auth "bogus" 不受支持/u)
  assert.doesNotMatch(result.stderr, /auth=ed25519/u)
})
