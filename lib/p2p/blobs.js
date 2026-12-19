/**
 * Content-addressed file storage for direct peer transfers.
 *
 * Only the direct plugin↔plugin implementation needs a node-local store: a
 * publisher uploads bytes before the request that references them, and a
 * remote agent keeps report files for the initiating peer to fetch. Local
 * commissions use paths/attachments directly; Guild Server blob bytes stay in
 * the server's own cache and are streamed to a temporary file while staging.
 *
 * Files belong to a commission, not to a node:
 * `$DSH_HOME/session-guild/blobs/<commissionId>/<sha256hex>`. The store is
 * durable and has no TTL, no prune pass and no cleanup timer; temporary
 * transfer files live under the configured temp directory (or the system temp
 * directory) and are left for the system or external tooling to clean.
 * Nothing here is model-visible; only metadata travels in the protocol.
 * @module dsh-session-guild/lib/p2p/blobs
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { files } from '../shared/files.js'
import { common } from '../shared/common.js'

/**
 * @typedef {{ digest: string, bytes: number, path: string }} StoredBlob
 * @typedef {{
 *   root?: string,
 *   maxFileBytes?: number,
 *   maxBytesPerCommission?: number,
 *   maxTotalBytes?: number,
 *   logger?: import('../../types/host.js').Logger,
 * }} BlobStoreOptions
 * @typedef {{
 *   root: string,
 *   put(commissionId: string, data: AsyncIterable<Uint8Array>, options?: { signal?: AbortSignal, limit?: number }): Promise<StoredBlob>,
 *   putSource(commissionId: string, source: import('../../types/domain.js').FileSource, deps: { attachments?: object, fs?: object, signal?: AbortSignal }): Promise<StoredBlob>,
 *   putFile(commissionId: string, path: string, options?: { signal?: AbortSignal }): Promise<StoredBlob>,
 *   getPath(commissionId: string, digest: string): Promise<string | undefined>,
 *   commissionDir(commissionId: string): string,
 *   ownerOf(commissionId: string): Promise<string | undefined>,
 *   claimUploadOwner(commissionId: string, ownerId: unknown): Promise<string>,
 * }} BlobStore
 */

/** Sidecar directory for commission uploader ownership (never counted as blob bytes). */
const OWNER_DIR = '.owners'

/**
 * Default root under the Harness home.
 * @returns {string}
 */
function defaultBlobDir() {
  return join(common.harnessHome(), 'session-guild', 'blobs')
}

/**
 * Bytes of one commission's directory, or 0 when it does not exist yet.
 * @param {string} dir
 * @returns {Promise<number>}
 */
async function commissionUsage(dir) {
  let total = 0
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    try {
      total += (await stat(join(dir, entry.name))).size
    } catch {
      // A file that disappeared between readdir and stat adds nothing.
    }
  }
  return total
}

/**
 * Safe directory name for one commission id.
 * @param {unknown} commissionId
 * @returns {string}
 */
function commissionDirName(commissionId) {
  const id = String(commissionId ?? '')
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(id)) {
    throw Object.assign(new Error(`blob 存储的委托 id 无效："${id}"`), { code: 'blob-id-invalid' })
  }
  // `:` is valid in a commission id but not in a Windows path segment.
  return encodeURIComponent(id)
}

/**
 * @param {BlobStoreOptions} [options]
 * @returns {BlobStore}
 */
function createBlobStore({
  root = defaultBlobDir(),
  maxFileBytes = 64 * 1024 * 1024,
  maxBytesPerCommission = 2 * 1024 * 1024 * 1024,
  maxTotalBytes = 8 * 1024 * 1024 * 1024,
  logger,
} = {}) {
  /** Temp directory for in-flight uploads; never served and never swept by the plugin. */
  const tempDir = join(root, '.tmp')
  /** Sidecar directory for uploader ownership. */
  const ownerDir = join(root, OWNER_DIR)
  /** Serialize quota checks, renames, and ownership sidecars. */
  let gate = Promise.resolve()

  /**
   * @template T
   * @param {() => T | Promise<T>} task
   * @returns {Promise<T>}
   */
  function withLock(task) {
    const run = gate.then(task, task)
    gate = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * @param {string} commissionId
   * @returns {string}
   */
  function commissionDir(commissionId) {
    return join(root, commissionDirName(commissionId))
  }

  /**
   * @param {string} commissionId
   * @returns {string}
   */
  function ownerPath(commissionId) {
    return join(ownerDir, `${commissionDirName(commissionId)}.json`)
  }

  /**
   * @param {string} commissionId
   * @param {string} digest
   * @returns {string}
   */
  function finalPath(commissionId, digest) {
    if (!common.isDigest(digest)) throw new Error(`文件摘要无效："${String(digest)}"`)
    return join(commissionDir(commissionId), digest.slice('sha256:'.length))
  }

  /**
   * Total bytes of every stored blob under the root. Recalculated from disk on
   * each commit so files written by another store instance or before a restart
   * count; temp files and ownership sidecars are not blob bytes.
   */
  /**
   * @returns {Promise<number>}
   */
  async function totalUsage() {
    let total = 0
    async function walk(dir, rootLevel) {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (rootLevel && (entry.name === '.tmp' || entry.name === OWNER_DIR)) continue
        const path = join(dir, entry.name)
        if (entry.isDirectory()) {
          await walk(path, false)
        } else if (entry.isFile()) {
          try {
            total += (await stat(path)).size
          } catch {
            // A file that disappeared during the scan adds nothing.
          }
        }
      }
    }
    await walk(root, true)
    return total
  }

  /**
   * The uploader bound to one commission, or undefined when none is recorded.
   * @param {string} commissionId
   * @returns {Promise<string | undefined>}
   */
  async function ownerOf(commissionId) {
    let path
    try {
      path = ownerPath(commissionId)
    } catch {
      return undefined
    }
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8'))
      return typeof parsed?.owner === 'string' && parsed.owner !== '' ? parsed.owner : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Bind a commission id to its uploading principal before the publish that
   * references it arrives. A different uploader is refused; the same uploader
   * may retry (for example after a quota or transport failure).
   * @param {string} commissionId
   * @param {string} ownerId - authenticated uploader principal id.
   * @returns {Promise<string>} the bound owner.
   */
  async function claimUploadOwner(commissionId, ownerId) {
    const owner = typeof ownerId === 'string' ? ownerId.trim() : ''
    if (owner === '') {
      throw Object.assign(new Error('blob 上传缺少上传者身份'), { code: 'blob-owner' })
    }
    const path = ownerPath(commissionId)
    return await withLock(async () => {
      const existing = await ownerOf(commissionId)
      if (existing !== undefined) {
        if (existing !== owner) {
          throw Object.assign(new Error(`委托 ${commissionId} 的 blob 属于另一个节点`), { code: 'blob-owner' })
        }
        return existing
      }
      await mkdir(ownerDir, { recursive: true, mode: 0o700 })
      const temp = join(ownerDir, `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`)
      try {
        await writeFile(temp, `${JSON.stringify({ owner })}\n`, { mode: 0o600 })
        await rename(temp, path)
      } catch (error) {
        await unlink(temp).catch(() => {})
        throw error
      }
      return owner
    })
  }

  /**
   * Stream one source into the commission's store. The digest is computed from
   * the bytes, never trusted from the caller; a source over the limit is
   * rejected and its temporary file removed.
   * @param {string} commissionId - commission that owns the file.
   * @param {AsyncIterable<Uint8Array>} data - file bytes.
   * @param {{ signal?: AbortSignal, limit?: number }} [options]
   * @returns {Promise<StoredBlob>}
   */
  async function put(commissionId, data, { signal, limit = maxFileBytes } = {}) {
    const dir = commissionDir(commissionId)
    await mkdir(tempDir, { recursive: true, mode: 0o700 })
    const temp = join(tempDir, `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
    const handle = await open(temp, 'w', 0o600)
    const hash = createHash('sha256')
    let bytes = 0
    try {
      try {
        for await (const chunk of data) {
          signal?.throwIfAborted()
          const buffer = Buffer.from(chunk)
          bytes += buffer.byteLength
          if (bytes > limit) {
            throw Object.assign(new Error(`文件超过 ${limit} 字节上限`), { code: 'blob-too-large' })
          }
          hash.update(buffer)
          let written = 0
          while (written < buffer.byteLength) {
            const result = await handle.write(buffer, written, buffer.byteLength - written)
            if (result.bytesWritten <= 0) throw new Error('保存文件 blob 时写入不完整')
            written += result.bytesWritten
          }
        }
      } finally {
        await handle.close().catch(() => {})
      }
    } catch (error) {
      await unlink(temp).catch(() => {})
      throw error
    }
    const digest = `sha256:${hash.digest('hex')}`
    const target = finalPath(commissionId, digest)
    try {
      await withLock(async () => {
        const existing = await sizeOf(target)
        const usage = await commissionUsage(dir)
        if (usage - existing + bytes > maxBytesPerCommission) {
          throw Object.assign(new Error(`委托 blob 配额超限（${maxBytesPerCommission} 字节）`), { code: 'blob-quota' })
        }
        const total = await totalUsage()
        if (total - existing + bytes > maxTotalBytes) {
          throw Object.assign(new Error(`本机 blob 总配额超限（${maxTotalBytes} 字节）`), { code: 'blob-total-quota' })
        }
        // The directory may have been removed externally between mkdir and rename.
        await mkdir(dir, { recursive: true, mode: 0o700 })
        try {
          // A concurrent upload of the same bytes may have won the rename; the
          // content is identical, so dropping the temp file is correct.
          await rename(temp, target)
        } catch (error) {
          if ((await sizeOf(target)) !== bytes) throw error
          await unlink(temp).catch(() => {})
        }
      })
    } catch (error) {
      await unlink(temp).catch(() => {})
      throw error
    }
    logger?.debug?.(`session-guild: 已为委托 ${commissionId} 存储文件 ${digest}（${bytes} 字节）`)
    return { digest, bytes, path: target }
  }

  /**
   * @param {string} path
   * @returns {Promise<number>}
   */
  async function sizeOf(path) {
    try {
      return (await stat(path)).size
    } catch {
      return 0
    }
  }

  /**
   * Store one source descriptor (attachment or path) under a commission.
   * @param {string} commissionId
   * @param {import('../../types/domain.js').FileSource} source
   * @param {{ attachments?: object, fs?: object, signal?: AbortSignal }} deps
   * @returns {Promise<StoredBlob>}
   */
  async function putSource(commissionId, source, { attachments, fs, signal }) {
    return await put(
      commissionId,
      /** @type {AsyncIterable<Uint8Array>} */ (files.openSource({ attachments, fs, source, signal })),
      { signal },
    )
  }

  /**
   * Store a local file by path.
   * @param {string} commissionId
   * @param {string} path
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<StoredBlob>}
   */
  async function putFile(commissionId, path, { signal } = {}) {
    return await put(commissionId, createReadStream(path, signal === undefined ? {} : { signal }), { signal })
  }

  /**
   * Resolve one stored file for a commission. Missing files are `undefined`,
   * not an error, so a caller can answer 404 without leaking filesystem detail.
   * @param {string} commissionId
   * @param {string} digest
   * @returns {Promise<string | undefined>}
   */
  async function getPath(commissionId, digest) {
    if (!common.isDigest(digest)) return undefined
    try {
      const path = finalPath(commissionId, digest)
      const info = await stat(path)
      return info.isFile() ? path : undefined
    } catch {
      return undefined
    }
  }

  return { root, put, putSource, putFile, getPath, commissionDir, ownerOf, claimUploadOwner }
}

export const blobs = Object.freeze({ defaultBlobDir, createBlobStore })
