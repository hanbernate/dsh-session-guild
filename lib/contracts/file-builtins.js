/**
 * The four bundled file protocols.
 *
 * Each entry is the receiver-side reader for one location shape, and the
 * sender-side writer that produces it:
 * - `local` — the file is already readable on this node; the receiver reads it
 *   through the same execution-world helpers as a normal file source.
 * - `receiver-blob` — a direct peer's upload is in this node's commission blob
 *   store under the commission id. The sender writes it before the request;
 *   the receiver pulls it from that commission's directory.
 * - `peer-blob` — a direct agent wrote the file to its own commission blob
 *   store; the receiving client pulls it from the configured peer after the
 *   report.
 * - `guild-server` — the Guild Server's blob cache holds the bytes; the
 *   receiving node pulls it to a temporary file while staging (the server owns
 *   the durable copy; the node keeps no local blob cache).
 *
 * All protocol-specific data lives in `location.extra`, and the built-in
 * writers are the only code that constructs the corresponding shapes.
 * @module dsh-session-guild/lib/contracts/file-builtins
 */

import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileRefs, files } from '../shared/files.js'
import { common } from '../shared/common.js'
import { retry } from '../shared/retry.js'
import { guildServerClient } from '../guild-server/client.js'
import { blobTransfer } from '../p2p/blob-transfer.js'
import { auth as authModule } from '../runtime/auth.js'
import { nodes as nodeDirectory } from './nodes.js'

/** @typedef {import('../../types/domain.js').FileProtocolDescriptor} FileProtocolDescriptor */
/** @typedef {import('../../types/domain.js').FileProtocolRegistry} FileProtocolRegistry */
/** @typedef {import('../../types/domain.js').FileRef} FileRef */
/** @typedef {import('../../types/domain.js').FileSource} FileSource */
/** @typedef {import('../../types/domain.js').GuildRuntime} GuildRuntime */
/** @typedef {import('../../types/domain.js').NormalizedConfig} NormalizedConfig */
/** @typedef {import('../../types/host.js').AttachmentsService} AttachmentsService */
/** @typedef {import('../../types/host.js').FsService} FsService */

/**
 * Storage operations used by the direct-p2p file protocols.
 * @typedef {{
 *   getPath(commissionId: string, digest: string): Promise<string | undefined>
 *   putSource(
 *     commissionId: string,
 *     source: FileSource,
 *     options: { attachments?: AttachmentsService, fs?: FsService, signal?: AbortSignal },
 *   ): Promise<{ digest: string, bytes: number }>
 * }} BlobStore
 */

/**
 * The implementation-private target shape passed to `export`.
 * @typedef {{ peer?: object, commissionId?: unknown }} ExportTarget
 */

/**
 * Byte source shape accepted by the blob transfer helpers.
 * @typedef {AsyncIterable<Uint8Array> & { destroy?: () => void }} BlobSourceLike
 */

/**
 * Configured node shape accepted by the direct-p2p blob transfer helpers.
 * @typedef {import('../../types/domain.js').RemoteNode & { url: string }} BlobPeerLike
 */

/**
 * Shared runtime surface used by the bundled file protocols.
 * @typedef {GuildRuntime & {
 *   attachments?: AttachmentsService
 *   fs?: FsService
 *   blobs?: BlobStore
 *   identity?: object
 * }} FileBuiltinRuntime
 */

/**
 * Root for temporary transfer files: configured directory, else system temp.
 * @param {NormalizedConfig} settings
 * @returns {string}
 */
function scratchRoot(settings) {
  const configured = settings?.receiver?.tempDir
  return typeof configured === 'string' && configured.trim() !== '' ? configured.trim() : tmpdir()
}

/**
 * A unique temporary target for one pulled file. The plugin does not delete
 * these files: the system temp policy or an external cleanup script owns them.
 * @param {NormalizedConfig} settings
 * @param {string} name
 * @returns {Promise<string>}
 */
async function scratchFile(settings, name) {
  const root = scratchRoot(settings)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const safe = String(name).replace(/[^\w.-]+/gu, '_').slice(0, 120) || 'file'
  return join(root, `session-guild-${randomUUID()}-${safe}`)
}

/**
 * Extra for a local path/attachment source. Attachments keep their durable ref.
 * @param {FileSource} source
 * @param {AttachmentsService | undefined} attachments
 * @returns {Record<string, unknown>}
 */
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

/**
 * Rebuild a FileSource from a `local` location's `extra`.
 * @param {{ extra?: unknown } | undefined} location
 * @param {FileRef} file
 * @returns {FileSource}
 */
function localSource(location, file) {
  const extra = /** @type {Record<string, unknown> | undefined} */ (location?.extra)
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
 * @param {{ registry: FileProtocolRegistry, runtime: GuildRuntime }} deps
 * @returns {() => void} disposer for the plugin scope.
 */
function registerBuiltinFileProtocols({ registry, runtime: runtimeInput }) {
  const runtime = /** @type {FileBuiltinRuntime} */ (runtimeInput)
  const { settings, attachments, fs, blobs } = runtime
  const directory = nodeDirectory.createNodeDirectory({ runtime })
  const auth = authModule.outbound(runtime.identity)
  const timeouts = () => settings.receiver?.fileTimeoutMs
  /** @type {Array<() => void>} */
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
    description: '字节已由发送方写入本节点该委托的 blob 存储，位置 extra 是 digest',
    scope: 'remote',
    export: async ({ source, file, target, signal }) => {
      const targetInfo = /** @type {ExportTarget | undefined} */ (target)
      const peer = targetInfo?.peer
      if (peer === undefined) throw new Error('receiver-blob 导出需要目标节点')
      const commissionId = typeof targetInfo?.commissionId === 'string' ? targetInfo.commissionId : ''
      if (commissionId === '') throw new Error('receiver-blob 导出需要 commissionId')
      const uploaded = await blobTransfer.uploadBlob(peer, {
        commissionId,
        source: /** @type {BlobSourceLike} */ (files.openSource({ attachments, fs, source, signal })),
        signal,
        timeoutMs: timeouts(),
        auth: auth(),
      })
      const digest = String(uploaded.digest)
      if (!common.isDigest(digest)) throw new Error('远端上传没有返回有效的 sha256 摘要')
      return { extra: { digest }, sha256: digest, bytes: uploaded.bytes }
    },
    pull: async ({ file, location, commissionId }) => {
      const extra = /** @type {{ digest?: unknown } | undefined} */ (location?.extra)
      const digest = extra?.digest
      if (!common.isDigest(digest)) throw new Error('receiver-blob 位置缺少有效的 digest')
      const id = typeof commissionId === 'string' ? commissionId : ''
      if (id === '') throw new Error('receiver-blob 读取缺少 commissionId')
      if (blobs === undefined) throw new Error('本机没有 p2p blob 存储，无法读取 receiver-blob 文件')
      const path = await blobs.getPath(id, /** @type {string} */ (digest))
      if (path === undefined) {
        throw new Error(`文件 ${digest}（${file.name}）未存储在本节点的委托 ${id} 目录；请发送方重试`)
      }
      return { path }
    },
  }))

  disposers.push(registry.registerBuiltin({
    protocol: fileRefs.FILE_PROTOCOL.peerBlob,
    label: 'peer-blob',
    description: '字节在发送方该委托的 blob 存储；位置 extra 是 digest，由本节点向已配置节点拉取',
    scope: 'remote',
    export: async ({ source, file, target, signal }) => {
      const targetInfo = /** @type {ExportTarget | undefined} */ (target)
      const commissionId = typeof targetInfo?.commissionId === 'string' ? targetInfo.commissionId : ''
      if (commissionId === '') {
        throw new Error('peer-blob 导出需要 commissionId')
      }
      if (blobs === undefined) throw new Error('本机没有 p2p blob 存储，无法生成 peer-blob 位置')
      const stored = await blobs.putSource(commissionId, source, { attachments, fs, signal })
      return { extra: { digest: stored.digest }, sha256: stored.digest, bytes: stored.bytes }
    },
    pull: async ({ file, location, peerId, commissionId, signal, limits }) => {
      const extra = /** @type {{ digest?: unknown } | undefined} */ (location?.extra)
      const digest = extra?.digest
      if (!common.isDigest(digest)) throw new Error('peer-blob 位置缺少有效的 digest')
      const id = typeof commissionId === 'string' ? commissionId : ''
      if (id === '') throw new Error('peer-blob 读取缺少 commissionId')
      const peers = directory.nodeSetOf('p2p')
      const peer = peers?.byId?.(peerId)
      if (peer === undefined) {
        throw new Error(`找不到节点 "${String(peerId ?? '')}" 的配置，无法拉取 peer-blob 文件`)
      }
      const fileLimits = /** @type {{ maxFileBytes?: number } | undefined} */ (limits)
      const target = await scratchFile(settings, file.name)
      const stored = await blobTransfer.downloadBlobToFile(/** @type {BlobPeerLike} */ (peer), {
        commissionId: id,
        digest: /** @type {string} */ (digest),
        target,
        timeoutMs: settings.receiver?.fileTimeoutMs,
        auth: auth(),
        ...(signal === undefined ? {} : { signal }),
        ...(Number.isSafeInteger(fileLimits?.maxFileBytes) ? { maxBytes: fileLimits.maxFileBytes } : {}),
      })
      return { path: stored.path }
    },
  }))

  disposers.push(registry.registerBuiltin({
    protocol: fileRefs.FILE_PROTOCOL.guildServer,
    label: 'guild-server',
    description: '字节由 Guild Server 的文件缓存持有；位置 extra 是 digest，由本节点拉取到临时目录',
    scope: 'remote',
    export: async ({ source, file, target, signal }) => {
      const targetInfo = /** @type {ExportTarget | undefined} */ (target)
      const peer = targetInfo?.peer
      if (peer === undefined) throw new Error('guild-server 导出需要 Guild Server 配置')
      const uploaded = await retry.withRetry(
        () => guildServerClient.uploadBlob(peer, {
          source: /** @type {AsyncIterable<Uint8Array>} */ (
            files.openSource({ attachments, fs, source, signal })
          ),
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
    pull: async ({ file, location, peerId, commissionId, signal, limits }) => {
      const extra = /** @type {{ digest?: unknown } | undefined} */ (location?.extra)
      const digest = extra?.digest
      if (!common.isDigest(digest)) throw new Error('guild-server 位置缺少有效的 digest')
      const id = typeof commissionId === 'string' ? commissionId : ''
      if (id === '') throw new Error('guild-server 拉取缺少 commissionId')
      const peer = directory.nodeSetOf('server')?.byId?.(peerId)
      if (peer === undefined) {
        throw new Error(`找不到 Guild Server "${String(peerId ?? '')}" 的配置，无法拉取文件`)
      }
      const fileLimits = /** @type {{ maxFileBytes?: number } | undefined} */ (limits)
      const target = await scratchFile(settings, file.name)
      const stored = await guildServerClient.downloadBlob(/** @type {import('../../types/domain.js').NormalizedTarget} */ (peer), {
        commissionId: id,
        digest: /** @type {string} */ (digest),
        target,
        ...(Number.isSafeInteger(file.bytes) ? { expectedBytes: file.bytes } : {}),
        ...(signal === undefined ? {} : { signal }),
        timeoutMs: timeouts(),
        auth: auth(),
        ...(Number.isSafeInteger(fileLimits?.maxFileBytes) ? { maxBytes: fileLimits.maxFileBytes } : {}),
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
