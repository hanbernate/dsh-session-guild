/**
 * Commission ACL normalization: default 750, symbolic/octal forms, group rule.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { access as accessModule } from '../lib/shared/access.js'

test('access defaults to 750 and accepts symbolic/octal forms', () => {
  assert.deepEqual(accessModule.ACCESS_DEFAULT, { owner: 'rwx', group: 'r-x', other: '---' })
  assert.deepEqual(accessModule.normalizeAccess(undefined), { owner: 'rwx', group: 'r-x', other: '---' })
  assert.deepEqual(accessModule.normalizeAccess('750'), { owner: 'rwx', group: 'r-x', other: '---' })
  assert.deepEqual(accessModule.normalizeAccess('0750'), { owner: 'rwx', group: 'r-x', other: '---' })
  assert.deepEqual(accessModule.normalizeAccess('rwxr-x---'), { owner: 'rwx', group: 'r-x', other: '---' })
  const access = accessModule.normalizeAccess({ owner: 'rwx', group: 'rwx', other: 'r--' })
  assert.equal(accessModule.accessSymbolic(access), 'rwxrwxr--')
  assert.equal(accessModule.accessMode(access), '774')
})

test('access rejects malformed subjects and bits', () => {
  assert.throws(() => accessModule.normalizeAccess({ owner: 'rw' }), /owner/)
  assert.throws(() => accessModule.normalizeAccess({ other: 'rwz' }), /other/)
  assert.throws(() => accessModule.normalizeAccess('999'), /access/)
  assert.throws(() => accessModule.normalizeAccess('rwxr-x'), /access/)
})

test('a commission without a group has empty group bits', () => {
  assert.deepEqual(accessModule.accessWithoutGroup(accessModule.ACCESS_DEFAULT), { owner: 'rwx', group: '---', other: '---' })
  assert.equal(accessModule.normalizeGroup(undefined), undefined)
  assert.equal(accessModule.normalizeGroup('  '), undefined)
  assert.equal(accessModule.normalizeGroup(' render-team '), 'render-team')
  assert.throws(() => accessModule.normalizeGroup('bad group'), /group/)
})
