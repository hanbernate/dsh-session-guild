/**
 * Node directory over implementation-owned peer registries.
 *
 * The directory does not own node configuration and does not resolve workspace
 * targets: each implementation's own peer set does that. It only lets the
 * shared link/runtime layer ask the owning implementation about a node.
 * @module dsh-session-guild/lib/contracts/nodes
 */

import { RemoteNodeError } from '../shared/protocol.js'
import { remoteHelper } from '../shared/remote-helper.js'

/**
 * @param {{ runtime: object }} deps
 */
function createNodeDirectory({ runtime }) {
  /** Implementation-owned node sets, in registry order. */
  function providerSets() {
    return runtime.implementations?.nodeSets?.() ?? []
  }

  function implementationOfNode(peer) {
    return peer?.kind === 'server' ? 'server' : 'p2p'
  }

  function providerOfPeer(peer) {
    const kind = implementationOfNode(peer)
    const sets = providerSets()
    return sets.find(set => set.kind === kind && set.nodeSet.byId(peer?.id) !== undefined)
      ?? sets.find(set => set.nodeSet.byId(peer?.id) !== undefined)
  }

  function providerOfKind(kind) {
    return providerSets().find(set => set.kind === kind)
  }

  /** Configured peers across every implementation, in registry order. */
  function configured() {
    return providerSets().flatMap(set => set.nodeSet.configured())
  }

  /** The node set an implementation owns, for its own file protocols. */
  function nodeSetOf(kind) {
    return providerOfKind(kind)?.nodeSet
  }

  function nodeOfRecord(record) {
    const peerId = remoteHelper.nodeOf(record)
    let peer
    for (const set of providerSets()) {
      if (peerId === undefined) break
      peer = set.nodeSet.byId(peerId) ?? peer
    }
    if (peer === undefined) {
      throw new RemoteNodeError(
        `远端节点 "${String(peerId ?? '?')}" 已不在本机 remote/guildServer 配置里；把该节点加回配置后可用 guild_collect 重新拉取`,
        { code: 'not-configured', peer: String(peerId ?? '') },
      )
    }
    return peer
  }

  async function reportWorkspaces(peer) {
    return await providerOfPeer(peer)?.nodeSet.reportWorkspaces?.(peer)
  }

  async function status(peer, record) {
    return await providerOfPeer(peer).nodeSet.status(peer, record)
  }

  async function reconcile(peer, items) {
    return await providerOfPeer(peer).nodeSet.reconcile(peer, items)
  }

  async function cancel(record) {
    const peer = nodeOfRecord(record)
    if (implementationOfNode(peer) === 'server') return undefined
    const provider = providerOfPeer(peer)
    if (typeof provider?.nodeSet.cancel !== 'function') return undefined
    return await provider.nodeSet.cancel(peer, record)
  }

  return Object.freeze({
    configured,
    nodeSetOf,
    implementationOfNode,
    nodeOfRecord,
    reportWorkspaces,
    status,
    reconcile,
    cancel,
  })
}

export const nodes = Object.freeze({ createNodeDirectory })
