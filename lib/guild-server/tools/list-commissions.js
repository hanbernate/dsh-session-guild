/**
 * guild-server implementation of the `guild_list_commissions` observation step.
 *
 * A guild-server commission has no local agent Session, so archived/running
 * are the last facts the link/status pass recorded in the implementation's extra. The
 * observation never changes commission state; `guild_collect` is what refreshes it.
 * @module dsh-session-guild/lib/guild-server/tools/list-commissions
 */

import { remoteHelper } from '../../shared/remote-helper.js'

/**
 * @typedef {import('../../../types/domain.js').CommissionRecord} CommissionRecord
 * @typedef {import('../../../types/domain.js').GuildRuntime} GuildRuntime
 * @typedef {import('../../../types/domain.js').ObserveResult} ObserveResult
 * @typedef {{ state: string, error?: string }} LinkState
 * @typedef {GuildRuntime & {
 *   cache: import('../../runtime/cache.js').CommissionCache,
 *   inbox?: {
 *     stateOf(nodeId: unknown): LinkState | undefined,
 *   },
 * }} LocalRuntime
 */

/**
 * @param {{
 *   runtime: GuildRuntime,
 *   record: CommissionRecord,
 * }} deps
 * @returns {Promise<ObserveResult>}
 */
async function observeServerCommission({ runtime, record }) {
  const { cache, inbox } = /** @type {LocalRuntime} */ (runtime)
  const current = cache?.get(record.id) ?? record
  const observed = remoteHelper.runtimeOf(current)
  const remote = remoteHelper.remoteOf(current)
  const link = remoteHelper.isClient(current) ? inbox?.stateOf(remote?.node) : undefined
  const note = link !== undefined && (link.state === 'offline' || link.state === 'unauthorized' || link.state === 'stopped')
    ? `远端节点「${remote?.nodeName ?? remote?.node}」链路 ${link.state}${link.error === undefined ? '' : `：${link.error}`}`
    : undefined
  const artifactNote = Array.isArray(current.artifacts) && current.artifacts.length > 0
    && !(Array.isArray(current.files) && current.files.length > 0)
    ? '报告中的产物只有文件引用，文件本体尚未取回'
    : undefined
  return {
    archived: observed.archived === true,
    running: observed.running === true,
    ...(note === undefined && artifactNote === undefined
      ? {}
      : { notes: [note, artifactNote].filter(value => value !== undefined) }),
  }
}

export const listCommissions = Object.freeze({ observeServerCommission })
