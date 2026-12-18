/**
 * Local implementation of `guild_list_commissions`'s observation step: refresh the
 * cache from a live agent Session and report the live archive/running
 * facts. Commission status is not changed here; `in_progress` stays independent of
 * the agent being idle, archived, or interrupted.
 * @module dsh-session-guild/lib/local/tools/list-commissions
 */

/**
 * @param {{ runtime: object, record: object }} deps
 * @returns {Promise<{ archived: boolean, running: boolean }>}
 */
async function observeLocalCommission({ runtime, record }) {
  const { cache, sessions, observeCommissionSession } = runtime
  // A live agent's own log is the completion evidence when this client
  // did not see the report settle a job (restart, owner disposal).
  const live = await sessions.liveSession(record.commissionSessionId)
  if (live !== undefined) await cache.ensureAgent(live)
  const observed = await observeCommissionSession(record.commissionSessionId)
  return { archived: observed.archived, running: observed.running }
}

export const listCommissions = Object.freeze({ observeLocalCommission })
