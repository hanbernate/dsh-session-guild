/**
 * Commission ACL normalization: default 750, symbolic/octal forms, group rule.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ACCESS_DEFAULT,
  accessMode,
  accessSymbolic,
  accessWithoutGroup,
  normalizeAccess,
  normalizeGroup,
} from '../lib/shared/access.js'

test('access defaults to 750 and accepts symbolic/octal forms', () => {
  assert.deepEqual(ACCESS_DEFAULT, { owner: 'rwx', group: 'r-x', other: '---' })
  assert.deepEqual(normalizeAccess(undefined), { owner: 'rwx', group: 'r-x', other: '---' })
  assert.deepEqual(normalizeAccess('750'), { owner: 'rwx', group: 'r-x', other: '---' })
  assert.deepEqual(normalizeAccess('0750'), { owner: 'rwx', group: 'r-x', other: '---' })
  assert.deepEqual(normalizeAccess('rwxr-x---'), { owner: 'rwx', group: 'r-x', other: '---' })
  const access = normalizeAccess({ owner: 'rwx', group: 'rwx', other: 'r--' })
  assert.equal(accessSymbolic(access), 'rwxrwxr--')
  assert.equal(accessMode(access), '774')
})

test('access rejects malformed subjects and bits', () => {
  assert.throws(() => normalizeAccess({ owner: 'rw' }), /owner/)
  assert.throws(() => normalizeAccess({ other: 'rwz' }), /other/)
  assert.throws(() => normalizeAccess('999'), /access/)
  assert.throws(() => normalizeAccess('rwxr-x'), /access/)
})

test('a commission without a group has empty group bits', () => {
  assert.deepEqual(accessWithoutGroup(ACCESS_DEFAULT), { owner: 'rwx', group: '---', other: '---' })
  assert.equal(normalizeGroup(undefined), undefined)
  assert.equal(normalizeGroup('  '), undefined)
  assert.equal(normalizeGroup(' render-team '), 'render-team')
  assert.throws(() => normalizeGroup('bad group'), /group/)
})
