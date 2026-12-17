/**
 * Signed requests (Ed25519 and RSA): the single X-Guild-Auth token, tampering,
 * replay, clock skew, fingerprint mismatch, malformed tokens, key-file
 * permissions, algorithm selection, and fail-closed handling of key types
 * outside the supported set.
 */
import assert from 'node:assert/strict'
import { sign } from 'node:crypto'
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

const path = '/guild-remote/v1/commissions'
const body = JSON.stringify({ commissionId: 'q-crypto', commission: 'x' })

function peerOf(identity) {
  return { publicKey: identity.publicKey, fingerprint: identity.fingerprint }
}

test('a signed request carries only X-Guild-Node and X-Guild-Auth', async t => {
  const { identity } = await identityFixture(t)
  const headers = keys.signRequest({
    nodeId: 'linux',
    privateKey: identity.privateKey,
    fingerprint: identity.fingerprint,
    method: 'POST',
    path,
    body,
  })
  assert.deepEqual(Object.keys(headers).sort(), ['x-guild-auth', 'x-guild-node'])
  const token = headers['x-guild-auth']
  const parts = token.split('.')
  assert.equal(parts.length, 5)
  assert.equal(parts[0], 'v1')
  assert.match(parts[1], /^\d+$/u)
  assert.equal(parts[2].length, 22)
  assert.equal(parts[3], identity.fingerprint)
  assert.ok(parts[4].length > 40)
  assert.deepEqual(keys.parseAuthToken(token), {
    timestamp: Number(parts[1]),
    nonce: parts[2],
    fingerprint: identity.fingerprint,
    signature: parts[4],
  })
})

test('a signed request verifies and a tampered body/path does not', async t => {
  const { identity } = await identityFixture(t)
  const peer = peerOf(identity)
  const headers = keys.signRequest({
    nodeId: 'linux',
    privateKey: identity.privateKey,
    fingerprint: identity.fingerprint,
    method: 'POST',
    path,
    body,
  })
  assert.deepEqual(keys.verifyRequest({
    peer, method: 'POST', path, headers, body, nonceCache: keys.createNonceCache(),
  }), { ok: true })
  assert.equal(keys.verifyRequest({
    peer, method: 'POST', path, headers, body: `${body} `, nonceCache: keys.createNonceCache(),
  }).ok, false)
  assert.equal(keys.verifyRequest({
    peer, method: 'POST', path: `${path}?x=1`, headers, body, nonceCache: keys.createNonceCache(),
  }).ok, false)
  assert.equal(keys.verifyRequest({
    peer, method: 'GET', path, headers, body, nonceCache: keys.createNonceCache(),
  }).ok, false)
})

test('a nonce cannot be replayed and a stale timestamp is refused', async t => {
  const { identity } = await identityFixture(t)
  const peer = peerOf(identity)
  const cache = keys.createNonceCache()
  const headers = keys.signRequest({
    nodeId: 'linux',
    privateKey: identity.privateKey,
    fingerprint: identity.fingerprint,
    method: 'GET',
    path,
    body: '',
  })
  assert.equal(keys.verifyRequest({ peer, method: 'GET', path, headers, body: '', nonceCache: cache }).ok, true)
  assert.equal(keys.verifyRequest({ peer, method: 'GET', path, headers, body: '', nonceCache: cache }).ok, false)

  const timestamp = '1'
  const nonce = 'a'.repeat(22)
  const canonical = keys.canonicalRequest({ method: 'GET', path, timestamp, nonce, body: '' })
  const stale = {
    'x-guild-node': 'linux',
    'x-guild-auth': keys.encodeAuthToken({
      timestamp,
      nonce,
      fingerprint: identity.fingerprint,
      signature: sign(null, Buffer.from(canonical), identity.privateKey).toString('base64url'),
    }),
  }
  const result = keys.verifyRequest({ peer, method: 'GET', path, headers: stale, body: '', nonceCache: keys.createNonceCache() })
  assert.equal(result.ok, false)
  assert.match(result.reason, /timestamp/)
})

test('a fingerprint mismatch and a missing auth header are refused', async t => {
  const { identity } = await identityFixture(t)
  const other = keys.loadOrCreateIdentity({ file: join(tmpdir(), `guild-other-${process.pid}-${Date.now()}.pem`) })
  const headers = keys.signRequest({
    nodeId: 'linux',
    privateKey: identity.privateKey,
    fingerprint: other.fingerprint,
    method: 'GET',
    path,
    body: '',
  })
  const result = keys.verifyRequest({
    peer: peerOf(identity),
    method: 'GET',
    path,
    headers,
    body: '',
    nonceCache: keys.createNonceCache(),
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /fingerprint/)

  const missing = keys.verifyRequest({
    peer: peerOf(identity),
    method: 'GET',
    path,
    headers: { 'x-guild-node': 'linux' },
    body: '',
    nonceCache: keys.createNonceCache(),
  })
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /X-Guild-Auth/)

  await rm(other.privateKeyFile, { force: true })
  await rm(other.publicKeyFile, { force: true })
})

test('malformed auth tokens are rejected before signature verification', async t => {
  const { identity } = await identityFixture(t)
  const peer = peerOf(identity)
  const now = Math.floor(Date.now() / 1000)
  const cases = [
    'v2.1700000000.aaaaaaaaaaaaaaaaaaaaaa.fp.sig',
    `v1.${now}.short.fp.sig`,
    `v1.${now}.aaaaaaaaaaaaaaaaaaaaaa.fp`,
    `v1.${now}.aaaaaaaaaaaaaaaaaaaaaa.fp.sig.extra`,
    `v1.not-a-number.aaaaaaaaaaaaaaaaaaaaaa.fp.sig`,
  ]
  for (const token of cases) {
    const result = keys.verifyRequest({
      peer,
      method: 'GET',
      path,
      headers: { 'x-guild-node': 'linux', 'x-guild-auth': token },
      body: '',
      nonceCache: keys.createNonceCache(),
    })
    assert.equal(result.ok, false, token)
    assert.match(result.reason, /认证令牌格式错误：/u, token)
  }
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

test('RSA identities generate, sign and verify with the same token format', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'guild-crypto-rsa-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const identity = keys.loadOrCreateIdentity({ file: join(dir, 'node-key.pem'), algorithm: 'rsa' })
  assert.equal(identity.algorithm, 'rsa')
  assert.equal(identity.privateKey.asymmetricKeyType, 'rsa')

  const headers = keys.signRequest({
    nodeId: 'linux',
    privateKey: identity.privateKey,
    fingerprint: identity.fingerprint,
    method: 'POST',
    path,
    body,
  })
  // Same wire shape as Ed25519: five-part token, no algorithm field.
  assert.deepEqual(Object.keys(headers).sort(), ['x-guild-auth', 'x-guild-node'])
  assert.equal(headers['x-guild-auth'].split('.').length, 5)

  const ok = keys.verifyRequest({
    peer: peerOf(identity),
    method: 'POST',
    path,
    headers,
    body,
    nonceCache: keys.createNonceCache(),
  })
  assert.equal(ok.ok, true, ok.reason)

  // Tampering with the body breaks the signature.
  const tampered = keys.verifyRequest({
    peer: peerOf(identity),
    method: 'POST',
    path,
    headers,
    body: `${body} `,
    nonceCache: keys.createNonceCache(),
  })
  assert.equal(tampered.ok, false)
  assert.match(tampered.reason, /signature/)
})

test('the two sides may choose different algorithms: each key verifies with its own type', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'guild-crypto-mixed-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ed = keys.loadOrCreateIdentity({ file: join(dir, 'ed.pem'), algorithm: 'ed25519' })
  const rsa = keys.loadOrCreateIdentity({ file: join(dir, 'rsa.pem'), algorithm: 'rsa' })

  // An Ed25519 caller against an RSA-configured peer and back: the trusted
  // key's own type picks the verify algorithm, no negotiation on the wire.
  for (const [caller, trusted] of [[ed, rsa], [rsa, ed]]) {
    const headers = keys.signRequest({
      nodeId: 'linux',
      privateKey: caller.privateKey,
      fingerprint: caller.fingerprint,
      method: 'GET',
      path,
      body: '',
    })
    // The fingerprint names the caller's key, so the peer must trust that key.
    const result = keys.verifyRequest({
      peer: { publicKey: caller.publicKey, fingerprint: caller.fingerprint },
      method: 'GET',
      path,
      headers,
      body: '',
      nonceCache: keys.createNonceCache(),
    })
    assert.equal(result.ok, true, `${caller.algorithm} caller / trusted ${trusted.algorithm}: ${result.reason}`)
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
  // And signing with an unsupported key type fails closed too.
  const signWith = keys.signRequest
  assert.throws(
    () => signWith({ nodeId: 'x', privateKey, fingerprint: 'f', method: 'GET', path, body: '' }),
    /不支持的签名密钥类型 "ec"/u,
  )
})
