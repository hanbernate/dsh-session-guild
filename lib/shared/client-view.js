/**
 * QuestClient-facing projection helpers shared by the client-side commission tools
 * (`guild_publish_commission`, `guild_append`).
 *
 * Each implementation returns its own rich internal result and projects it
 * into the fields a commissionClient can act on. Fields that exist only for some
 * implementations are grouped under `extra` instead of widening the common
 * shape. The implementation decides whether its `sandboxPermission` is a
 * granted value; a guild-server result reports only the request hint, so it
 * excludes that field when building `extra`.
 * @module dsh-session-guild/lib/shared/client-view
 */

/**
 * File metadata the commissionClient needs to confirm what was attached. Transfer
 * digests stay in the durable record.
 * @param {unknown} files - internal file metadata.
 * @returns {Array<{ name: string, bytes?: number }> | undefined} public files.
 */
export function publicFiles(files) {
  if (!Array.isArray(files)) return undefined
  const result = []
  for (const file of files) {
    if (file === null || typeof file !== 'object') continue
    const name = typeof file.name === 'string' ? file.name.trim() : ''
    if (name === '') continue
    result.push({
      name,
      ...(Number.isSafeInteger(file.bytes) && file.bytes >= 0 ? { bytes: file.bytes } : {}),
    })
  }
  return result.length === 0 ? undefined : result
}

/**
 * The target-specific fields of one internal result, or undefined when none.
 * Each implementation passes the sandbox-permission option that matches what
 * its result means: the built-in guild-server implementation reports only the
 * request hint, so it sets `sandboxPermission: false`.
 * @param {object} value - internal result returned by an implementation.
 * @param {{ sandboxPermission?: boolean }} [options]
 * @returns {{
 *   sandboxPermission?: string,
 *   group?: string,
 *   access?: { owner: string, group: string, other: string },
 *   selection?: { provider: string, model: string, reasoningEffort?: string },
 * } | undefined} extra, or undefined when every field is absent.
 */
export function extraFields(value, { sandboxPermission: includeSandboxPermission = true } = {}) {
  const sandboxPermission = includeSandboxPermission
    && typeof value?.sandboxPermission === 'string'
    && value.sandboxPermission !== ''
    ? value.sandboxPermission
    : undefined
  const extra = {
    ...(sandboxPermission === undefined ? {} : { sandboxPermission }),
    ...(value?.group === undefined ? {} : { group: value.group }),
    ...(value?.access === undefined ? {} : { access: value.access }),
    ...(value?.selection === undefined ? {} : { selection: value.selection }),
  }
  return Object.keys(extra).length === 0 ? undefined : extra
}
