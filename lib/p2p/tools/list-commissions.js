/**
 * `guild_list_commissions` observation for a direct plugin↔plugin commission.
 *
 * A remote agent has no local Session, so its link state and the last
 * status observation are the live facts. This module only reports what the
 * cache already knows: it never opens a connection and never changes commission
 * state.
 * @module dsh-session-guild/lib/p2p/tools/list-commissions
 */

import { remoteHelper } from '../../shared/remote-helper.js'

/**
 * @typedef {import('../../../types/domain.js').GuildRuntime} ObserveRuntime
 */

/**
 * @param {{ runtime: ObserveRuntime, record: import('../../../types/domain.js').CommissionRecord }} deps
 * @returns {Promise<import('../../../types/domain.js').ObserveResult>} live observation.
 */
async function observeP2PCommission({ runtime, record }) {
  const observed = remoteHelper.runtimeOf(record)
  const remote = remoteHelper.remoteOf(record)
  const inbox = /** @type {{
   *   stateOf?: (nodeId: unknown) => import('../poller.js').PollerState | undefined,
   * } | undefined} */ (runtime.inbox)
  const link = remoteHelper.isClient(record) ? inbox?.stateOf(remote?.node) : undefined
  const note = link !== undefined && (link.state === 'offline' || link.state === 'unauthorized' || link.state === 'stopped')
    ? `远端节点「${remote?.nodeName ?? remote?.node}」链路 ${link.state}${link.error === undefined ? '' : `：${link.error}`}`
    : undefined
  const artifactNote = Array.isArray(record.artifacts) && record.artifacts.length > 0
    && !(Array.isArray(record.files) && record.files.length > 0)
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

export const listCommissions = Object.freeze({ observeP2PCommission })
