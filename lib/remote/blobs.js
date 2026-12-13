/**
 * Content-addressed file storage for peer transfers.
 *
 * A peer upload and a report file both need bytes to exist on the receiving
 * node between two requests: the publisher uploads before publishing, and the
 * contractor writes report files before announcing the report. This store
 * keeps those bytes below `$DSH_HOME/session-guild/blobs/<peerId>/<sha256>`,
 * keyed by the peer allowed to read them:
 *
 * - a quest file uploaded by the publisher lives under that publisher's id and
 *   is staged into the contractor session by the receiver itself;
 * - a report file written by the contractor lives under the *initiating*
 *   peer's id, so that peer can fetch it with its own credentials.
 *
 * The store is a bounded cache, not quest state: entries expire after
 * `blobTtlMs` and a per-peer byte budget bounds disk use. Nothing here is
 * model-visible; only metadata travels in the protocol.
 * @module dsh-session-guild/lib/remote/blobs
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, readdir, rename, rm, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { openSource } from '../files.js'

/** `sha256:<64 lowercase hex>` — the only digest spelling the protocol accepts. */
const DIGEST = /^sha256:[a-f0-9]{64}$/u
/** Peer ids are config-validated; this is the second line of defence for a path segment. */
const PEER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u

/** Default root under the Harness home. */
export function defaultBlobDir() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(home, 'session-guild', 'blobs')
}

/**
 * Whether one string is a well-formed content digest.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isDigest(value) {
  return typeof value === 'string' && DIGEST.test(value)
}

/** Bytes of one peer's namespace, or 0 when it does not exist yet. */
async function peerUsage(dir) {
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
 * @param {{
 *   root?: string,
 *   ttlMs?: number,
 *   maxFileBytes?: number,
 *   maxBytesPerPeer?: number,
 *   logger?: object,
 * }} [options]
 */
export function createBlobStore({
  root = defaultBlobDir(),
  ttlMs = 7 * 24 * 60 * 60 * 1000,
  maxFileBytes = 64 * 1024 * 1024,
  maxBytesPerPeer = 2 * 1024 * 1024 * 1024,
  logger,
} = {}) {
  /** Temp directory beside the peer namespaces; never served. */
  const tempDir = join(root, '.tmp')

  function peerDir(peerId) {
    const id = String(peerId ?? '')
    if (!PEER_ID.test(id)) throw new Error(`invalid peer id for blob storage: "${id}"`)
    return join(root, id)
  }

  function finalPath(peerId, digest) {
    if (!isDigest(digest)) throw new Error(`invalid file digest: "${String(digest)}"`)
    return join(peerDir(peerId), digest.slice('sha256:'.length))
  }

  /**
   * Stream one source into the store. The digest is computed from the bytes,
   * never trusted from the caller; a source over the limit is rejected and its
   * temporary file removed.
   * @param {string} peerId - namespace that may read the file.
   * @param {AsyncIterable<Uint8Array>} data - file bytes.
   * @param {{ signal?: AbortSignal, limit?: number }} [options]
   * @returns {Promise<{ digest: string, bytes: number, path: string }>}
   */
  async function put(peerId, data, { signal, limit = maxFileBytes } = {}) {
    const dir = peerDir(peerId)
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
          throw Object.assign(new Error(`file exceeds the ${limit}-byte limit`), { code: 'blob-too-large' })
        }
        hash.update(buffer)
        let written = 0
        while (written < buffer.byteLength) {
          const result = await handle.write(buffer, written, buffer.byteLength - written)
          if (result.bytesWritten <= 0) throw new Error('short write while storing a file blob')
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
    const target = finalPath(peerId, digest)
    const usage = await peerUsage(dir)
    if (usage - (await sizeOf(target)) + bytes > maxBytesPerPeer) {
      await unlink(temp).catch(() => {})
      throw Object.assign(new Error(`peer blob budget exceeded (${maxBytesPerPeer} bytes)`), { code: 'blob-quota' })
    }
    // `prune` removes empty peer directories; a directory created a moment ago
    // may have been swept before this rename. Recreate it right before use.
    await mkdir(dir, { recursive: true, mode: 0o700 })
    try {
      // A concurrent upload of the same bytes may have won the rename; the
      // content is identical, so dropping the temp file is correct.
      await rename(temp, target)
    } catch (error) {
      await unlink(temp).catch(() => {})
      if ((await sizeOf(target)) !== bytes) throw error
    }
    logger?.debug?.(`session-guild: stored file ${digest} (${bytes} bytes) for peer ${peerId}`)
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
   * Store one source descriptor (attachment or path) under a peer namespace.
   * @param {string} peerId
   * @param {import('../files.js').FileSource} source
   * @param {{ host: object, signal?: AbortSignal }} deps
   * @returns {Promise<{ digest: string, bytes: number, path: string }>}
   */
  async function putSource(peerId, source, { host, signal }) {
    return await put(peerId, openSource({ host, source, signal }), { signal })
  }

  /**
   * Store a local file by path.
   * @param {string} peerId
   * @param {string} path
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<{ digest: string, bytes: number, path: string }>}
   */
  async function putFile(peerId, path, { signal } = {}) {
    return await put(peerId, createReadStream(path, signal === undefined ? {} : { signal }), { signal })
  }

  /**
   * Resolve one stored file for a peer. Missing files are `undefined`, not an
   * error, so a caller can answer 404 without leaking filesystem detail.
   * @param {string} peerId
   * @param {string} digest
   * @returns {Promise<string | undefined>}
   */
  async function getPath(peerId, digest) {
    if (!isDigest(digest)) return undefined
    try {
      const info = await stat(finalPath(peerId, digest))
      return info.isFile() ? finalPath(peerId, digest) : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Delete expired entries (and their now-empty peer directories).
   * @param {number} [now]
   */
  async function prune(now = Date.now()) {
    let peers
    try {
      peers = await readdir(root, { withFileTypes: true })
    } catch {
      return
    }
    for (const peer of peers) {
      if (!peer.isDirectory() || peer.name === '.tmp') continue
      const dir = join(root, peer.name)
      let files
      try {
        files = await readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const file of files) {
        if (!file.isFile()) continue
        const path = join(dir, file.name)
        try {
          const info = await stat(path)
          if (now - info.mtimeMs > ttlMs) await unlink(path)
        } catch {
          // Already gone.
        }
      }
      try {
        if ((await readdir(dir)).length === 0) await rm(dir, { recursive: true, force: true })
      } catch {
        // Best effort.
      }
    }
    // Temp files from a crashed transfer are never valid after the TTL either.
    try {
      for (const name of await readdir(tempDir)) {
        const path = join(tempDir, name)
        try {
          const info = await stat(path)
          if (now - info.mtimeMs > ttlMs) await unlink(path)
        } catch {
          // Already gone.
        }
      }
    } catch {
      // No temp directory yet.
    }
  }

  return { root, put, putSource, putFile, getPath, prune, peerDir }
}
