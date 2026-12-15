/**
 * `guild_list_commissions` observation for a direct plugin↔plugin commission.
 *
 * A remote agent has no local Session, so its link state and the last
 * status observation are the live facts. This module only reports what the
 * cache already knows: it never opens a connection and never changes commission
 * state (the link state note belongs to the entry tool).
 * @module dsh-session-guild/lib/remote/tools/list-commissions
 */

/**
 * @param {{ runtime: object, record: object }} deps
 * @returns {{ archived: boolean, running: boolean }} live observation.
 */
export async function observeRemoteQuest({ runtime, record }) {
  return {
    archived: record?.remoteRuntime?.archived === true,
    running: record?.remoteRuntime?.running === true,
  }
}
