/**
 * Commission ACL audience (`group`) and permission bits (`access`).
 *
 * This is separate from the sandbox preset `sandboxPermission`: `access` says which
 * authenticated nodes may read/write/complete a commission, while `sandboxPermission`
 * says what the agent's Session may execute on the target machine.
 *
 * Bits are Unix-like: `r` read body/status/reports/events, `w` append/steer/
 * cancel, `x` claim/execute/report completion or refusal. The three subjects
 * are owner, receiving group, and other authenticated nodes. The default is
 * 750: owner `rwx`, group `r-x`, other `---`.
 * @module dsh-session-guild/lib/shared/access
 */

/** Default ACL bits: owner rwx, group r-x, other --- (750). */
const ACCESS_DEFAULT = Object.freeze({
  owner: 'rwx',
  group: 'r-x',
  other: '---',
})

const BITS = /^[r-][w-][x-]$/u
const GROUP = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u

/** Bits for one octal digit. */
function bitsFor(digit) {
  const value = Number(digit)
  return `${(value & 4) !== 0 ? 'r' : '-'}${(value & 2) !== 0 ? 'w' : '-'}${(value & 1) !== 0 ? 'x' : '-'}`
}

/**
 * Normalize an ACL. Accepts an object (`owner`/`group`/`other`), a three-digit
 * octal mode (`750` or `0750`), or a nine-character symbolic form
 * (`rwxr-x---`). Missing object fields fall back to {@link ACCESS_DEFAULT}.
 * @param {unknown} value - raw `access`.
 * @param {{ owner?: string, group?: string, other?: string }} [fallback]
 * @returns {{ owner: string, group: string, other: string }}
 */
function normalizeAccess(value, fallback = ACCESS_DEFAULT) {
  if (typeof value === 'string') {
    let text = value.trim().toLowerCase()
    if (text.startsWith('0')) text = text.slice(1)
    if (/^[0-7]{3}$/u.test(text)) {
      return {
        owner: bitsFor(text[0]),
        group: bitsFor(text[1]),
        other: bitsFor(text[2]),
      }
    }
    if (text.length === 9) {
      return normalizeAccess({
        owner: text.slice(0, 3),
        group: text.slice(3, 6),
        other: text.slice(6, 9),
      }, fallback)
    }
    throw new Error('access 必须是对象、3 位八进制模式或 rwxrwxrwx')
  }
  if (value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value))) {
    throw new Error('access 必须是对象、3 位八进制模式或 rwxrwxrwx')
  }
  const source = value !== null && typeof value === 'object' ? value : {}
  const result = {}
  for (const subject of ['owner', 'group', 'other']) {
    const raw = typeof source[subject] === 'string' ? source[subject].trim() : ''
    const bits = raw === '' ? fallback[subject] : raw
    if (typeof bits !== 'string' || !BITS.test(bits)) {
      throw new Error(`access.${subject} 必须是 r/w/x/- 中的三个字符`)
    }
    result[subject] = bits
  }
  return result
}

/**
 * The ACL without a receiving group: group bits are empty, owner/other keep
 * their values. Used by direct plugin-to-plugin commissions, which have no ACL group.
 * @param {{ owner: string, group: string, other: string }} access
 * @returns {{ owner: string, group: string, other: string }}
 */
function accessWithoutGroup(access) {
  return { ...access, group: '---' }
}

/**
 * Normalize an ACL group id, or undefined when omitted.
 * @param {unknown} value - raw `group`.
 * @returns {string | undefined}
 */
function normalizeGroup(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const group = value.trim()
  if (!GROUP.test(group)) {
    throw new Error(`group "${group}" 不是有效的 ACL 组 id（字母、数字、"."、"_"、"-"，最长 64 个字符）`)
  }
  return group
}

/** Nine-character symbolic form. */
function accessSymbolic(access) {
  return `${access.owner}${access.group}${access.other}`
}

/** Three-digit octal form. */
function accessMode(access) {
  const octal = bits => (bits[0] === 'r' ? 4 : 0) + (bits[1] === 'w' ? 2 : 0) + (bits[2] === 'x' ? 1 : 0)
  return `${octal(access.owner)}${octal(access.group)}${octal(access.other)}`
}

/** Public helpers and constants for this module. */
export const access = Object.freeze({
  ACCESS_DEFAULT,
  normalizeAccess,
  accessWithoutGroup,
  normalizeGroup,
  accessSymbolic,
  accessMode,
})
