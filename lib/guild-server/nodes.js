/**
 * The Guild Server implementation's own node registry.
 *
 * It owns only `guildServer[]`: node ids, outbound auth, guild-api operations
 * and workspace target resolution. Direct peers are maintained by
 * `lib/p2p/peers.js`; this registry is attached to the server implementation,
 * never to `runtime`.
 * @module dsh-session-guild/lib/guild-server/nodes
 */

import { client } from '../shared/client.js'
import { protocol, RemoteNodeError } from '../shared/protocol.js'
import { remoteHelper } from '../shared/remote-helper.js'
import { auth as authModule } from '../runtime/auth.js'
import { constants } from '../contracts/constants.js'
import { guildServerClient } from './client.js'
import { guildServerStatus } from './status.js'
import { common } from '../shared/common.js'

/**
 * @param {{ settings: object, workspaces: object, identity: object }} deps
 */
function createNodes({ settings, workspaces, identity }) {
  const list = Array.isArray(settings.guildServer) ? settings.guildServer : []
  const index = new Map(list.map(node => [node.id, node]))
  const auth = authModule.outbound(identity)
  const kindLabel = constants.BUILTIN_IMPLEMENTATIONS.server.label

  function configured() {
    return list
  }

  function byId(id) {
    return index.get(String(id))
  }

  function byPrefix(prefix) {
    const raw = String(prefix ?? '').trim()
    const direct = index.get(raw)
    if (direct !== undefined) return direct
    const lower = raw.toLowerCase()
    return list.find(node => node.name.toLowerCase() === lower)
  }

  function nodeOfRecord(record) {
    const nodeId = remoteHelper.nodeOf(record)
    const node = nodeId === undefined ? undefined : byId(nodeId)
    if (node === undefined) {
      throw new RemoteNodeError(
        `远端节点 "${String(nodeId ?? '?')}" 已不在本机 remote/guildServer 配置里；把该节点加回配置后可用 guild_collect 重新拉取`,
        { code: 'not-configured', peer: String(nodeId ?? '') },
      )
    }
    return node
  }

  async function listNodeWorkspaces(node, options = {}) {
    return await guildServerClient.listWorkspaces(node, auth(), options)
  }

  async function matchRemote(node, key) {
    let listed
    try {
      listed = await listNodeWorkspaces(node)
    } catch (error) {
      if (error instanceof RemoteNodeError) throw error
      throw new RemoteNodeError(`无法读取${client.nodeLabel(node)}的工作区：${common.errorText(error)}`, {
        code: 'unreachable',
        peer: node.id,
        url: node.url,
        cause: error,
      })
    }
    const matches = protocol.matchWorkspaceCandidates(listed.workspaces, key)
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) {
      throw new Error(
        `工作区 "${String(key)}" 在${client.nodeLabel(node)}上匹配到多个候选：`
        + `${matches.map(workspace => candidateRef(node.id, workspace)).join(', ')}；`
        + `请使用带配置节点前缀的节点限定路由键（如 ${candidateRef(node.id, matches[0])}）`,
      )
    }
    const available = listed.workspaces.map(workspace => candidateRef(node.id, workspace)).join(', ')
    throw new Error(`在${client.nodeLabel(node)}上找不到工作区 "${String(key)}"；可用工作区：${available || '（无）'}`)
  }

  /**
   * Public candidate ref for one remote workspace. A guild-server node may expose
   * several internal nodes; the routing key keeps that internal node prefix so two
   * workspaces with the same workspace id stay selectable.
   * @param {string} nodeId - configured guildServer id.
   * @param {{ id?: unknown, routingId?: unknown }} workspace - listed workspace.
   * @returns {string} candidate ref.
   */
  function candidateRef(nodeId, workspace) {
    const routingId = typeof workspace.routingId === 'string' && workspace.routingId !== ''
      ? workspace.routingId
      : String(workspace.id)
    return `${nodeId}/${routingId}`
  }

  async function resolveTarget(input) {
    const raw = String(input ?? '').trim()
    if (raw === '') {
      const listings = await Promise.all(list.map(async node => {
        try {
          return { node, workspaces: (await listNodeWorkspaces(node)).workspaces ?? [] }
        } catch {
          return { node, workspaces: [] }
        }
      }))
      const refs = listings.flatMap(listing =>
        listing.workspaces.map(workspace => candidateRef(listing.node.id, workspace)))
      throw new Error(`必须指定 workspace；${kindLabel} 可用工作区：${refs.join(', ') || '（无）'}`)
    }

    const slash = raw.indexOf('/')
    if (slash > 0) {
      const node = byPrefix(raw.slice(0, slash))
      if (node !== undefined) {
        return { peer: node, workspace: await matchRemote(node, raw.slice(slash + 1)) }
      }
    }

    const listings = await Promise.all(list.map(async node => {
      try {
        return { node, workspaces: (await listNodeWorkspaces(node)).workspaces ?? [] }
      } catch {
        return { node }
      }
    }))
    const matches = []
    for (const listing of listings) {
      if (listing.workspaces === undefined) continue
      for (const workspace of protocol.matchWorkspaceCandidates(listing.workspaces, raw)) {
        matches.push({ peer: listing.node, workspace })
      }
    }
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) {
      throw new Error(
        `工作区 "${raw}" 匹配到多个候选：`
        + `${matches.map(match => candidateRef(match.peer.id, match.workspace)).join(', ')}；`
        + '请使用带节点前缀的节点限定路由键',
      )
    }
    const offline = listings
      .filter(listing => listing.workspaces === undefined)
      .map(listing => listing.node.id)
    const refs = listings
      .filter(listing => listing.workspaces !== undefined)
      .flatMap(listing =>
        listing.workspaces.map(workspace => candidateRef(listing.node.id, workspace)))
    throw new Error(
      `未知工作区 "${raw}"`
      + (refs.length > 0 ? `；${kindLabel}：${refs.join(', ')}` : '')
      + (offline.length > 0 ? `；离线节点：${offline.join('、')}` : ''),
    )
  }

  async function reportWorkspaces(node) {
    let entries = []
    if (settings.receiver?.enabled === true) {
      const exposed = settings.receiver.allowedWorkspaces ?? []
      const byId = new Map(exposed.map(entry => [String(entry.id), entry]))
      let listed = []
      try {
        listed = workspaces.list()
      } catch {
        // A deployment without a workspace registry can still initiate commissions;
        // it just has nothing to expose.
        listed = []
      }
      entries = listed
        .filter(workspace => exposed.length === 0 || byId.has(String(workspace.id)))
        .slice(0, 500)
        .map(workspace => ({
          id: String(workspace.id),
          title: String(workspace.title ?? ''),
          description: byId.get(String(workspace.id))?.description ?? '',
        }))
    }
    return await guildServerClient.registerWorkspaces(node, entries, auth())
  }

  return Object.freeze({
    configured,
    byId,
    nodeOfRecord,
    auth,
    resolveTarget,
    reconcile: (node, items) => guildServerClient.reconcile(node, items, auth()),
    reportWorkspaces,
    statusPolicy: guildServerStatus,
  })
}

export const nodes = Object.freeze({ createNodes })
