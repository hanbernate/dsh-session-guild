/**
 * The publisher's peer registry: configured peers, discovery, target
 * resolution, and the unary control operations.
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

/** jsonbom tree: only these response fields are populated by the guild server. */
const AVAILABLE_NODES_BOM = Object.freeze({
  nodes: Object.freeze({
    id: '',
    name: '',
    workspaces: Object.freeze({ id: '', title: '' }),
  }),
})

/** Fields the initiator applies from one quest status query. */
const QUEST_QUERY_BOM = Object.freeze({
  quests: Object.freeze({
    questId: '',
    status: '',
    outcome: '',
    summary: '',
    round: '',
    title: '',
    group: '',
    access: Object.freeze({ owner: '', group: '', other: '' }),
    artifacts: Object.freeze({
      path: '',
      description: '',
      exists: '',
      bytes: '',
      isDirectory: '',
    }),
    files: Object.freeze({ digest: '', name: '', bytes: '' }),
    archived: '',
    running: '',
    active: '',
    checkedAt: '',
  }),
})

/**
 * @param {{ settings: object, workspaces: object }} deps
 */
export function createPeers({ settings, workspaces, identity, host }) {
  const list = Array.isArray(settings.peers) ? settings.peers : []
  const index = new Map(list.map(peer => [peer.id, peer]))
  const outboundAuth = () => identity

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

  /** Whether this peer is a guild server rather than a directly connected plugin. */
  function isServer(peer) {
    return peer?.server === true
  }

  /** One peer's workspace list. */
  async function listPeerWorkspaces(peer) {
    if (isServer(peer)) {
      const body = await requestJson(peer, {
        method: 'POST',
        route: '/availableNodes',
        body: { bom: AVAILABLE_NODES_BOM },
        auth: outboundAuth(),
      })
      if (!Array.isArray(body?.nodes)) {
        throw new RemoteNodeError(
          `${label(peer)} 的 /availableNodes 响应缺少 nodes 数组；检查 guild server 版本`,
          { code: 'protocol', peer: peer.id, url: peer.url },
        )
      }
      const workspaces = []
      for (const node of body.nodes) {
        if (node === null || typeof node !== 'object' || !Array.isArray(node.workspaces)) continue
        for (const workspace of node.workspaces) {
          if (workspace === null || typeof workspace !== 'object') continue
          workspaces.push({
            id: String(workspace.id ?? ''),
            title: String(workspace.title ?? ''),
            ...(typeof node.id === 'string' ? { nodeId: node.id } : {}),
            ...(typeof node.name === 'string' ? { nodeName: node.name } : {}),
          })
        }
      }
      return workspaces
    }
    const body = await requestJson(peer, { route: '/workspaces', auth: outboundAuth() })
    if (!Array.isArray(body?.workspaces)) {
      throw new RemoteNodeError(
        `${label(peer)} 的 /workspaces 响应缺少 workspaces 数组；检查两端插件版本`,
        { code: 'protocol', peer: peer.id, url: peer.url },
      )
    }
    return body.workspaces
  }

  /**
   * Discover local and peer workspaces. A failing peer is reported in `peers`
   * instead of failing the whole discovery.
   * @returns {Promise<{ peers: object[], workspaces: object[] }>}
   */
  async function discover() {
    if (list.length === 0) return { peers: [], workspaces: [] }
    const results = await Promise.all(list.map(async peer => {
      try {
        return { peer, ok: true, workspaces: await listPeerWorkspaces(peer) }
      } catch (error) {
        return { peer, ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }))
    const peers = []
    const remoteWorkspaces = []
    for (const result of results) {
      peers.push({
        id: result.peer.id,
        name: result.peer.name,
        url: result.peer.url,
        ok: result.ok,
        workspaceCount: result.ok ? result.workspaces.length : 0,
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
          ref: `${result.peer.id}/${String(workspace.id)}`,
        })
      }
    }
    return { peers, workspaces: remoteWorkspaces }
  }

  /** Resolve one workspace on one peer, or explain what that peer exposes. */
  async function matchRemote(peer, key) {
    let workspacesOnPeer
    try {
      workspacesOnPeer = await listPeerWorkspaces(peer)
    } catch (error) {
      if (error instanceof RemoteNodeError) throw error
      throw new RemoteNodeError(`无法读取${label(peer)}的工作区：${String(error?.message ?? error)}`, {
        code: 'unreachable',
        peer: peer.id,
        url: peer.url,
        cause: error,
      })
    }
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
        return { peer, workspaces: await listPeerWorkspaces(peer) }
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
        `远端节点 "${String(peerId ?? '?')}" 已不在本机 peers 配置里；把该节点加回配置后可用 guild_collect 重新拉取`,
        { code: 'not-configured', peer: String(peerId ?? '') },
      )
    }
    return peer
  }

  /** Publish one quest on a peer. */
  async function publish(peer, payload) {
    return await requestJson(peer, {
      method: 'POST',
      route: isServer(peer) ? '/quests/publish' : '/quests',
      body: payload,
      auth: outboundAuth(),
    })
  }

  /** Read one quest's status. */
  async function status(record, { timeoutMs } = {}) {
    const peer = peerOfRecord(record)
    const questId = String(record.id)
    if (isServer(peer)) {
      const body = await requestJson(peer, {
        method: 'POST',
        route: '/quests',
        body: { questIds: [questId], limit: 1, bom: QUEST_QUERY_BOM },
        timeoutMs: timeoutMs ?? peer.timeoutMs,
        auth: outboundAuth(),
      })
      const found = Array.isArray(body?.quests) ? body.quests[0] : undefined
      if (found === undefined || found === null) {
        throw new RemoteNodeError(
          `${label(peer)} 的 /quests 查询没有返回委托 ${questId}`,
          { code: 'not-found', peer: peer.id, url: peer.url },
        )
      }
      return found
    }
    const sessionId = String(record.contractorSessionId ?? '')
    const query = sessionId === '' ? '' : `?sessionId=${encodeURIComponent(sessionId)}`
    return await requestJson(peer, {
      route: `/quests/${encodeURIComponent(questId)}${query}`,
      timeoutMs: timeoutMs ?? peer.timeoutMs,
      auth: outboundAuth(),
    })
  }

  /** Reconcile many open quests after a link reconnects. */
  async function reconcile(peer, items) {
    if (isServer(peer)) {
      const questIds = items.map(item => String(item.questId)).filter(id => id !== '').slice(0, 200)
      return await requestJson(peer, {
        method: 'POST',
        route: '/quests',
        body: {
          ...(questIds.length === 0 ? {} : { questIds }),
          limit: Math.max(1, Math.min(200, questIds.length || 1)),
          bom: QUEST_QUERY_BOM,
        },
        timeoutMs: peer.timeoutMs,
        auth: outboundAuth(),
      })
    }
    return await requestJson(peer, {
      method: 'POST',
      route: '/quests/status',
      body: { quests: items },
      timeoutMs: peer.timeoutMs,
      auth: outboundAuth(),
    })
  }

  /** Deliver a follow-up / next round to a peer's contractor session. */
  async function append(peer, body) {
    const questId = encodeURIComponent(String(body.questId))
    return await requestJson(peer, { method: 'POST', route: `/quests/${questId}/append`, body, auth: outboundAuth() })
  }

  /** Wake or restore a peer's contractor session. */
  async function resume(peer, body) {
    const questId = encodeURIComponent(String(body.questId))
    return await requestJson(peer, { method: 'POST', route: `/quests/${questId}/resume`, body, auth: outboundAuth() })
  }

  /** Cancel the peer's active turn. */
  async function cancel(peer, body) {
    const questId = encodeURIComponent(String(body.questId))
    return await requestJson(peer, { method: 'POST', route: `/quests/${questId}/cancel`, body, auth: outboundAuth() })
  }

  /**
   * Upload one source set to a peer and return the metadata the publish/append
   * payload carries. Fails before any upload when the peer does not accept
   * files or the caller's set exceeds this machine's own `control.maxFile*`
   * limits. The receiver checks the same request again against its own config.
   * @param {object} peer
   * @param {import('../files.js').FileSource[]} sources
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<Array<{ digest: string, name: string, bytes: number }>>}
   */
  async function uploadFiles(peer, sources, { signal } = {}) {
    if (sources.length === 0) return []
    const limits = fileLimitsOf(settings.control)
    if (sources.length > limits.maxFilesPerSet) {
      throw new RemoteNodeError(
        `本次带 ${sources.length} 个文件，超过本机 control.maxFilesPerSet（${limits.maxFilesPerSet}）`,
        { code: 'request', peer: peer.id, url: peer.url },
      )
    }
    let total = 0
    for (const source of sources) {
      if (Number.isSafeInteger(source.bytes)) {
        if (source.bytes > limits.maxFileBytes) {
          throw new RemoteNodeError(
            `文件 ${source.name} 超过本机 control.maxFileBytes（${limits.maxFileBytes} B）`,
            { code: 'request', peer: peer.id, url: peer.url },
          )
        }
        total += source.bytes
      }
    }
    if (total > limits.maxFileSetBytes) {
      throw new RemoteNodeError(
        `文件合计 ${total} B 超过本机 control.maxFileSetBytes（${limits.maxFileSetBytes} B）`,
        { code: 'request', peer: peer.id, url: peer.url },
      )
    }
    const files = []
    for (const source of sources) {
      const uploaded = await uploadBlob(peer, {
        source: openSource({ host, source, signal }),
        signal,
        timeoutMs: settings.control?.fileTimeoutMs,
        auth: outboundAuth(),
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
      timeoutMs: settings.control?.fileTimeoutMs,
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
