/**
 * guild-server implementation of the `guild_list_quests` observation step.
 *
 * A guild-server quest has no local contractor Session, so archived/running
 * are the last facts the link/status pass recorded in `remoteRuntime`. The
 * observation never changes quest state; `guild_collect` is what refreshes it.
 * @module dsh-session-guild/lib/guild-server/tools/list-quests
 */

/**
 * @param {{
 *   runtime: object,
 *   record: object,
 * }} deps
 * @returns {Promise<{ archived: boolean, running: boolean }>}
 */
export async function observeServerQuest({ runtime, record }) {
  const current = runtime.cache?.get(record.id) ?? record
  return {
    archived: current?.remoteRuntime?.archived === true,
    running: current?.remoteRuntime?.running === true,
  }
}
