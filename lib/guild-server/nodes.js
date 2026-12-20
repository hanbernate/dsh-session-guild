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
 * @typedef {import('../../types/domain.js').AuthIdentity & {
 *   privateKey?: import('node:crypto').KeyObject,
 *   publicKey?: import('node:crypto').KeyObject,
 * }} SigningIdentity
 * @typedef {import('../../types/domain.js').CommissionRecord} CommissionRecord
 * @typedef {import('../../types/domain.js').NormalizedConfig} NormalizedConfig
 * @typedef {import('../../types/domain.js').NormalizedTarget} GuildServerTarget
 * @typedef {import('../../types/domain.js').WorkspaceDiscoveryRow} WorkspaceDiscoveryRow
 * @typedef {import('../../types/domain.js').NodeDiscoveryRow} NodeDiscoveryRow
 * @typedef {{
 *   list(): Array<{ id?: string, title?: string, path?: string, description?: string, descriptionUpdatedAt?: string }>,
 * }} WorkspacesService
 */

/**
 * @param {{
 *   settings: NormalizedConfig,
 *   workspaces: WorkspacesService,
 *   identity: SigningIdentity,
 * }} deps
 */
function createNodes({ settings, workspaces, identity }) {
  const list = Array.isArray(settings.guildServer) ? settings.guildServer : []
  /** @type {Map<string, GuildServerTarget>} */
  const index = new Map(list.map(node => [node.id, node]))
  const auth = authModule.outbound(identity)
  const kindLabel = constants.BUILTIN_IMPLEMENTATIONS.server.label

  /** @returns {GuildServerTarget[]} configured guild-server targets. */
  function configured() {
    return list
  }

  /**
   * @param {string} id - configured node id.
   * @returns {GuildServerTarget | undefined} target config.
   */
  function byId(id) {
    return index.get(String(id))
  }

  /**
   * @param {unknown} prefix - node id or name.
   * @returns {GuildServerTarget | undefined} target config.
   */
  function byPrefix(prefix) {
    const raw = String(prefix ?? '').trim()
    const direct = index.get(raw)
    if (direct !== undefined) return direct
    const lower = raw.toLowerCase()
    return list.find(node => node.name.toLowerCase() === lower)
  }

  /**
   * @param {CommissionRecord} record - commission record.
   * @returns {GuildServerTarget} the node that owns the record.
   */
  function nodeOfRecord(record) {
    const nodeId = remoteHelper.nodeOf(record)
    const node = nodeId === undefined ? undefined : byId(String(nodeId))
    if (node === undefined) {
      throw new RemoteNodeError(
        `远端节点 "${String(nodeId ?? '?')}" 已不在本机 remote/guildServer 配置里；把该节点加回配置后可用 guild_collect 重新拉取`,
        { code: 'not-configured', peer: String(nodeId ?? '') },
      )
    }
    return node
  }

  /**
   * @param {GuildServerTarget} node - guild-server implementation.
   * @param {{ group?: string }} [options] - optional group filter.
   * @returns {Promise<{ workspaces: WorkspaceDiscoveryRow[], nodes: NodeDiscoveryRow[] }>} listed workspaces.
   */
  async function listNodeWorkspaces(node, options = {}) {
    return await guildServerClient.listWorkspaces(node, auth(), options)
  }

  /**
   * @param {GuildServerTarget} node - guild-server implementation.
   * @param {string} key - workspace selector.
   * @returns {Promise<WorkspaceDiscoveryRow>} matched workspace.
   */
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
    if (matches.length === 1) return /** @type {WorkspaceDiscoveryRow} */ (matches[0])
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

  /**
   * @param {unknown} input - workspace selector.
   * @returns {Promise<{ peer: GuildServerTarget, workspace: WorkspaceDiscoveryRow }>} resolved target.
   */
  async function resolveTarget(input) {
    const raw = String(input ?? '').trim()
    if (raw === '') {
      /** @type {Array<{ node: GuildServerTarget, workspaces: WorkspaceDiscoveryRow[] }>} */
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

    /** @type {Array<{ node: GuildServerTarget, workspaces?: WorkspaceDiscoveryRow[] }>} */
    const listings = await Promise.all(list.map(async node => {
      try {
        return { node, workspaces: (await listNodeWorkspaces(node)).workspaces ?? [] }
      } catch {
        return { node }
      }
    }))
    /** @type {Array<{ peer: GuildServerTarget, workspace: WorkspaceDiscoveryRow }>} */
    const matches = []
    for (const listing of listings) {
      if (listing.workspaces === undefined) continue
      for (const workspace of protocol.matchWorkspaceCandidates(listing.workspaces, raw)) {
        matches.push({ peer: listing.node, workspace: /** @type {WorkspaceDiscoveryRow} */ (workspace) })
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

  /**
   * @param {GuildServerTarget} node - guild-server implementation.
   * @returns {Promise<{ count: number }>} registered workspace count.
   */
  async function reportWorkspaces(node) {
    /** @type {Array<{ id: string, title: string, description: string, descriptionUpdatedAt?: string }>} */
    let entries = []
    if (settings.receiver?.enabled === true) {
      const exposed = settings.receiver.allowedWorkspaces ?? []
      const byId = new Map(exposed.map(entry => [String(entry.id), entry]))
      /** @type {Array<{ id?: string, title?: string, path?: string, description?: string, descriptionUpdatedAt?: string }>} */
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
        .map(workspace => {
          const entry = byId.get(String(workspace.id))
          const description = typeof entry?.description === 'string' && entry.description !== ''
            ? entry.description
            : (typeof workspace.description === 'string' ? workspace.description : '')
          const updatedAt = typeof entry?.descriptionUpdatedAt === 'string' && entry.descriptionUpdatedAt !== ''
            ? entry.descriptionUpdatedAt
            : (typeof workspace.descriptionUpdatedAt === 'string' && workspace.descriptionUpdatedAt !== ''
              ? workspace.descriptionUpdatedAt
              : undefined)
          return {
            id: String(workspace.id),
            title: String(workspace.title ?? ''),
            description,
            ...(updatedAt === undefined ? {} : { descriptionUpdatedAt: updatedAt }),
          }
        })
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
