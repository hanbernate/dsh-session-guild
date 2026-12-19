/**
 * Signed requests (Ed25519 and RSA): X-Guild-Node + X-Guild-Auth
 * (method.path.bodyhash.timestamp) + X-Guild-Nonce + X-Guild-Signature,
 * tampering, clock skew, malformed headers, key-file permissions, algorithm
 * selection, and fail-closed handling of key types outside the supported set.
 */
import assert from 'node:assert/strict'
import { sign, verify } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { keys } from '../lib/shared/keys.js'

async function identityFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'guild-crypto-'))
  const identity = keys.loadOrCreateIdentity({ file: join(dir, 'node-key.pem') })
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { dir, identity }
}

const path = '/guild/v1/commissions'
const body = JSON.stringify({ commissionId: 'q-crypto', commission: 'x' })

function peerOf(identity) {
  return { publicKey: identity.publicKey, fingerprint: identity.fingerprint }
}

function verifyOptions(peer, headers, overrides = {}) {
  return {
    peer,
    method: 'POST',
    path,
    headers,
    body,
    ...overrides,
  }
}

test('a signed request carries node, auth (method.path.bodyhash.timestamp), nonce and signature headers', async t => {
  const { identity } = await identityFixture(t)
  const headers = keys.signRequest({
    nodeId: 'linux',
    privateKey: identity.privateKey,
    method: 'POST',
    path,
    body,
  })
  assert.deepEqual(Object.keys(headers).sort(), ['x-guild-auth', 'x-guild-node', 'x-guild-nonce', 'x-guild-signature'])
  const token = headers['x-guild-auth']
  const parts = token.split('.')
  assert.equal(parts.length, 4)
  assert.equal(parts[0], 'POST')
  assert.equal(parts[1], path)
  assert.equal(parts[2], keys.bodyHashOf(body))
  assert.match(parts[3], /^\d+$/u)
  assert.match(headers['x-guild-nonce'], /^[A-Za-z0-9_-]{16,64}$/u)
  assert.match(headers['x-guild-signature'], /^[A-Za-z0-9_-]+$/u)
  assert.deepEqual(keys.parseAuthToken(token), {
    method: 'POST',
    path,
    bodyHash: parts[2],
    timestamp: Number(parts[3]),
  })
  assert.equal(
    verify(
      null,
      Buffer.from(keys.signatureInput('linux', token, headers['x-guild-nonce'])),
      identity.publicKey,
      Buffer.from(headers['x-guild-signature'], 'base64url'),
    ),
    true,
    'signature covers node.auth.nonce',
  )
})

test('a signed request verifies and a tampered body/auth/path/method/node/signature fails', async t => {
  const { identity } = await identityFixture(t)
  const peer = peerOf(identity)
  const headers = keys.signRequest({
    nodeId: 'linux',
    privateKey: identity.privateKey,
    method: 'POST',
    path,
    body,
  })
  assert.deepEqual(keys.verifyRequest(verifyOptions(peer, headers)), { ok: true })
  assert.equal(keys.verifyRequest(verifyOptions(peer, headers, { body: `${body} ` })).ok, false)
  assert.equal(keys.verifyRequest(verifyOptions(peer, headers, { method: 'GET' })).ok, false)
  assert.equal(keys.verifyRequest(verifyOptions(peer, headers, { path: `${path}?x=1` })).ok, false)
  assert.equal(keys.verifyRequest(verifyOptions(peer, {
    ...headers,
    'x-guild-auth': headers['x-guild-auth'].replace(`.${partsToken(headers)}`, '.1'),
  })).ok, false)
  assert.equal(keys.verifyRequest(verifyOptions(peer, { ...headers, 'x-guild-node': 'other' })).ok, false)
  assert.equal(keys.verifyRequest(verifyOptions(peer, {
    ...headers,
    'x-guild-signature': `${headers['x-guild-signature']}A`,
  })).ok, false)
})

function partsToken(headers) {
  return headers['x-guild-auth'].split('.').at(-1)
}

test('a stale timestamp is refused', async t => {
  const { identity } = await identityFixture(t)
  const peer = peerOf(identity)
  const bodyHash = keys.bodyHashOf(body)
  const nonce = 'stale-timestamp-nonce'
  const auth = keys.encodeAuthToken({ method: 'POST', path, bodyHash, timestamp: 1 })
  const signature = sign(null, Buffer.from(keys.signatureInput('linux', auth, nonce)), identity.privateKey).toString('base64url')
  const result = keys.verifyRequest(verifyOptions(peer, {
    'x-guild-node': 'linux',
    'x-guild-auth': auth,
    'x-guild-nonce': nonce,
    'x-guild-signature': signature,
  }))
  assert.equal(result.ok, false)
  assert.match(result.reason, /timestamp/)
})

test('missing headers and malformed auth values are refused', async t => {
  const { identity } = await identityFixture(t)
  const peer = peerOf(identity)
  const headers = keys.signRequest({
    nodeId: 'linux',
    privateKey: identity.privateKey,
    method: 'GET',
    path,
    body: '',
  })
  const emptyVerify = { peer, method: 'GET', path, body: '' }
  for (const [name, mutated] of [
    ['X-Guild-Auth missing', Object.fromEntries(Object.entries(headers).filter(([key]) => key !== 'x-guild-auth'))],
    ['X-Guild-Signature missing', Object.fromEntries(Object.entries(headers).filter(([key]) => key !== 'x-guild-signature'))],
    ['X-Guild-Node missing', Object.fromEntries(Object.entries(headers).filter(([key]) => key !== 'x-guild-node'))],
    ['X-Guild-Nonce missing', Object.fromEntries(Object.entries(headers).filter(([key]) => key !== 'x-guild-nonce'))],
    ['signature not base64url', { ...headers, 'x-guild-signature': 'not base64url!' }],
  ]) {
    const result = keys.verifyRequest({ ...emptyVerify, headers: mutated })
    assert.equal(result.ok, false, name)
  }
  const now = Math.floor(Date.now() / 1000)
  const hash = keys.bodyHashOf('')
  const cases = [
    'only-one-part',
    `${hash}.${now}`,
    `GET.${path}.${hash}`,
    `bad.${path}.${hash}.${now}`,
    `GET.no-slash.${hash}.${now}`,
    `GET.${path}.not-a-hash.${now}`,
    `GET.${path}.${hash}.not-a-number`,
  ]
  for (const token of cases) {
    const result = keys.verifyRequest({
      ...emptyVerify,
      headers: {
        'x-guild-node': 'linux',
        'x-guild-auth': token,
        'x-guild-nonce': headers['x-guild-nonce'],
        'x-guild-signature': headers['x-guild-signature'],
      },
    })
    assert.equal(result.ok, false, token)
    assert.match(result.reason, /认证令牌格式错误：/u, token)
  }
  const wrongSignature = keys.verifyRequest({
    ...emptyVerify,
    headers: {
      ...headers,
      'x-guild-auth': keys.encodeAuthToken({ method: 'GET', path, bodyHash: hash, timestamp: now + 2 }),
    },
  })
  assert.equal(wrongSignature.ok, false)
  assert.match(wrongSignature.reason, /signature 验证失败/u)
})

test('identity files are private and the public key parses in both forms', async t => {
  const { identity } = await identityFixture(t)
  const privateMode = (await stat(identity.privateKeyFile)).mode & 0o777
  const publicMode = (await stat(identity.publicKeyFile)).mode & 0o777
  assert.equal(privateMode, 0o600)
  assert.equal(publicMode, 0o644)
  assert.equal(keys.parsePublicKey(identity.publicKeyBase64).fingerprint, identity.fingerprint)
  const pem = identity.publicKey.export({ type: 'spki', format: 'pem' })
  assert.equal(keys.parsePublicKey(pem).fingerprint, identity.fingerprint)
})

test('RSA identities generate, sign and verify with the same header format', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'guild-crypto-rsa-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const identity = keys.loadOrCreateIdentity({ file: join(dir, 'node-key.pem'), algorithm: 'rsa' })
  assert.equal(identity.algorithm, 'rsa')
  assert.equal(identity.privateKey.asymmetricKeyType, 'rsa')

  const headers = keys.signRequest({
    nodeId: 'linux',
    privateKey: identity.privateKey,
    method: 'POST',
    path,
    body,
  })
  assert.deepEqual(Object.keys(headers).sort(), ['x-guild-auth', 'x-guild-node', 'x-guild-nonce', 'x-guild-signature'])
  assert.equal(headers['x-guild-auth'].split('.').length, 4)
  const ok = keys.verifyRequest(verifyOptions(peerOf(identity), headers))
  assert.equal(ok.ok, true, ok.reason)

  const tampered = keys.verifyRequest(verifyOptions(peerOf(identity), headers, { body: `${body} ` }))
  assert.equal(tampered.ok, false)
  assert.match(tampered.reason, /bodyhash/)
})

test('the two sides may choose different algorithms: each key verifies with its own type', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'guild-crypto-mixed-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ed = keys.loadOrCreateIdentity({ file: join(dir, 'ed.pem'), algorithm: 'ed25519' })
  const rsa = keys.loadOrCreateIdentity({ file: join(dir, 'rsa.pem'), algorithm: 'rsa' })

  for (const caller of [ed, rsa]) {
    const headers = keys.signRequest({
      nodeId: 'linux',
      privateKey: caller.privateKey,
      method: 'GET',
      path,
      body: '',
    })
    const result = keys.verifyRequest({
      peer: { publicKey: caller.publicKey, fingerprint: caller.fingerprint },
      method: 'GET',
      path,
      headers,
      body: '',
    })
    assert.equal(result.ok, true, `${caller.algorithm}: ${result.reason}`)
  }
})

test('an existing key whose algorithm disagrees with auth fails instead of downgrading', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'guild-crypto-mismatch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'node-key.pem')
  keys.loadOrCreateIdentity({ file, algorithm: 'ed25519' })
  assert.throws(
    () => keys.loadOrCreateIdentity({ file, algorithm: 'rsa' }),
    /算法是 ed25519，但 auth 为 rsa/u,
  )
  assert.throws(
    () => keys.loadOrCreateIdentity({ file, algorithm: 'dilithium' }),
    /auth "dilithium" 不受支持/u,
  )
})

test('public keys of unsupported algorithms are rejected at parse time', async t => {
  const { generateKeyPairSync } = await import('node:crypto')
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const pem = publicKey.export({ type: 'spki', format: 'pem' })
  assert.throws(() => keys.parsePublicKey(pem), /公钥使用了不受支持的算法 "ec"/u)
  assert.throws(
    () => keys.signRequest({ nodeId: 'x', privateKey, method: 'GET', path, body: '' }),
    /不支持的签名密钥类型 "ec"/u,
  )
})
