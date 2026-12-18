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
 * @param {{
 *   runtime: object,
 *   record: object,
 * }} deps
 * @returns {Promise<{ archived: boolean, running: boolean }>}
 */
async function observeServerCommission({ runtime, record }) {
  const current = runtime.cache?.get(record.id) ?? record
  const observed = remoteHelper.runtimeOf(current)
  const remote = remoteHelper.remoteOf(current)
  const link = remoteHelper.isClient(current) ? runtime.inbox?.stateOf(remote?.node) : undefined
  const note = link !== undefined && (link.state === 'offline' || link.state === 'unauthorized' || link.state === 'stopped')
    ? `远端节点「${remote?.nodeName ?? remote?.node}」链路 ${link.state}${link.error === undefined ? '' : `：${link.error}`}`
    : undefined
  const artifactNote = Array.isArray(current.artifacts) && current.artifacts.length > 0
    ? '报告中的交付产物位于远端机器上，文件未跨机传输'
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
