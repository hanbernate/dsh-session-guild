/**
 * The direct plugin↔plugin implementation's own peer registry.
 *
 * It owns only `remote[]`: peer ids, outbound auth, direct routes and
 * workspace target resolution. Guild Server nodes are maintained by
 * `lib/guild-server/nodes.js`; this registry is attached to the p2p
 * implementation, never to `runtime`.
 * @module dsh-session-guild/lib/p2p/peers
 */

import { client } from '../shared/client.js'
import { protocol, RemoteNodeError } from '../shared/protocol.js'
import { remoteHelper } from '../shared/remote-helper.js'
import { auth as authModule } from '../runtime/auth.js'
import { constants } from '../contracts/constants.js'
import { routes } from './routes.js'
import { p2pStatus } from './status.js'
import { common } from '../shared/common.js'

/**
 * One normalized direct-p2p target from `remote[]`.
 * @typedef {import('../../types/domain.js').RemoteNode & {
 *   id: string,
 *   name: string,
 *   url?: string,
 *   path?: string,
 *   paths?: Record<string, string>,
 *   pollIntervalMs?: number,
 *   timeoutMs?: number,
 *   autoConnect?: boolean,
 *   insecure?: boolean,
 *   caFile?: string,
 * }} PeerConfig
 * @typedef {{
 *   configured(): PeerConfig[],
 *   byId(id: unknown): PeerConfig | undefined,
 *   peerOfRecord(record: import('../../types/domain.js').CommissionRecord): PeerConfig,
 *   auth(): import('../../types/domain.js').AuthIdentity,
 *   resolveTarget(input: unknown): Promise<{ peer: PeerConfig, workspace: Record<string, unknown> }>,
 *   reconcile(peer: PeerConfig, items: unknown[]): Promise<unknown>,
 *   statusPolicy: import('../shared/status-policy.js').StatusPolicy,
 * }} P2PPeers
 * @typedef {import('../../types/domain.js').AuthIdentity & {
 *   privateKey?: import('node:crypto').KeyObject,
 *   publicKey?: import('node:crypto').KeyObject,
 * }} SigningIdentity
 */

/**
 * @param {{ settings: { remote?: unknown }, identity: SigningIdentity }} deps
 * @returns {P2PPeers}
 */
function createPeers({ settings, identity }) {
  /** @type {PeerConfig[]} */
  const list = Array.isArray(settings.remote) ? settings.remote : []
  const index = new Map(list.map(peer => [peer.id, peer]))
  const auth = /** @type {() => import('../../types/domain.js').AuthIdentity} */ (authModule.outbound(identity))
  const kindLabel = constants.BUILTIN_IMPLEMENTATIONS.p2p.label

  function configured() {
    return list
  }

  /**
   * @param {unknown} id
   * @returns {PeerConfig | undefined}
   */
  function byId(id) {
    return index.get(String(id))
  }

  /**
   * @param {unknown} prefix
   * @returns {PeerConfig | undefined}
   */
  function byPrefix(prefix) {
    const raw = String(prefix ?? '').trim()
    const direct = index.get(raw)
    if (direct !== undefined) return direct
    const lower = raw.toLowerCase()
    return list.find(peer => peer.name.toLowerCase() === lower)
  }

  /**
   * One configured peer for a remote commission record.
   * @param {import('../../types/domain.js').CommissionRecord} record
   * @returns {PeerConfig}
   */
  function peerOfRecord(record) {
    const peerId = remoteHelper.nodeOf(record)
    const peer = peerId === undefined ? undefined : byId(peerId)
    if (peer === undefined) {
      throw new RemoteNodeError(
        `远端节点 "${String(peerId ?? '?')}" 已不在本机 remote/guildServer 配置里；把该节点加回配置后可用 guild_collect 重新拉取`,
        { code: 'not-configured', peer: String(peerId ?? '') },
      )
    }
    return peer
  }

  /**
   * @param {PeerConfig} peer
   * @returns {Promise<{ workspaces: object[], nodes: object[] }>}
   */
  async function listPeerWorkspaces(peer) {
    return await routes.listWorkspaces(peer, auth())
  }

  /**
   * @param {PeerConfig} peer
   * @param {unknown} key
   * @returns {Promise<Record<string, unknown>>}
   */
  async function matchRemote(peer, key) {
    let listed
    try {
      listed = await listPeerWorkspaces(peer)
    } catch (error) {
      if (error instanceof RemoteNodeError) throw error
      throw new RemoteNodeError(`无法读取${client.nodeLabel(peer)}的工作区：${common.errorText(error)}`, {
        code: 'unreachable',
        peer: peer.id,
        url: peer.url,
        cause: error,
      })
    }
    const hit = protocol.matchWorkspaceIn(listed.workspaces, key)
    if (hit !== undefined) return hit
    const available = listed.workspaces.map(workspace => `${peer.id}/${workspace.id}`).join(', ')
    throw new Error(`在${client.nodeLabel(peer)}上找不到工作区 "${String(key)}"；可用工作区：${available || '（无）'}`)
  }

  /**
   * Resolve a target using only this implementation's own configured peers.
   * @param {unknown} input
   * @returns {Promise<{ peer: PeerConfig, workspace: Record<string, unknown> }>}
   */
  async function resolveTarget(input) {
    const raw = String(input ?? '').trim()
    if (raw === '') {
      const listings = await Promise.all(list.map(async peer => {
        try {
          return { peer, workspaces: (await listPeerWorkspaces(peer)).workspaces ?? [] }
        } catch {
          return { peer, workspaces: [] }
        }
      }))
      const refs = listings.flatMap(listing => listing.workspaces.map(workspace => `${listing.peer.id}/${workspace.id}`))
      throw new Error(`必须指定 workspace；${kindLabel} 可用工作区：${refs.join(', ') || '（无）'}`)
    }

    const slash = raw.indexOf('/')
    if (slash > 0) {
      const peer = byPrefix(raw.slice(0, slash))
      if (peer !== undefined) {
        return { peer, workspace: await matchRemote(peer, raw.slice(slash + 1)) }
      }
    }

    const listings = await Promise.all(list.map(async peer => {
      try {
        return { peer, workspaces: (await listPeerWorkspaces(peer)).workspaces ?? [] }
      } catch {
        return { peer }
      }
    }))
    const matches = []
    for (const listing of listings) {
      if (listing.workspaces === undefined) continue
      const workspace = protocol.matchWorkspaceIn(listing.workspaces, raw)
      if (workspace !== undefined) matches.push({ peer: listing.peer, workspace })
    }
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) {
      throw new Error(
        `工作区 "${raw}" 存在于多个节点：${matches.map(match => `${match.peer.id}/${match.workspace.id}`).join(', ')}；`
        + '请使用带节点前缀的名称',
      )
    }
    const offline = listings
      .filter(listing => listing.workspaces === undefined)
      .map(listing => listing.peer.id)
    const refs = listings
      .filter(listing => listing.workspaces !== undefined)
      .flatMap(listing => listing.workspaces.map(workspace => `${listing.peer.id}/${workspace.id}`))
    throw new Error(
      `未知工作区 "${raw}"`
      + (refs.length > 0 ? `；${kindLabel}：${refs.join(', ')}` : '')
      + (offline.length > 0 ? `；离线节点：${offline.join('、')}` : ''),
    )
  }

  return Object.freeze({
    configured,
    byId,
    peerOfRecord,
    auth,
    resolveTarget,
    reconcile: (peer, items) => routes.reconcile(peer, items, auth()),
    statusPolicy: p2pStatus,
  })
}

export const peers = Object.freeze({ createPeers })
