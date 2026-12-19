/**
 * Commission ACL audience (`group`) and permission mode (`access`).
 *
 * This is separate from the sandbox preset `sandboxPermission`: `access` says which
 * authenticated nodes may read/write/claim a commission, while `sandboxPermission`
 * says what the agent's Session may execute on the target machine.
 *
 * `access` is a three-digit octal string for the three subjects owner, receiving
 * group, and other authenticated nodes. Each digit's bits mean: 4 read body/status/
 * reports/events, 2 append/steer/cancel, 1 claim/execute/report completion or
 * refusal. The default is `750`.
 * @module dsh-session-guild/lib/shared/access
 */

import { common } from './common.js'

/**
 * Default ACL mode: owner 7, receiving group 5, other 0 (750).
 * @type {'750'}
 */
const ACCESS_DEFAULT = '750'

const MODE = /^[0-7]{3}$/u

/**
 * Normalize a three-digit octal ACL mode. Omitted values fall back to
 * {@link ACCESS_DEFAULT}.
 * @param {unknown} value - raw `access`.
 * @returns {string}
 */
function normalizeAccess(value) {
  if (value === undefined || value === null) return ACCESS_DEFAULT
  if (typeof value !== 'string') {
    throw new Error('access 必须是 3 位八进制模式（如 750）')
  }
  const text = value.trim()
  if (!MODE.test(text)) {
    throw new Error('access 必须是 3 位八进制模式（如 750）')
  }
  return text
}

/**
 * The ACL without a receiving group: the group digit is zeroed, owner/other keep
 * their values. Used by direct plugin-to-plugin commissions, which have no ACL group.
 * @param {string} access
 * @returns {string}
 */
function accessWithoutGroup(access) {
  return `${access[0]}0${access[2]}`
}

/**
 * Normalize an ACL group id, or undefined when omitted.
 * @param {unknown} value - raw `group`.
 * @returns {string | undefined}
 */
function normalizeGroup(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const group = value.trim()
  if (!common.isIdentifier(group)) {
    throw new Error(`group "${group}" 不是有效的 ACL 组 id（字母、数字、"."、"_"、"-"，最长 64 个字符）`)
  }
  return group
}

/** Public helpers and constants for this module. */
export const access = Object.freeze({
  ACCESS_DEFAULT,
  normalizeAccess,
  accessWithoutGroup,
  normalizeGroup,
})
