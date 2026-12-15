/**
 * Target registry shared by the three tool implementations.
 *
 * A configured target is either `remote[]` (direct plugin↔plugin) or
 * `guildServer[]` (the guild-api hub). This module owns only identity,
 * workspace resolution and record lookup; it does not know any route or
 * response shape. Target implementations live under `lib/remote/` and
 * `lib/guild-server/`, and the entry tools dispatch on the returned `kind`
 * (or on the explicit `target` tool parameter, mapped and validated here).
 *
 * @module dsh-session-guild/lib/shared/peers
 */

import { matchWorkspaceIn, RemoteNodeError } from './protocol.js'
import { downloadBlobToFile } from './client.js'
import { directTarget } from '../remote/routes.js'
import { guildServerTarget } from '../guild-server/client.js'

/** Target labels accepted by the tool `target` parameter. */
export const TARGET_LABELS = Object.freeze(['local', 'remote', 'guild-server'])

/** Model-facing `target` parameter shared by every Guild tool schema. */
export const TARGET_FIELD = Object.freeze({
  type: 'string',
  enum: [...TARGET_LABELS],
  default: 'local',
  description:
    'Which module should handle this request: `local` (default: a workspace of this node), `remote` (a direct '
    + 'plugin↔plugin peer) or `guild-server` (the hub). A remote or guild-server request must name its target; '
    + 'the default never routes off this node.',
})

/** Map a tool `target` label to the internal target kind. */
export function targetKindFromLabel(label) {
  if (label === 'guild-server') return 'server'
  if (label === 'local' || label === 'remote') return label
  return undefined
}

/** The tool label for an internal target kind. */
export function targetLabelOf(kind) {
  return kind === 'server' ? 'guild-server' : kind
}

/**
 * Parse the tool `target` argument.
 * @param {unknown} value - raw tool argument.
 * @returns {'local' | 'remote' | 'server'} internal kind; `local` when omitted.
 */
export function targetKindArg(value) {
  // The parameter default is `local`: omitting it never routes off this node.
  if (value === undefined) return 'local'
  const kind = targetKindFromLabel(value)
  if (kind === undefined) {
    throw new Error(`unknown target "${String(value)}"; use one of: ${TARGET_LABELS.join(', ')}`)
  }
  return kind
}

/** @param {{ settings: object, workspaces: object, identity: object }} deps */
export function createPeers({ settings, workspaces, identity }) {
  const remote = Array.isArray(settings.remote) ? settings.remote : []
  const servers = Array.isArray(settings.guildServer) ? settings.guildServer : []
  const list = [...remote, ...servers]
  const index = new Map(list.map(peer => [peer.id, peer]))
  const outboundAuth = () => identity

  /** `'remote'` for a direct plugin peer, `'server'` for a guild-api target. */
  function targetKindOf(peer) {
    return peer?.kind === 'server' ? 'server' : 'remote'
  }

  /** The target client for one configured peer. */
  function targetOf(peer) {
    return targetKindOf(peer) === 'server' ? guildServerTarget : directTarget
  }

  /** Configured peers, in config order. */
  function configured() {
    return list
  }

  /** Configured peers of one kind, in config order. */
  function peersOfKind(kind) {
    return list.filter(peer => targetKindOf(peer) === kind)
  }

  /** One peer by id. */
  function byId(id) {
    return index.get(String(id))
  }

  /** A peer named by id or display name (the prefix of a qualified ref). */
  function byPrefix(prefix) {
    const raw = String(prefix ?? '').trim()
    const direct = index.get(raw)
    if (direct !== undefined) return direct
    const lower = raw.toLowerCase()
    return list.find(peer => peer.name.toLowerCase() === lower)
  }

  /** The label used in model-facing errors. */
  function label(peer) {
    return `远端节点「${peer.name}」(${peer.id})`
  }

  /**
   * One peer's workspace list, in its own target's dialect.
   * @param {object} peer - target peer.
   * @param {{ group?: string }} [options] - guild-server node-group filter;
   *   direct peers ignore it.
   * @returns {Promise<{ workspaces: object[], nodes: object[] }>}
   */
  async function listPeerWorkspaces(peer, options = {}) {
    return await targetOf(peer).listWorkspaces(peer, outboundAuth(), options)
  }

  /** One workspace on one peer, or an error that lists what the peer exposes. */
  async function matchRemote(peer, key) {
    let listed
    try {
      listed = await listPeerWorkspaces(peer)
    } catch (error) {
      if (error instanceof RemoteNodeError) throw error
      throw new RemoteNodeError(`无法读取${label(peer)}的工作区：${String(error?.message ?? error)}`, {
        code: 'unreachable',
        peer: peer.id,
        url: peer.url,
        cause: error,
      })
    }
    const hit = matchWorkspaceIn(listed.workspaces, key)
    if (hit !== undefined) return hit
    const available = listed.workspaces.map(workspace => `${peer.id}/${workspace.id}`).join(', ')
    throw new Error(`unknown workspace "${String(key)}" on ${label(peer)}; available: ${available || '(none)'}`)
  }

  /**
   * Peer workspace listings, failures included, for resolution error text.
   * @param {'remote' | 'server'} [kind] - restrict to one target kind.
   */
  async function peerListings(kind) {
    const targets = kind === undefined ? list : peersOfKind(kind)
    return await Promise.all(targets.map(async peer => {
      try {
        return { peer, ...(await listPeerWorkspaces(peer)) }
      } catch (error) {
        return { peer, error }
      }
    }))
  }

  /**
   * Resolve a `workspace` tool argument to a local, remote or guild-server
   * target. A `peer/workspaceId` ref resolves on that peer; a bare name tries
   * the local registry first, then a unique match across peers.
   * @param {unknown} input - workspace id/title/path, or `peer/workspace`.
   * @param {{ kind?: 'local' | 'remote' | 'server' }} [options] - restrict resolution to one target kind.
   * @returns {Promise<
   *   { kind: 'local', workspace: object }
   *   | { kind: 'remote' | 'server', peer: object, workspace: object }
   * >}
   */
  async function resolveTarget(input, { kind } = {}) {
    const raw = String(input ?? '').trim()
    if (raw === '') {
      const listings = await peerListings()
      const refs = listings
        .filter(listing => listing.workspaces !== undefined)
        .flatMap(listing => listing.workspaces.map(workspace => `${listing.peer.id}/${workspace.id}`))
      throw new Error(
        `workspace is required; available workspaces: ${workspaces.descriptors()}`
        + (refs.length > 0 ? `; remote: ${refs.join(', ')}` : ''),
      )
    }

    const slash = raw.indexOf('/')
    if (slash > 0) {
      const peer = byPrefix(raw.slice(0, slash))
      if (peer !== undefined) {
        if (kind === 'local') {
          throw new Error(
            `workspace "${raw}" names a peer target; pass target "${targetLabelOf(targetKindOf(peer))}" instead of the default "local"`,
          )
        }
        if (kind !== undefined && targetKindOf(peer) !== kind) {
          throw new Error(
            `workspace "${raw}" belongs to a ${targetLabelOf(targetKindOf(peer))} target; pass target "${targetLabelOf(targetKindOf(peer))}"`,
          )
        }
        const workspace = await matchRemote(peer, raw.slice(slash + 1))
        return { kind: targetKindOf(peer), peer, workspace }
      }
    }

    let local
    let localError
    if (kind === undefined || kind === 'local') {
      try {
        local = await workspaces.findWorkspace(raw)
      } catch (error) {
        // A headless/remote-only publisher may compose no local registry.
        localError = error
      }
      if (local !== undefined) return { kind: 'local', workspace: local }
    }

    if (kind === 'local') {
      let localDescription
      try {
        localDescription = workspaces.descriptors()
      } catch (error) {
        localDescription = String(localError?.message ?? error)
      }
      throw new Error(`unknown local workspace "${raw}"; available local workspaces: ${localDescription}`)
    }

    const listings = await peerListings(kind)
    const matches = []
    for (const listing of listings) {
      if (listing.workspaces === undefined) continue
      const workspace = matchWorkspaceIn(listing.workspaces, raw)
      if (workspace !== undefined) matches.push({ peer: listing.peer, workspace })
    }
    if (matches.length === 1) return { kind: targetKindOf(matches[0].peer), ...matches[0] }
    if (matches.length > 1) {
      throw new Error(
        `workspace "${raw}" exists on several peers: ${matches.map(match => `${match.peer.id}/${match.workspace.id}`).join(', ')}; `
        + 'use a peer-qualified name',
      )
    }
    const offline = listings
      .filter(listing => listing.error !== undefined)
      .map(listing => `${listing.peer.id}（${listing.error.message}）`)
    const refs = listings
      .filter(listing => listing.workspaces !== undefined)
      .flatMap(listing => listing.workspaces.map(workspace => `${listing.peer.id}/${workspace.id}`))
    let localDescription
    try {
      localDescription = workspaces.descriptors()
    } catch (error) {
      localDescription = String(localError?.message ?? error)
    }
    throw new Error(
      `unknown workspace "${raw}"`
      + (kind === undefined ? `; available workspaces: ${localDescription}` : '')
      + (refs.length > 0 ? `; ${kind === undefined ? 'remote' : targetLabelOf(kind)}: ${refs.join(', ')}` : '')
      + (offline.length > 0 ? `; offline peers: ${offline.join('; ')}` : ''),
    )
  }

  /** Peer for a remote quest record; a removed peer is a clear failure. */
  function peerOfRecord(record) {
    const peerId = record?.remote?.peer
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
   * Which implementation owns a cached record: `local` when it was published
   * on this machine, otherwise the kind of peer that accepted it.
   * @param {object} record - cached quest record.
   * @returns {'local' | 'remote' | 'server'}
   */
  function targetKindOfRecord(record) {
    if (record?.remote?.role !== 'client') return 'local'
    return targetKindOf(peerOfRecord(record))
  }

  /**
   * Which implementation owns a contractor record. A guild-server-forwarded
   * quest carries the hub in `remote.guild`; a direct peer has no such block.
   * @param {object} record - cached contractor record.
   * @returns {'local' | 'remote' | 'server'}
   */
  function targetKindOfContractor(record) {
    if (record?.remote?.role !== 'contractor') return 'local'
    return record.remote.guild?.nodeId !== undefined || record.remote.guildId !== undefined
      ? 'server'
      : 'remote'
  }

  /** Fetch one report file; success is raw bytes for both target dialects. */
  async function downloadBlob(peer, digest, target, { signal, maxBytes } = {}) {
    return await downloadBlobToFile(peer, {
      digest,
      target,
      signal,
      maxBytes,
      timeoutMs: settings.receiver?.fileTimeoutMs,
      auth: outboundAuth(),
    })
  }

  /**
   * Pull one attachment a guild-server event references into the local blob
   * store. `namespace` is the hub's blob namespace: the receiving side uses
   * `guild.nodeId` (what `acceptQuest` reads), the initiating side uses the
   * configured target id.
   * @param {object} peer - guild-server target.
   * @param {string} questId - quest the attachment belongs to.
   * @param {{ digest: string, name: string, bytes: number }} file - descriptor.
   * @param {{ store: object, namespace: string, signal?: AbortSignal }} options
   * @returns {Promise<{ digest: string, bytes: number, path: string }>}
   */
  async function downloadServerBlob(peer, questId, file, { store, namespace, signal } = {}) {
    return await guildServerTarget.downloadBlob(peer, {
      questId,
      digest: file.digest,
      expectedBytes: file.bytes,
      store,
      namespace,
      signal,
      timeoutMs: settings.receiver?.fileTimeoutMs,
      auth: outboundAuth(),
    })
  }

  /**
   * Report this node's routable workspaces to one guild server.
   *
   * The set matches the direct `GET /workspaces` route: `registry.list()`
   * filtered by `receiver.allowedWorkspaces`, names only, never paths. A node
   * whose receiver is disabled exposes nothing (an empty full replacement).
   * @param {object} peer - guild-server target.
   * @returns {Promise<{ count: number } | undefined>} server count, or
   *   undefined for a non-server target.
   */
  async function reportWorkspaces(peer) {
    if (targetKindOf(peer) !== 'server') return undefined
    let entries = []
    if (settings.receiver?.enabled === true) {
      const exposed = settings.receiver.allowedWorkspaces ?? []
      let listed = []
      try {
        listed = workspaces.list()
      } catch {
        // A deployment without a workspace registry can still initiate quests;
        // it just has nothing to expose.
        listed = []
      }
      entries = listed
        .filter(workspace => exposed.length === 0 || exposed.includes(String(workspace.id)))
        .slice(0, 500)
        .map(workspace => ({ id: String(workspace.id), title: String(workspace.title ?? '') }))
    }
    return await guildServerTarget.registerWorkspaces(peer, entries, outboundAuth())
  }

  return {
    configured,
    peersOfKind,
    byId,
    byPrefix,
    label,
    resolveTarget,
    listPeerWorkspaces,
    peerOfRecord,
    targetKindOf,
    targetKindOfRecord,
    targetKindOfContractor,
    downloadBlob,
    downloadServerBlob,
    reportWorkspaces,
    auth: outboundAuth,
  }
}
