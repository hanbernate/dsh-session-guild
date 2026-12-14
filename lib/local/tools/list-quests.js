/**
 * Local implementation of `guild_list_quests`'s observation step: refresh the
 * cache from a live contractor Session and report the live archive/running
 * facts. Quest status is not changed here; `in_progress` stays independent of
 * the contractor being idle, archived, or interrupted.
 * @module dsh-session-guild/lib/local/tools/list-quests
 */

/**
 * @param {{ runtime: object, record: object }} deps
 * @returns {Promise<{ archived: boolean, running: boolean }>}
 */
export async function observeLocalQuest({ runtime, record }) {
  const { cache, sessions, observeContractor } = runtime
  // A live contractor's own log is the completion evidence when this client
  // did not see the report settle a job (restart, owner disposal).
  const live = await sessions.liveSession(record.contractorSessionId)
  if (live !== undefined) await cache.ensureContractor(live)
  const observed = await observeContractor(record.contractorSessionId)
  return { archived: observed.archived, running: observed.running }
}
