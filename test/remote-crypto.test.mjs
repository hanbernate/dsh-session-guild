/**
 * Ed25519 request signing: the single X-Guild-Auth token, tampering, replay,
 * clock skew, fingerprint mismatch, malformed tokens, and key-file permissions.
 */
import assert from 'node:assert/strict'
import { sign } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  canonicalRequest,
  createNonceCache,
  encodeAuthToken,
  loadOrCreateIdentity,
  parsePublicKey,
  parseAuthToken,
  signRequest,
  verifyRequest,
} from '../lib/remote/keys.js'

async function identityFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'guild-crypto-'))
  const identity = loadOrCreateIdentity({ file: join(dir, 'node-key.pem') })
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { dir, identity }
}

const path = '/guild-remote/v1/quests'
const body = JSON.stringify({ questId: 'q-crypto', quest: 'x' })

function peerOf(identity) {
  return { publicKey: identity.publicKey, fingerprint: identity.fingerprint }
}

test('a signed request carries only X-Guild-Node and X-Guild-Auth', async t => {
  const { identity } = await identityFixture(t)
  const headers = signRequest({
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
  assert.deepEqual(parseAuthToken(token), {
    timestamp: Number(parts[1]),
    nonce: parts[2],
    fingerprint: identity.fingerprint,
    signature: parts[4],
  })
})

test('a signed request verifies and a tampered body/path does not', async t => {
  const { identity } = await identityFixture(t)
  const peer = peerOf(identity)
  const headers = signRequest({
    nodeId: 'linux',
    privateKey: identity.privateKey,
    fingerprint: identity.fingerprint,
    method: 'POST',
    path,
    body,
  })
  assert.deepEqual(verifyRequest({
    peer, method: 'POST', path, headers, body, nonceCache: createNonceCache(),
  }), { ok: true })
  assert.equal(verifyRequest({
    peer, method: 'POST', path, headers, body: `${body} `, nonceCache: createNonceCache(),
  }).ok, false)
  assert.equal(verifyRequest({
    peer, method: 'POST', path: `${path}?x=1`, headers, body, nonceCache: createNonceCache(),
  }).ok, false)
  assert.equal(verifyRequest({
    peer, method: 'GET', path, headers, body, nonceCache: createNonceCache(),
  }).ok, false)
})

test('a nonce cannot be replayed and a stale timestamp is refused', async t => {
  const { identity } = await identityFixture(t)
  const peer = peerOf(identity)
  const cache = createNonceCache()
  const headers = signRequest({
    nodeId: 'linux',
    privateKey: identity.privateKey,
    fingerprint: identity.fingerprint,
    method: 'GET',
    path,
    body: '',
  })
  assert.equal(verifyRequest({ peer, method: 'GET', path, headers, body: '', nonceCache: cache }).ok, true)
  assert.equal(verifyRequest({ peer, method: 'GET', path, headers, body: '', nonceCache: cache }).ok, false)

  const timestamp = '1'
  const nonce = 'a'.repeat(22)
  const canonical = canonicalRequest({ method: 'GET', path, timestamp, nonce, body: '' })
  const stale = {
    'x-guild-node': 'linux',
    'x-guild-auth': encodeAuthToken({
      timestamp,
      nonce,
      fingerprint: identity.fingerprint,
      signature: sign(null, Buffer.from(canonical), identity.privateKey).toString('base64url'),
    }),
  }
  const result = verifyRequest({ peer, method: 'GET', path, headers: stale, body: '', nonceCache: createNonceCache() })
  assert.equal(result.ok, false)
  assert.match(result.reason, /timestamp/)
})

test('a fingerprint mismatch and a missing auth header are refused', async t => {
  const { identity } = await identityFixture(t)
  const other = loadOrCreateIdentity({ file: join(tmpdir(), `guild-other-${process.pid}-${Date.now()}.pem`) })
  const headers = signRequest({
    nodeId: 'linux',
    privateKey: identity.privateKey,
    fingerprint: other.fingerprint,
    method: 'GET',
    path,
    body: '',
  })
  const result = verifyRequest({
    peer: peerOf(identity),
    method: 'GET',
    path,
    headers,
    body: '',
    nonceCache: createNonceCache(),
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /fingerprint/)

  const missing = verifyRequest({
    peer: peerOf(identity),
    method: 'GET',
    path,
    headers: { 'x-guild-node': 'linux' },
    body: '',
    nonceCache: createNonceCache(),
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
    const result = verifyRequest({
      peer,
      method: 'GET',
      path,
      headers: { 'x-guild-node': 'linux', 'x-guild-auth': token },
      body: '',
      nonceCache: createNonceCache(),
    })
    assert.equal(result.ok, false, token)
    assert.match(result.reason, /malformed auth token/u, token)
  }
})

test('identity files are private and the public key parses in both forms', async t => {
  const { identity } = await identityFixture(t)
  const privateMode = (await stat(identity.privateKeyFile)).mode & 0o777
  const publicMode = (await stat(identity.publicKeyFile)).mode & 0o777
  assert.equal(privateMode, 0o600)
  assert.equal(publicMode, 0o644)
  assert.equal(parsePublicKey(identity.publicKeyBase64).fingerprint, identity.fingerprint)
  const pem = identity.publicKey.export({ type: 'spki', format: 'pem' })
  assert.equal(parsePublicKey(pem).fingerprint, identity.fingerprint)
})
