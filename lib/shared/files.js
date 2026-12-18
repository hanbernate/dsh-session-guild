/**
 * File sources carried by a commission: the user's attached files or explicit
 * paths named by the model.
 *
 * DSH exposes a user-attached file to the model as a `file` content block plus
 * a handle text naming a read-only copy under `$DSH_HOME/attachments`. The
 * block itself never reaches the provider. This module turns those blocks (or
 * explicit paths in the calling session's execution world) into ordered byte
 * streams and stages them into another Session through `ctx.fileUploads`, so a
 * agent receives real file attachments instead of a path that may not
 * exist on its machine.
 *
 * There is no sandbox bypass here: explicit paths resolve through `ctx.fs` when
 * the deployment mounts it, and attachment bytes come from `ctx.attachments`.
 * The staged copy is read-only; a agent that needs to modify a file copies
 * it first, exactly like a file the user attached itself.
 * @module dsh-session-guild/lib/shared/files
 */

import { createReadStream } from 'node:fs'
import { stat as statFile } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'

/** One read from a filesystem-backed source. Chunked so a large file is never buffered whole. */
const READ_CHUNK_BYTES = 1024 * 1024

/** Defaults applied when the row config leaves a limit out. */
const FILE_LIMITS = Object.freeze({
  maxFileBytes: 64 * 1024 * 1024,
  maxFilesPerSet: 20,
  maxFileSetBytes: 256 * 1024 * 1024,
})

/**
 * Resolve the configured limits from normalized receiver settings.
 * @param {{ maxFileBytes?: number, maxFilesPerSet?: number, maxFileSetBytes?: number } | undefined} receiver
 * @returns {{ maxFileBytes: number, maxFilesPerSet: number, maxFileSetBytes: number }}
 */
function fileLimitsOf(receiver) {
  const pick = (value, fallback) => (Number.isSafeInteger(value) && value > 0 ? value : fallback)
  return {
    maxFileBytes: pick(receiver?.maxFileBytes, FILE_LIMITS.maxFileBytes),
    maxFilesPerSet: pick(receiver?.maxFilesPerSet, FILE_LIMITS.maxFilesPerSet),
    maxFileSetBytes: pick(receiver?.maxFileSetBytes, FILE_LIMITS.maxFileSetBytes),
  }
}

/** Human byte size for notes and fallback text. */
function formatBytes(bytes) {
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
function normalizeFileArgument(value, label = 'files') {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    throw new Error(`${label} 必须是绝对路径数组`)
  }
  const paths = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error(`${label} 的每一项必须是非空的绝对路径`)
    }
    const path = entry.trim()
    if (!isAbsolute(path)) {
      throw new Error(`${label} 的条目 "${path}" 必须是绝对路径`)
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
function attachedFiles(session) {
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
function fallbackPathOf(attachments, source) {
  if (source.kind === 'attachment') {
    try {
      const path = attachments?.fileHostPath?.(source.ref)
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
 *   attachments?: object,
 *   fs?: object,
 *   session: object | undefined,
 *   files: unknown,
 *   limits: { maxFileBytes: number, maxFilesPerSet: number, maxFileSetBytes: number },
 *   label?: string,
 * }} deps
 * @returns {Promise<{ sources: FileSource[], autoForwarded: boolean }>}
 */
async function resolveSources({ attachments, fs, session, files, limits, label = 'files' }) {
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
    for (const path of explicit) {
      const name = basename(path)
      if (fs?.resolve !== undefined && fs?.stat !== undefined) {
        const target = await fs.resolve(path)
        const info = await fs.stat(target)
        if (info === undefined) throw new Error(`找不到文件：${path}`)
        if (info.type !== 'file') throw new Error(`不是普通文件：${path}`)
        sources.push({ kind: 'path', path, name, ...(info.size === undefined ? {} : { bytes: info.size }) })
        continue
      }
      const info = await statFile(path)
      if (!info.isFile()) throw new Error(`不是普通文件：${path}`)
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
  enforceFileLimits(unique, limits)
  return { sources: unique, autoForwarded }
}

/** Reject a source set over the configured count/byte limits. */
function enforceFileLimits(sources, limits) {
  if (sources.length > limits.maxFilesPerSet) {
    throw new Error(`文件数量过多：${sources.length} > ${limits.maxFilesPerSet}（receiver.maxFilesPerSet）`)
  }
  let total = 0
  for (const source of sources) {
    if (source.bytes === undefined) continue
    if (source.bytes > limits.maxFileBytes) {
      throw new Error(
        `文件 ${source.name} 为 ${formatBytes(source.bytes)}；单文件上限为 ${formatBytes(limits.maxFileBytes)}（receiver.maxFileBytes）`,
      )
    }
    total += source.bytes
  }
  if (total > limits.maxFileSetBytes) {
    throw new Error(
      `文件合计 ${formatBytes(total)}；单次请求上限为 ${formatBytes(limits.maxFileSetBytes)}（receiver.maxFileSetBytes）`,
    )
  }
}

/**
 * Open one source as an async byte stream in the calling session's execution
 * world. The stream is never fully buffered by this module.
 * @param {{ attachments?: object, fs?: object, source: FileSource, signal?: AbortSignal }} deps
 * @returns {AsyncIterable<Uint8Array>}
 */
function openSource({ attachments, fs, source, signal }) {
  if (source.kind === 'attachment') {
    if (typeof attachments?.readFileStream !== 'function') {
      throw new Error('此宿主无法读取已存储的附件（缺少 ctx.attachments.readFileStream）')
    }
    return attachments.readFileStream(source.ref, signal)
  }
  if (fs?.resolve !== undefined && fs?.readByteRange !== undefined) {
    return readByteRanges(fs, source.path, signal)
  }
  return createReadStream(source.path, signal === undefined ? {} : { signal })
}

/** Chunked read through `ctx.fs`, so the deployment's execution world decides readability. */
async function* readByteRanges(fs, path, signal) {
  const target = await fs.resolve(path, signal === undefined ? undefined : { signal })
  const info = await fs.stat(target, signal)
  if (info === undefined) throw new Error(`找不到文件：${path}`)
  if (info.type !== 'file') throw new Error(`不是普通文件：${path}`)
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
 *   fileUploads?: object,
 *   attachments?: object,
 *   fs?: object,
 *   sessionId: string,
 *   sources: FileSource[],
 *   signal?: AbortSignal,
 * }} deps
 * @returns {Promise<{ parts: object[], files: object[] } | undefined>}
 */
async function stageSources({ fileUploads, attachments, fs, sessionId, sources, signal }) {
  if (sources.length === 0) return { parts: [], files: [] }
  const uploads = fileUploads
  if (typeof uploads?.uploadStream !== 'function') return undefined
  const parts = []
  const files = []
  for (const source of sources) {
    const uploaded = await uploads.uploadStream({
      sessionId,
      data: openSource({ attachments, fs, source, signal }),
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
 * when the agent shares this machine (the paths are local).
 * @param {{ attachments?: object, sources: FileSource[], reason: string }} deps
 * @returns {string[]} body lines.
 */
function fallbackFileLines({ attachments, sources, reason }) {
  if (sources.length === 0) return []
  const lines = ['', `附件（未作为附件投递：${reason}）：`]
  for (const source of sources) {
    const size = formatBytes(source.bytes)
    lines.push(`- ${fallbackPathOf(attachments, source)}${size === undefined ? '' : `（${size}）`}`)
  }
  return lines
}


/**
 * "N 个文件（name、name…）" for notes and result text.
 * @param {Array<{ name: string, bytes?: number }>} files
 * @returns {string}
 */
function filesSummary(files) {
  const names = files.map(file => file.name)
  const shown = names.slice(0, 3).join('、')
  return `${names.length} 个文件${names.length === 0 ? '' : `（${shown}${names.length > 3 ? '…' : ''}）`}`
}

/** Public helpers and constants for this module. */
export const files = Object.freeze({
  FILE_LIMITS,
  fileLimitsOf,
  formatBytes,
  normalizeFileArgument,
  attachedFiles,
  resolveSources,
  enforceFileLimits,
  openSource,
  stageSources,
  fallbackFileLines,
  filesSummary,
})
