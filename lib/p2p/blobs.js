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
import { mkdir, open, readdir, rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { files } from '../shared/files.js'
import { common } from '../shared/common.js'

/** Default root under the Harness home. */
function defaultBlobDir() {
  return join(common.harnessHome(), 'session-guild', 'blobs')
}

/** Bytes of one commission's directory, or 0 when it does not exist yet. */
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

/** Safe directory name for one commission id. */
function commissionDirName(commissionId) {
  const id = String(commissionId ?? '')
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(id)) {
    throw new Error(`blob 存储的委托 id 无效："${id}"`)
  }
  // `:` is valid in a commission id but not in a Windows path segment.
  return encodeURIComponent(id)
}

/**
 * @param {{
 *   root?: string,
 *   maxFileBytes?: number,
 *   maxBytesPerCommission?: number,
 *   logger?: object,
 * }} [options]
 */
function createBlobStore({
  root = defaultBlobDir(),
  maxFileBytes = 64 * 1024 * 1024,
  maxBytesPerCommission = 2 * 1024 * 1024 * 1024,
  logger,
} = {}) {
  /** Temp directory for in-flight uploads; never served and never swept by the plugin. */
  const tempDir = join(root, '.tmp')

  function commissionDir(commissionId) {
    return join(root, commissionDirName(commissionId))
  }

  function finalPath(commissionId, digest) {
    if (!common.isDigest(digest)) throw new Error(`文件摘要无效："${String(digest)}"`)
    return join(commissionDir(commissionId), digest.slice('sha256:'.length))
  }

  /**
   * Stream one source into the commission's store. The digest is computed from
   * the bytes, never trusted from the caller; a source over the limit is
   * rejected and its temporary file removed.
   * @param {string} commissionId - commission that owns the file.
   * @param {AsyncIterable<Uint8Array>} data - file bytes.
   * @param {{ signal?: AbortSignal, limit?: number }} [options]
   * @returns {Promise<{ digest: string, bytes: number, path: string }>}
   */
  async function put(commissionId, data, { signal, limit = maxFileBytes } = {}) {
    const dir = commissionDir(commissionId)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await mkdir(tempDir, { recursive: true, mode: 0o700 })
    const temp = join(tempDir, `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
    const handle = await open(temp, 'w', 0o600)
    const hash = createHash('sha256')
    let bytes = 0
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
    } catch (error) {
      await handle.close().catch(() => {})
      await unlink(temp).catch(() => {})
      throw error
    }
    await handle.close()
    const digest = `sha256:${hash.digest('hex')}`
    const target = finalPath(commissionId, digest)
    const usage = await commissionUsage(dir)
    if (usage - (await sizeOf(target)) + bytes > maxBytesPerCommission) {
      await unlink(temp).catch(() => {})
      throw Object.assign(new Error(`委托 blob 配额超限（${maxBytesPerCommission} 字节）`), { code: 'blob-quota' })
    }
    // The directory may have been removed externally between mkdir and rename.
    await mkdir(dir, { recursive: true, mode: 0o700 })
    try {
      // A concurrent upload of the same bytes may have won the rename; the
      // content is identical, so dropping the temp file is correct.
      await rename(temp, target)
    } catch (error) {
      await unlink(temp).catch(() => {})
      if ((await sizeOf(target)) !== bytes) throw error
    }
    logger?.debug?.(`session-guild: 已为委托 ${commissionId} 存储文件 ${digest}（${bytes} 字节）`)
    return { digest, bytes, path: target }
  }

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
   * @param {import('../shared/files.js').FileSource} source
   * @param {{ attachments?: object, fs?: object, signal?: AbortSignal }} deps
   * @returns {Promise<{ digest: string, bytes: number, path: string }>}
   */
  async function putSource(commissionId, source, { attachments, fs, signal }) {
    return await put(commissionId, files.openSource({ attachments, fs, source, signal }), { signal })
  }

  /**
   * Store a local file by path.
   * @param {string} commissionId
   * @param {string} path
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<{ digest: string, bytes: number, path: string }>}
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

  return { root, put, putSource, putFile, getPath, commissionDir }
}

export const blobs = Object.freeze({ defaultBlobDir, createBlobStore })
