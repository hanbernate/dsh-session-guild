/**
 * Ed25519 request signing: valid signature, tampering, replay, clock skew,
 * key mismatch, and key-file permissions.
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
  loadOrCreateIdentity,
  parsePublicKey,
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

test('a signed request verifies and a tampered body/path does not', async t => {
  const { identity } = await identityFixture(t)
  const peer = { publicKey: identity.publicKey, fingerprint: identity.fingerprint }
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
})

test('a nonce cannot be replayed and a stale timestamp is refused', async t => {
  const { identity } = await identityFixture(t)
  const peer = { publicKey: identity.publicKey, fingerprint: identity.fingerprint }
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
  const nonce = 'a'.repeat(24)
  const canonical = canonicalRequest({ method: 'GET', path, timestamp, nonce, body: '' })
  const stale = {
    'x-guild-node': 'linux',
    'x-guild-key': identity.fingerprint,
    'x-guild-timestamp': timestamp,
    'x-guild-nonce': nonce,
    'x-guild-signature': sign(null, Buffer.from(canonical), identity.privateKey).toString('base64url'),
  }
  const result = verifyRequest({ peer, method: 'GET', path, headers: stale, body: '', nonceCache: createNonceCache() })
  assert.equal(result.ok, false)
  assert.match(result.reason, /timestamp/)
})

test('a key fingerprint mismatch is refused', async t => {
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
    peer: { publicKey: identity.publicKey, fingerprint: identity.fingerprint },
    method: 'GET',
    path,
    headers,
    body: '',
    nonceCache: createNonceCache(),
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /X-Guild-Key/)
  await rm(other.privateKeyFile, { force: true })
  await rm(other.publicKeyFile, { force: true })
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
