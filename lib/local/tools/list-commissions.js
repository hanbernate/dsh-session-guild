/**
 * Local implementation of `guild_list_commissions`'s observation step: refresh the
 * cache from a live agent Session and report the live archive/running
 * facts. Commission status is not changed here; `in_progress` stays independent of
 * the agent being idle, archived, or interrupted.
 * @module dsh-session-guild/lib/local/tools/list-commissions
 */

import { common } from '../../shared/common.js'

/**
 * Read-only observation of one local commissionSession. A failed host read
 * degrades to a note (with archived/running left unknown) rather than failing
 * the whole list query.
 * @param {{ runtime: object, record: object }} deps
 * @returns {Promise<{ archived?: boolean, running?: boolean, notes?: string[] }>}
 */
async function observeLocalCommission({ runtime, record }) {
  const { cache, sessions, observeCommissionSession } = runtime
  try {
    // A live agent's own log is the completion evidence when this client
    // did not see the report settle a job (restart, owner disposal).
    const live = await sessions.liveSession(record.commissionSessionId)
    if (live !== undefined) await cache.ensureAgent(live)
    const observed = await observeCommissionSession(record.commissionSessionId)
    return { archived: observed.archived, running: observed.running }
  } catch (error) {
    return { notes: [`无法观察 commissionSession 状态：${common.errorText(error)}`] }
  }
}

export const listCommissions = Object.freeze({ observeLocalCommission })
