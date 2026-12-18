/**
 * guild-server implementation of the `guild_list_commissions` observation step.
 *
 * A guild-server commission has no local agent Session, so archived/running
 * are the last facts the link/status pass recorded in `remoteRuntime`. The
 * observation never changes commission state; `guild_collect` is what refreshes it.
 * @module dsh-session-guild/lib/guild-server/tools/list-commissions
 */

/**
 * @param {{
 *   runtime: object,
 *   record: object,
 * }} deps
 * @returns {Promise<{ archived: boolean, running: boolean }>}
 */
async function observeServerCommission({ runtime, record }) {
  const current = runtime.cache?.get(record.id) ?? record
  return {
    archived: current?.remoteRuntime?.archived === true,
    running: current?.remoteRuntime?.running === true,
  }
}

export const listCommissions = Object.freeze({ observeServerCommission })
