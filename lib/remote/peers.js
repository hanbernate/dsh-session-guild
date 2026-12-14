/**
 * The publisher's target registry: configured `remote` / `guildServer`
 * entries, discovery, target resolution, and the unary control operations.
 *
 * Both tables normalize into one list of targets (each tagged `kind`:
 * `'direct'` or `'server'`); which routes a target speaks is decided by its
 * kind and dispatched to `direct.js` or `guild-server.js`. Nothing in this
 * file branches on routes — it owns identity of targets, resolution of
 * `peer/workspace` refs, file transfer limits, and record lookup.
 *
 * A workspace selector is either a local workspace (unchanged semantics) or a
 * peer-qualified reference `peerId/workspaceId` (the form
 * `guild_list_workspaces` prints). A bare name falls back to local matching
 * first, then to a unique match across online peers; ambiguity is an error that
 * names the refs instead of guessing.
 *
 * The peer only ever sees its own workspace ids; the publisher never invents
 * one. A qualified target is re-resolved on the peer at publish time, so a
 * workspace deleted between discovery and publish fails with a clear error.
 * @module dsh-session-guild/lib/remote/peers
 */

import { fileLimitsOf, openSource } from '../files.js'
import { matchWorkspaceIn, RemoteNodeError } from './protocol.js'
import { downloadBlobToFile, requestJson, uploadBlob } from './client.js'
import { directTarget } from './direct.js'
import { guildServerTarget } from './guild-server.js'

/**
 * @param {{ settings: object, workspaces: object }} deps
 */
export function createPeers({ settings, workspaces, identity, host }) {
  const remote = Array.isArray(settings.remote) ? settings.remote : []
  const servers = Array.isArray(settings.guildServer) ? settings.guildServer : []
  const list = [...remote, ...servers]
  const index = new Map(list.map(peer => [peer.id, peer]))
  const outboundAuth = () => identity

  /** The route dialect a target speaks, chosen by which table it came from. */
  function targetOf(peer) {
    return peer?.kind === 'server' ? guildServerTarget : directTarget
  }

  /** Configured peers, in config order. */
  function configured() {
    return list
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

  /**
   * Discover local and peer workspaces. A failing peer is reported in `peers`
   * instead of failing the whole discovery.
   * @param {{ group?: string }} [options] - optional guild-server node-group
   *   filter; direct peers expose no groups and are left unfiltered.
   * @returns {Promise<{ peers: object[], workspaces: object[] }>}
   */
  async function discover({ group } = {}) {
    if (list.length === 0) return { peers: [], workspaces: [] }
    const results = await Promise.all(list.map(async peer => {
      try {
        return { peer, ok: true, ...(await listPeerWorkspaces(peer, { group })) }
      } catch (error) {
        return { peer, ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }))
    const peers = []
    const remoteWorkspaces = []
    for (const result of results) {
      const groups = []
      for (const node of result.nodes ?? []) {
        for (const groupId of node.groups ?? []) {
          if (typeof groupId === 'string' && groupId !== '' && !groups.includes(groupId)) groups.push(groupId)
        }
      }
      peers.push({
        id: result.peer.id,
        name: result.peer.name,
        url: result.peer.url,
        ok: result.ok,
        workspaceCount: result.ok ? result.workspaces.length : 0,
        ...(groups.length === 0 ? {} : { groups }),
        ...(result.ok ? {} : { error: result.error }),
      })
      if (!result.ok) continue
      for (const workspace of result.workspaces) {
        // The peer exposes names only; a remote path is not ours to know.
        remoteWorkspaces.push({
          id: String(workspace.id),
          title: String(workspace.title ?? ''),
          current: false,
          peer: result.peer.id,
          peerName: result.peer.name,
          ...(typeof workspace.nodeId === 'string' && workspace.nodeId !== '' ? { nodeId: workspace.nodeId } : {}),
          ...(typeof workspace.nodeName === 'string' && workspace.nodeName !== '' ? { nodeName: workspace.nodeName } : {}),
          ...(Array.isArray(workspace.nodeGroups) && workspace.nodeGroups.length > 0 ? { nodeGroups: workspace.nodeGroups } : {}),
          ref: `${result.peer.id}/${String(workspace.id)}`,
        })
      }
    }
    return { peers, workspaces: remoteWorkspaces }
  }

  /** Resolve one workspace on one peer, or explain what that peer exposes. */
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
    const workspacesOnPeer = listed.workspaces
    const hit = matchWorkspaceIn(workspacesOnPeer, key)
    if (hit !== undefined) return hit
    const available = workspacesOnPeer.map(workspace => `${peer.id}/${workspace.id}`).join(', ')
    throw new Error(`unknown workspace "${String(key)}" on ${label(peer)}; available: ${available || '(none)'}`)
  }

  /**
   * Resolve a `workspace` tool argument to a local or remote target.
   * @param {unknown} input - workspace id/title/path, or `peer/workspace`.
   * @returns {Promise<{ kind: 'local', workspace: object } | { kind: 'remote', peer: object, workspace: object }>}
   */
  async function resolveTarget(input) {
    const raw = String(input ?? '').trim()
    if (raw === '') {
      const found = await discover()
      const refs = found.workspaces.map(workspace => workspace.ref)
      throw new Error(
        `workspace is required; available workspaces: ${workspaces.descriptors()}`
        + (refs.length > 0 ? `; remote: ${refs.join(', ')}` : ''),
      )
    }

    const slash = raw.indexOf('/')
    if (slash > 0) {
      const peer = byPrefix(raw.slice(0, slash))
      if (peer !== undefined) {
        const workspace = await matchRemote(peer, raw.slice(slash + 1))
        return { kind: 'remote', peer, workspace }
      }
    }

    let local
    let localError
    try {
      local = await workspaces.findWorkspace(raw)
    } catch (error) {
      // A headless/remote-only publisher may compose no local registry. Remote
      // target resolution must still proceed; a local target reports the
      // registry error after the remote candidates are exhausted.
      localError = error
    }
    if (local !== undefined) return { kind: 'local', workspace: local }

    const results = await Promise.all(list.map(async peer => {
      try {
        return { peer, ...(await listPeerWorkspaces(peer)) }
      } catch (error) {
        return { peer, error }
      }
    }))
    const matches = []
    for (const result of results) {
      if (result.workspaces === undefined) continue
      const workspace = matchWorkspaceIn(result.workspaces, raw)
      if (workspace !== undefined) matches.push({ peer: result.peer, workspace })
    }
    if (matches.length === 1) return { kind: 'remote', ...matches[0] }
    if (matches.length > 1) {
      throw new Error(
        `workspace "${raw}" exists on several peers: ${matches.map(match => `${match.peer.id}/${match.workspace.id}`).join(', ')}; `
        + 'use a peer-qualified name',
      )
    }
    const offline = results
      .filter(result => result.error !== undefined)
      .map(result => `${result.peer.id}（${result.error.message}）`)
    const refs = results
      .filter(result => result.workspaces !== undefined)
      .flatMap(result => result.workspaces.map(workspace => `${result.peer.id}/${workspace.id}`))
    let localDescription
    try {
      localDescription = workspaces.descriptors()
    } catch (error) {
      localDescription = String(localError?.message ?? error)
    }
    throw new Error(
      `unknown workspace "${raw}"; available workspaces: ${localDescription}`
      + (refs.length > 0 ? `; remote: ${refs.join(', ')}` : '')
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

  /** Publish one quest on a peer. */
  async function publish(peer, payload) {
    return await targetOf(peer).publish(peer, payload, outboundAuth())
  }

  /** Read one quest's status. */
  async function status(record, { timeoutMs } = {}) {
    const peer = peerOfRecord(record)
    return await targetOf(peer).status(peer, record, { timeoutMs }, outboundAuth())
  }

  /** Reconcile many open quests after a link reconnects. */
  async function reconcile(peer, items) {
    return await targetOf(peer).reconcile(peer, items, outboundAuth())
  }

  /** Deliver a follow-up / next round to a peer's contractor session. */
  async function append(peer, body) {
    const questId = encodeURIComponent(String(body.questId))
    return await requestJson(peer, {
      method: 'POST',
      route: `/quests/${questId}/append`,
      body,
      auth: outboundAuth(),
      envelope: peer.kind === 'server',
    })
  }

  /** Wake or restore a peer's contractor session. */
  async function resume(peer, body) {
    const questId = encodeURIComponent(String(body.questId))
    return await requestJson(peer, {
      method: 'POST',
      route: `/quests/${questId}/resume`,
      body,
      auth: outboundAuth(),
      envelope: peer.kind === 'server',
    })
  }

  /** Cancel the peer's active turn. */
  async function cancel(peer, body) {
    const questId = encodeURIComponent(String(body.questId))
    return await requestJson(peer, {
      method: 'POST',
      route: `/quests/${questId}/cancel`,
      body,
      auth: outboundAuth(),
      envelope: peer.kind === 'server',
    })
  }

  /**
   * Upload one source set to a peer and return the metadata the publish/append
   * payload carries. Fails before any upload when the peer does not accept
   * files or the caller's set exceeds this machine's own `receiver.maxFile*`
   * limits. The receiver checks the same request again against its own config.
   * @param {object} peer
   * @param {import('../files.js').FileSource[]} sources
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<Array<{ digest: string, name: string, bytes: number }>>}
   */
  async function uploadFiles(peer, sources, { signal } = {}) {
    if (sources.length === 0) return []
    const limits = fileLimitsOf(settings.receiver)
    if (sources.length > limits.maxFilesPerSet) {
      throw new RemoteNodeError(
        `本次带 ${sources.length} 个文件，超过本机 receiver.maxFilesPerSet（${limits.maxFilesPerSet}）`,
        { code: 'request', peer: peer.id, url: peer.url },
      )
    }
    let total = 0
    for (const source of sources) {
      if (Number.isSafeInteger(source.bytes)) {
        if (source.bytes > limits.maxFileBytes) {
          throw new RemoteNodeError(
            `文件 ${source.name} 超过本机 receiver.maxFileBytes（${limits.maxFileBytes} B）`,
            { code: 'request', peer: peer.id, url: peer.url },
          )
        }
        total += source.bytes
      }
    }
    if (total > limits.maxFileSetBytes) {
      throw new RemoteNodeError(
        `文件合计 ${total} B 超过本机 receiver.maxFileSetBytes（${limits.maxFileSetBytes} B）`,
        { code: 'request', peer: peer.id, url: peer.url },
      )
    }
    const files = []
    for (const source of sources) {
      const uploaded = await uploadBlob(peer, {
        source: openSource({ host, source, signal }),
        signal,
        timeoutMs: settings.receiver?.fileTimeoutMs,
        auth: outboundAuth(),
        envelope: peer.kind === 'server',
      })
      files.push({ digest: uploaded.digest, name: source.name, bytes: uploaded.bytes })
    }
    return files
  }

  /**
   * Fetch one report file from a peer into a local path.
   * @param {object} peer
   * @param {string} digest
   * @param {string} target
   * @param {{ signal?: AbortSignal, maxBytes?: number }} [options]
   * @returns {Promise<{ digest: string, bytes: number, path: string }>}
   */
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

  return {
    configured,
    byId,
    byPrefix,
    label,
    discover,
    listPeerWorkspaces,
    matchRemote,
    resolveTarget,
    peerOfRecord,
    auth: outboundAuth,
    publish,
    status,
    reconcile,
    append,
    resume,
    cancel,
    uploadFiles,
    downloadBlob,
  }
}
