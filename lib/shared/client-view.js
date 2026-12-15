/**
 * QuestClient-facing projection helpers shared by the client-side commission tools
 * (`guild_publish_commission`, `guild_append`).
 *
 * An implementation returns its own rich result; the entry tool projects it
 * into the fields a questClient can act on. Fields that exist only for some
 * implementations are grouped under `extra` instead of widening the common
 * shape.
 * A guild-server result's `sandboxPermission` is the request hint, never the
 * granted value, so `extraFields` keeps it out of the `extra` group.
 * @module dsh-session-guild/lib/shared/client-view
 */

/**
 * File metadata the questClient needs to confirm what was attached. Transfer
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
 *
 * A guild-server wire cannot report the granted sandbox preset, so its
 * `sandboxPermission` (a request hint, possibly '') never reaches `extra`;
 * the other three fields pass through as the target returned them.
 * @param {object} value - internal result with `implementation` stamped.
 * @returns {{
 *   sandboxPermission?: string,
 *   group?: string,
 *   access?: { owner: string, group: string, other: string },
 *   selection?: { provider: string, model: string, reasoningEffort?: string },
 * } | undefined} extra, or undefined when every field is absent.
 */
export function extraFields(value) {
  const sandboxPermission = typeof value?.sandboxPermission === 'string'
    && value.sandboxPermission !== ''
    && value?.implementation !== 'server'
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
