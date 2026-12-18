/**
 * Commission ACL normalization: default 750, three-digit octal string, group digit rule.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { access as accessModule } from '../lib/shared/access.js'

test('access defaults to 750 and accepts a three-digit octal string', () => {
  assert.equal(accessModule.ACCESS_DEFAULT, '750')
  assert.equal(accessModule.normalizeAccess(undefined), '750')
  assert.equal(accessModule.normalizeAccess(null), '750')
  assert.equal(accessModule.normalizeAccess('750'), '750')
  assert.equal(accessModule.normalizeAccess(' 700 '), '700')
  assert.equal(accessModule.normalizeAccess('777'), '777')
})

test('access rejects malformed and non-octal modes', () => {
  assert.throws(() => accessModule.normalizeAccess('999'), /3 位八进制/)
  assert.throws(() => accessModule.normalizeAccess('0750'), /3 位八进制/)
  assert.throws(() => accessModule.normalizeAccess('7500'), /3 位八进制/)
  assert.throws(() => accessModule.normalizeAccess('rwxr-x---'), /3 位八进制/)
  assert.throws(() => accessModule.normalizeAccess({ owner: 'rwx', group: 'r-x', other: '---' }), /3 位八进制/)
  assert.throws(() => accessModule.normalizeAccess(750), /3 位八进制/)
})

test('a commission without a group has a zero group digit', () => {
  assert.equal(accessModule.accessWithoutGroup(accessModule.ACCESS_DEFAULT), '700')
  assert.equal(accessModule.accessWithoutGroup('764'), '704')
  assert.equal(accessModule.normalizeGroup(undefined), undefined)
  assert.equal(accessModule.normalizeGroup('  '), undefined)
  assert.equal(accessModule.normalizeGroup(' render-team '), 'render-team')
  assert.throws(() => accessModule.normalizeGroup('bad group'), /group/)
})
