/**
 * The four bundled file protocols.
 *
 * Each entry is the receiver-side reader for one location shape, and the
 * sender-side writer that produces it:
 * - `local` — the file is already readable on this node; the receiver reads it
 *   through the same execution-world helpers as a normal file source.
 * - `receiver-blob` — a direct peer's upload is in this node's blob store under
 *   the authenticated sender's namespace. The sender writes it before the
 *   request; the receiver pulls it from that namespace.
 * - `peer-blob` — a direct agent wrote the file to its own blob store; the
 *   receiving client pulls it from the configured peer after the report.
 * - `guild-server` — the Guild Server's blob cache holds the bytes; the
 *   receiving node pulls it into its own store.
 *
 * All protocol-specific data lives in `location.extra`, and the built-in
 * writers are the only code that constructs the corresponding shapes.
 * @module dsh-session-guild/lib/contracts/file-builtins
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileRefs, files } from '../shared/files.js'
import { common } from '../shared/common.js'
import { retry } from '../shared/retry.js'
import { guildServerClient } from '../guild-server/client.js'
import { blobTransfer } from '../p2p/blob-transfer.js'
import { auth as authModule } from '../runtime/auth.js'
import { nodes as nodeDirectory } from './nodes.js'

/** Extra for a local path/attachment source. Attachments keep their durable ref. */
function localExtra(source, attachments) {
  if (source?.kind === 'attachment') {
    try {
      const path = attachments?.fileHostPath?.(source.ref)
      if (typeof path === 'string' && path !== '') return { path }
    } catch {
      // A host without host paths falls back to the durable attachment reference.
    }
    if (source.ref === undefined) throw new Error('本地附件源缺少附件引用')
    return { attachment: source.ref }
  }
  if (source?.kind === 'path' && typeof source.path === 'string' && source.path !== '') {
    return { path: source.path }
  }
  throw new Error('本地文件源无效')
}

/** Rebuild a FileSource from a `local` location's `extra`. */
function localSource(location, file) {
  const extra = location?.extra
  if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) {
    throw new Error('local 文件位置缺少 extra')
  }
  if (typeof extra.path === 'string' && extra.path !== '') {
    return {
      kind: 'path',
      path: extra.path,
      name: file.name,
      ...(Number.isSafeInteger(file.bytes) ? { bytes: file.bytes } : {}),
    }
  }
  if (extra.attachment !== undefined) {
    if (extra.attachment === null || typeof extra.attachment !== 'object' || Array.isArray(extra.attachment)) {
      throw new Error('local 文件位置的 attachment 无效')
    }
    return {
      kind: 'attachment',
      ref: extra.attachment,
      name: file.name,
      ...(Number.isSafeInteger(file.bytes) ? { bytes: file.bytes } : {}),
    }
  }
  throw new Error('local 文件位置没有 path 或 attachment')
}

/**
 * Register `local`, `receiver-blob`, `peer-blob` and `guild-server`.
 * @param {{ registry: object, runtime: object }} deps
 * @returns {() => void} disposer for the plugin scope.
 */
function registerBuiltinFileProtocols({ registry, runtime }) {
  const { settings, attachments, fs, blobs } = runtime
  const directory = nodeDirectory.createNodeDirectory({ runtime })
  const auth = authModule.outbound(runtime.identity)
  const timeouts = () => settings.receiver?.fileTimeoutMs
  const disposers = []

  disposers.push(registry.registerBuiltin({
    protocol: fileRefs.FILE_PROTOCOL.local,
    label: 'local',
    description: '文件在本节点可读；位置 extra 是 path 或 attachment 引用',
    scope: 'local',
    export: async ({ source }) => ({ extra: localExtra(source, attachments) }),
    pull: async ({ file, location }) => ({ source: localSource(location, file) }),
  }))

  disposers.push(registry.registerBuiltin({
    protocol: fileRefs.FILE_PROTOCOL.receiverBlob,
    label: 'receiver-blob',
    description: '字节已由发送方写入本节点 blob 存储，位置 extra 是 digest',
    scope: 'remote',
    export: async ({ source, file, target, signal }) => {
      const peer = target?.peer
      if (peer === undefined) throw new Error('receiver-blob 导出需要目标节点')
      const uploaded = await blobTransfer.uploadBlob(peer, {
        source: files.openSource({ attachments, fs, source, signal }),
        signal,
        timeoutMs: timeouts(),
        auth: auth(),
      })
      const digest = String(uploaded.digest)
      if (!common.isDigest(digest)) throw new Error('远端上传没有返回有效的 sha256 摘要')
      return { extra: { digest }, sha256: digest, bytes: uploaded.bytes }
    },
    pull: async ({ file, location, principalId }) => {
      const digest = location?.extra?.digest
      if (!common.isDigest(digest)) throw new Error('receiver-blob 位置缺少有效的 digest')
      const namespace = String(principalId ?? '')
      if (namespace === '') throw new Error('receiver-blob 读取缺少已认证的发送方身份')
      if (blobs === undefined) throw new Error('本机没有 blob 存储，无法读取 receiver-blob 文件')
      const path = await blobs.getPath(namespace, digest)
      if (path === undefined) {
        throw new Error(`文件 ${digest}（${file.name}）未存储在本节点的发送方命名空间；请发送方重试`)
      }
      return { path }
    },
  }))

  disposers.push(registry.registerBuiltin({
    protocol: fileRefs.FILE_PROTOCOL.peerBlob,
    label: 'peer-blob',
    description: '字节在发送方的 blob 存储；位置 extra 是 digest，由本节点向已配置节点拉取',
    scope: 'remote',
    export: async ({ source, file, target, signal }) => {
      const namespace = target?.namespace
      if (typeof namespace !== 'string' || namespace === '') {
        throw new Error('peer-blob 导出需要接收方命名空间')
      }
      if (blobs === undefined) throw new Error('本机没有 blob 存储，无法生成 peer-blob 位置')
      const stored = await blobs.putSource(namespace, source, { attachments, fs, signal })
      return { extra: { digest: stored.digest }, sha256: stored.digest, bytes: stored.bytes }
    },
    pull: async ({ file, location, peerId, signal, limits }) => {
      const digest = location?.extra?.digest
      if (!common.isDigest(digest)) throw new Error('peer-blob 位置缺少有效的 digest')
      const peers = directory.nodeSetOf('p2p')
      const peer = peers?.byId?.(peerId)
      if (peer === undefined) {
        throw new Error(`找不到节点 "${String(peerId ?? '')}" 的配置，无法拉取 peer-blob 文件`)
      }
      const dir = await mkdtemp(join(tmpdir(), 'session-guild-pull-'))
      try {
        const safe = String(file.name).replace(/[^\w.-]+/gu, '_').slice(0, 120) || 'file'
        const target = join(dir, safe)
        const stored = await blobTransfer.downloadBlobToFile(peer, {
          digest,
          target,
          timeoutMs: settings.receiver?.fileTimeoutMs,
          auth: auth(),
          ...(signal === undefined ? {} : { signal }),
          ...(Number.isSafeInteger(limits?.maxFileBytes) ? { maxBytes: limits.maxFileBytes } : {}),
        })
        return {
          path: stored.path,
          cleanup: async () => { await rm(dir, { recursive: true, force: true }) },
        }
      } catch (error) {
        await rm(dir, { recursive: true, force: true }).catch(() => {})
        throw error
      }
    },
  }))

  disposers.push(registry.registerBuiltin({
    protocol: fileRefs.FILE_PROTOCOL.guildServer,
    label: 'guild-server',
    description: '字节由 Guild Server 的文件缓存持有；位置 extra 是 digest，由本节点拉取',
    scope: 'remote',
    export: async ({ source, file, target, signal }) => {
      const peer = target?.peer
      if (peer === undefined) throw new Error('guild-server 导出需要 Guild Server 配置')
      const uploaded = await retry.withRetry(
        () => guildServerClient.uploadBlob(peer, {
          source: files.openSource({ attachments, fs, source, signal }),
          signal,
          timeoutMs: timeouts(),
          auth: auth(),
        }),
        { attempts: 3, baseDelayMs: 200, maxDelayMs: 2000, signal },
      )
      const digest = String(uploaded.digest)
      if (!common.isDigest(digest)) throw new Error('Guild Server 上传没有返回有效的 sha256 摘要')
      return { extra: { digest }, sha256: digest, bytes: uploaded.bytes }
    },
    pull: async ({ file, location, peerId, commissionId, namespace, signal, limits }) => {
      const digest = location?.extra?.digest
      if (!common.isDigest(digest)) throw new Error('guild-server 位置缺少有效的 digest')
      if (blobs === undefined) throw new Error('本机没有 blob 存储，无法拉取 guild-server 文件')
      const ns = String(namespace ?? peerId ?? '')
      if (ns === '') throw new Error('guild-server 拉取缺少 blob 命名空间')
      const existing = await blobs.getPath(ns, digest)
      if (existing !== undefined) return { path: existing }
      const peer = directory.nodeSetOf('server')?.byId?.(peerId)
      if (peer === undefined) {
        throw new Error(`找不到 Guild Server "${String(peerId ?? '')}" 的配置，无法拉取文件`)
      }
      const stored = await guildServerClient.downloadBlob(peer, {
        commissionId: String(commissionId ?? ''),
        digest,
        ...(Number.isSafeInteger(file.bytes) ? { expectedBytes: file.bytes } : {}),
        store: blobs,
        namespace: ns,
        ...(signal === undefined ? {} : { signal }),
        timeoutMs: timeouts(),
        auth: auth(),
      })
      return { path: stored.path }
    },
  }))

  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        // Disposal is best effort; plugin teardown is already in progress.
      }
    }
  }
}

export const fileBuiltins = Object.freeze({
  registerBuiltinFileProtocols,
})
