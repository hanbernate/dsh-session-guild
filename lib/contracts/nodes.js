/**
 * Node directory over implementation-owned node registries.
 *
 * The directory does not own node configuration and does not resolve workspace
 * targets: each implementation's own node set does that. It only lets the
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

  function implementationOfNode(node) {
    return node?.kind === 'server' ? 'server' : 'p2p'
  }

  function providerOfNode(node) {
    const kind = implementationOfNode(node)
    const sets = providerSets()
    return sets.find(set => set.kind === kind && set.nodeSet.byId(node?.id) !== undefined)
      ?? sets.find(set => set.nodeSet.byId(node?.id) !== undefined)
  }

  function providerOfKind(kind) {
    return providerSets().find(set => set.kind === kind)
  }

  /** Configured nodes across every implementation, in registry order. */
  function configured() {
    return providerSets().flatMap(set => set.nodeSet.configured())
  }

  /** The node set an implementation owns, for its own file protocols. */
  function nodeSetOf(kind) {
    return providerOfKind(kind)?.nodeSet
  }

  function nodeOfRecord(record) {
    const nodeId = remoteHelper.nodeOf(record)
    let node
    for (const set of providerSets()) {
      if (nodeId === undefined) break
      node = set.nodeSet.byId(nodeId) ?? node
    }
    if (node === undefined) {
      throw new RemoteNodeError(
        `远端节点 "${String(nodeId ?? '?')}" 已不在本机 remote/guildServer 配置里；把该节点加回配置后可用 guild_collect 重新拉取`,
        { code: 'not-configured', peer: String(nodeId ?? '') },
      )
    }
    return node
  }

  async function reportWorkspaces(node) {
    return await providerOfNode(node)?.nodeSet.reportWorkspaces?.(node)
  }

  async function reconcile(node, items) {
    return await providerOfNode(node).nodeSet.reconcile(node, items)
  }

  /** The owning implementation's policy for applying a remote report status. */
  function statusPolicyOf(node) {
    return providerOfNode(node)?.nodeSet.statusPolicy
  }


  return Object.freeze({
    configured,
    nodeSetOf,
    implementationOfNode,
    nodeOfRecord,
    reportWorkspaces,
    reconcile,
    statusPolicyOf,
  })
}

export const nodes = Object.freeze({ createNodeDirectory })
