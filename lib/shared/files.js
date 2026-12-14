/**
 * File sources carried by a quest: the user's attached files or explicit
 * paths named by the model.
 *
 * DSH exposes a user-attached file to the model as a `file` content block plus
 * a handle text naming a read-only copy under `$DSH_HOME/attachments`. The
 * block itself never reaches the provider. This module turns those blocks (or
 * explicit paths in the calling session's execution world) into ordered byte
 * streams and stages them into another Session through `ctx.fileUploads`, so a
 * contractor receives real file attachments instead of a path that may not
 * exist on its machine.
 *
 * There is no sandbox bypass here: explicit paths resolve through `ctx.fs` when
 * the deployment mounts it, and attachment bytes come from `ctx.attachments`.
 * The staged copy is read-only; a contractor that needs to modify a file copies
 * it first, exactly like a file the user attached itself.
 * @module dsh-session-guild/lib/shared/files
 */

import { createReadStream } from 'node:fs'
import { stat as statFile } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'

/** One read from a filesystem-backed source. Chunked so a large file is never buffered whole. */
const READ_CHUNK_BYTES = 1024 * 1024

/** Defaults applied when the row config leaves a limit out. */
export const FILE_LIMITS = Object.freeze({
  maxFileBytes: 64 * 1024 * 1024,
  maxFilesPerSet: 20,
  maxFileSetBytes: 256 * 1024 * 1024,
})

/**
 * Resolve the configured limits from normalized receiver settings.
 * @param {{ maxFileBytes?: number, maxFilesPerSet?: number, maxFileSetBytes?: number } | undefined} receiver
 * @returns {{ maxFileBytes: number, maxFilesPerSet: number, maxFileSetBytes: number }}
 */
export function fileLimitsOf(receiver) {
  const pick = (value, fallback) => (Number.isSafeInteger(value) && value > 0 ? value : fallback)
  return {
    maxFileBytes: pick(receiver?.maxFileBytes, FILE_LIMITS.maxFileBytes),
    maxFilesPerSet: pick(receiver?.maxFilesPerSet, FILE_LIMITS.maxFilesPerSet),
    maxFileSetBytes: pick(receiver?.maxFileSetBytes, FILE_LIMITS.maxFileSetBytes),
  }
}

/** Human byte size for notes and fallback text. */
export function formatBytes(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) return undefined
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = units[0]
  for (let index = 1; index < units.length && value >= 1024; index += 1) {
    value /= 1024
    unit = units[index]
  }
  return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${unit}`
}

/**
 * Normalize one optional `files` tool argument. An empty array means "none"
 * and is different from omission (which auto-forwards attachments).
 * @param {unknown} value - raw argument.
 * @param {string} [label] - argument name for errors.
 * @returns {string[] | undefined} absolute paths, or undefined when omitted.
 */
export function normalizeFileArgument(value, label = 'files') {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array of absolute paths`)
  }
  const paths = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error(`${label} entries must be non-empty absolute paths`)
    }
    const path = entry.trim()
    if (!isAbsolute(path)) {
      throw new Error(`${label} entry "${path}" must be an absolute path`)
    }
    paths.push(path)
  }
  return paths
}

/**
 * Files attached to the newest user message, in message order. This is the
 * set a "files omitted" publish/append forwards.
 * @param {{ deriveMessages?: () => unknown } | undefined} session - calling Session.
 * @returns {Array<object>} durable file attachment references.
 */
export function attachedFiles(session) {
  const messages = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : undefined
  if (!Array.isArray(messages)) return []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    const refs = []
    for (const block of message.content ?? []) {
      if (block?.type === 'file' && block.attachment !== undefined) refs.push(block.attachment)
    }
    return refs
  }
  return []
}

/**
 * One source descriptor. `bytes` may be undefined when the provider cannot
 * report it yet; it is filled in after staging.
 * @typedef {{ kind: 'attachment', ref: object, name: string, bytes?: number }
 *   | { kind: 'path', path: string, name: string, bytes?: number }} FileSource
 */

/** The display path used by the fallback text (no bytes are copied on that path). */
function fallbackPathOf(host, source) {
  if (source.kind === 'attachment') {
    try {
      const path = host.attachments?.()?.fileHostPath?.(source.ref)
      if (typeof path === 'string' && path !== '') return path
    } catch {
      // A provider without host paths falls back to the display name.
    }
    return source.ref.name
  }
  return source.path
}

/**
 * Resolve the files one call carries.
 *
 * - `files` omitted: the newest user message's attachments (auto-forward).
 * - `files: []`: nothing.
 * - `files: [absolute paths]`: exactly those, stat'ed in the execution world.
 *
 * Every failure happens before anything is created or delivered.
 * @param {{
 *   host: object,
 *   session: object | undefined,
 *   files: unknown,
 *   limits: { maxFileBytes: number, maxFilesPerSet: number, maxFileSetBytes: number },
 *   label?: string,
 * }} deps
 * @returns {Promise<{ sources: FileSource[], autoForwarded: boolean }>}
 */
export async function resolveSources({ host, session, files, limits, label = 'files' }) {
  const explicit = normalizeFileArgument(files, label)
  const autoForwarded = explicit === undefined
  const sources = []

  if (explicit === undefined) {
    for (const ref of attachedFiles(session)) {
      sources.push({
        kind: 'attachment',
        ref,
        name: typeof ref.name === 'string' && ref.name !== '' ? ref.name : 'file',
        ...(Number.isSafeInteger(ref.bytes) && ref.bytes >= 0 ? { bytes: ref.bytes } : {}),
      })
    }
  } else {
    const fs = host.fs?.()
    for (const path of explicit) {
      const name = basename(path)
      if (fs?.resolve !== undefined && fs?.stat !== undefined) {
        const target = await fs.resolve(path)
        const info = await fs.stat(target)
        if (info === undefined) throw new Error(`file not found: ${path}`)
        if (info.type !== 'file') throw new Error(`not a regular file: ${path}`)
        sources.push({ kind: 'path', path, name, ...(info.size === undefined ? {} : { bytes: info.size }) })
        continue
      }
      const info = await statFile(path)
      if (!info.isFile()) throw new Error(`not a regular file: ${path}`)
      sources.push({ kind: 'path', path, name, bytes: info.size })
    }
  }

  // The same attached file named twice must not become two chips; explicit
  // paths are deduped by their exact spelling.
  const seen = new Set()
  const unique = []
  for (const source of sources) {
    const key = source.kind === 'attachment'
      ? `attachment:${String(source.ref.attachmentId)}`
      : `path:${source.path}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(source)
  }
  enforceLimits(unique, limits)
  return { sources: unique, autoForwarded }
}

/** Reject a source set over the configured count/byte limits. */
function enforceLimits(sources, limits) {
  if (sources.length > limits.maxFilesPerSet) {
    throw new Error(`too many files: ${sources.length} > ${limits.maxFilesPerSet} (receiver.maxFilesPerSet)`)
  }
  let total = 0
  for (const source of sources) {
    if (source.bytes === undefined) continue
    if (source.bytes > limits.maxFileBytes) {
      throw new Error(
        `file ${source.name} is ${formatBytes(source.bytes)}; the per-file limit is ${formatBytes(limits.maxFileBytes)} (receiver.maxFileBytes)`,
      )
    }
    total += source.bytes
  }
  if (total > limits.maxFileSetBytes) {
    throw new Error(
      `files total ${formatBytes(total)}; the per-request limit is ${formatBytes(limits.maxFileSetBytes)} (receiver.maxFileSetBytes)`,
    )
  }
}

/**
 * Open one source as an async byte stream in the calling session's execution
 * world. The stream is never fully buffered by this module.
 * @param {{ host: object, source: FileSource, signal?: AbortSignal }} deps
 * @returns {AsyncIterable<Uint8Array>}
 */
export function openSource({ host, source, signal }) {
  if (source.kind === 'attachment') {
    const attachments = host.attachments?.()
    if (typeof attachments?.readFileStream !== 'function') {
      throw new Error('this host cannot read its stored attachments (ctx.attachments.readFileStream is missing)')
    }
    return attachments.readFileStream(source.ref, signal)
  }
  const fs = host.fs?.()
  if (fs?.resolve !== undefined && fs?.readByteRange !== undefined) {
    return readByteRanges(fs, source.path, signal)
  }
  return createReadStream(source.path, signal === undefined ? {} : { signal })
}

/** Chunked read through `ctx.fs`, so the deployment's execution world decides readability. */
async function* readByteRanges(fs, path, signal) {
  const target = await fs.resolve(path, signal === undefined ? undefined : { signal })
  const info = await fs.stat(target, signal)
  if (info === undefined) throw new Error(`file not found: ${path}`)
  if (info.type !== 'file') throw new Error(`not a regular file: ${path}`)
  let offset = 0
  for (;;) {
    const chunk = await fs.readByteRange(target, { offset, length: READ_CHUNK_BYTES }, signal)
    if (chunk.byteLength === 0) return
    offset += chunk.byteLength
    yield chunk
  }
}

/**
 * Stage every source into one Session through the host's own upload path and
 * return the file content parts plus durable metadata.
 *
 * `undefined` means this host has no `fileUploads` service; the caller falls
 * back to paths in the delivered text.
 * @param {{
 *   host: object,
 *   sessionId: string,
 *   sources: FileSource[],
 *   signal?: AbortSignal,
 * }} deps
 * @returns {Promise<{ parts: object[], files: object[] } | undefined>}
 */
export async function stageSources({ host, sessionId, sources, signal }) {
  if (sources.length === 0) return { parts: [], files: [] }
  const uploads = host.fileUploads?.()
  if (typeof uploads?.uploadStream !== 'function') return undefined
  const parts = []
  const files = []
  for (const source of sources) {
    const uploaded = await uploads.uploadStream({
      sessionId,
      data: openSource({ host, source, signal }),
      ...(source.name === '' ? {} : { name: source.name }),
      ...(signal === undefined ? {} : { signal }),
    })
    parts.push({ type: 'file', receiptId: uploaded.receiptId })
    files.push({
      name: uploaded.file.name,
      bytes: uploaded.file.bytes,
      sha256: String(uploaded.file.attachmentId),
    })
  }
  return { parts, files }
}


/**
 * A text section that names the files instead of attaching them. Only valid
 * when the contractor shares this machine (the paths are local).
 * @param {{ host: object, sources: FileSource[], reason: string }} deps
 * @returns {string[]} body lines.
 */
export function fallbackFileLines({ host, sources, reason }) {
  if (sources.length === 0) return []
  const lines = ['', `附件（未作为附件投递：${reason}）：`]
  for (const source of sources) {
    const size = formatBytes(source.bytes)
    lines.push(`- ${fallbackPathOf(host, source)}${size === undefined ? '' : `（${size}）`}`)
  }
  return lines
}


/**
 * "N 个文件（name、name…）" for notes and result text.
 * @param {Array<{ name: string, bytes?: number }>} files
 * @returns {string}
 */
export function filesSummary(files) {
  const names = files.map(file => file.name)
  const shown = names.slice(0, 3).join('、')
  return `${names.length} 个文件${names.length === 0 ? '' : `（${shown}${names.length > 3 ? '…' : ''}）`}`
}
