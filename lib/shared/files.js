/**
 * Files carried by a commission: byte sources, protocol-agnostic file
 * references, the shared model-facing schema, and the protocol export/pull
 * flow.
 *
 * This module exports four namespaces:
 * - `files`: resolve file sources (attachments or explicit paths), enforce
 *   limits, open byte streams, stage them into a Session through
 *   `ctx.fileUploads`, and render fallback text / summaries.
 * - `fileRefs`: normalize `{ name, bytes?, sha256?, location }` references and
 *   locations. The envelope is structural; protocol-specific data lives in
 *   `location.extra` and is never interpreted here.
 * - `fileSchema`: JSON schema shared by the model-facing commission/report
 *   tools. `location.extra` is intentionally untyped.
 * - `fileFlow`: export local sources through the registered file protocols,
 *   pull references back into sources, and stage the pulled bytes.
 * @module dsh-session-guild/lib/shared/files
 */

import { createReadStream } from 'node:fs'
import { stat as statFile } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import { common } from './common.js'

/** @typedef {import('../../types/domain.js').FileSource} FileSource */
/** @typedef {import('../../types/domain.js').FileRef} FileRef */
/** @typedef {import('../../types/domain.js').FileLocation} FileLocation */
/** @typedef {import('../../types/domain.js').FileLimits} FileLimits */
/** @typedef {import('../../types/domain.js').FilePart} FilePart */
/** @typedef {import('../../types/domain.js').StagedFile} StagedFile */
/** @typedef {import('../../types/host.js').AttachmentRef} AttachmentRef */
/** @typedef {import('../../types/host.js').AttachmentsService} AttachmentsService */
/** @typedef {import('../../types/host.js').FsService} FsService */
/** @typedef {import('../../types/host.js').FileUploadsService} FileUploadsService */
/** @typedef {FileUploadsService & { uploadStream: NonNullable<FileUploadsService['uploadStream']> }} FileUploadsWithStream */
/** @typedef {{ name: string, bytes?: number, sha256?: string, location?: FileLocation }} FileRefDraft */

/**
 * Whether the host exposes the upload path needed to stage files.
 * @param {unknown} fileUploads - host `ctx.fileUploads`, when mounted.
 * @returns {fileUploads is FileUploadsWithStream}
 */
function hasFileUploads(fileUploads) {
  const candidate = /** @type {FileUploadsService | undefined} */ (fileUploads)
  return typeof candidate?.uploadStream === 'function'
}

/* -------------------------------------------------------------------------- */
/* files: byte sources, limits and staging                                     */
/* -------------------------------------------------------------------------- */

/**
 * Byte sources: the user's attached files or explicit paths named by the
 * model, with limits, streaming reads and staging into another Session.
 *
 * DSH exposes a user-attached file to the model as a `file` content block plus
 * a handle text naming a read-only copy under `$DSH_HOME/attachments`. The
 * block itself never reaches the provider. This namespace turns those blocks
 * (or explicit paths in the calling session's execution world) into ordered
 * byte streams and stages them into another Session through `ctx.fileUploads`,
 * so an agent receives real file attachments instead of a path that may not
 * exist on its machine.
 *
 * There is no sandbox bypass here: explicit paths resolve through `ctx.fs` when
 * the deployment mounts it, and attachment bytes come from `ctx.attachments`.
 * The staged copy is read-only; an agent that needs to modify a file copies it
 * first, exactly like a file the user attached itself.
 */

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
 * @returns {FileLimits}
 */
function fileLimitsOf(receiver) {
  return {
    maxFileBytes: common.positiveInteger(receiver?.maxFileBytes, FILE_LIMITS.maxFileBytes),
    maxFilesPerSet: common.positiveInteger(receiver?.maxFilesPerSet, FILE_LIMITS.maxFilesPerSet),
    maxFileSetBytes: common.positiveInteger(receiver?.maxFileSetBytes, FILE_LIMITS.maxFileSetBytes),
  }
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
  /** @type {string[]} */
  const paths = []
  for (const entry of value) {
    const path = common.textOf(entry, true, '')
    if (path === '') {
      throw new Error(`${label} 的每一项必须是非空的绝对路径`)
    }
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
 * @param {import('../../types/host.js').SessionLike | undefined} session - calling Session.
 * @returns {AttachmentRef[]} durable file attachment references.
 */
function attachedFiles(session) {
  const messages = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : undefined
  if (!Array.isArray(messages)) return []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    /** @type {AttachmentRef[]} */
    const refs = []
    for (const block of message.content ?? []) {
      if (block?.type !== 'file') continue
      const fileBlock = /** @type {import('../../types/host.js').FileContentBlock} */ (block)
      if (fileBlock.attachment !== undefined) refs.push(fileBlock.attachment)
    }
    return refs
  }
  return []
}

/**
 * The display path used by the fallback text (no bytes are copied on that path).
 * @param {AttachmentsService | undefined} attachments - host `ctx.attachments`.
 * @param {FileSource} source - resolved source.
 * @returns {string | undefined} host path, attachment name, or explicit path.
 */
function fallbackPathOf(attachments, source) {
  if (source.kind === 'attachment') {
    try {
      const path = attachments?.fileHostPath?.(source.ref)
      if (typeof path === 'string' && path !== '') return path
    } catch {
      // A provider without host paths falls back to the display name.
    }
    const ref = /** @type {AttachmentRef} */ (source.ref)
    return ref.name
  }
  return source.path
}

/**
 * Resolve one explicit path inside the host's execution world and require a
 * regular file. `signal` is forwarded to `ctx.fs` only when present.
 * @param {FsService} fs - host `ctx.fs`.
 * @param {string} path - absolute path.
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ target: unknown, info: { type?: string, size?: number, [key: string]: unknown } }>}
 */
async function resolveRegularFile(fs, path, signal) {
  const target = signal === undefined ? await fs.resolve(path) : await fs.resolve(path, { signal })
  const info = signal === undefined ? await fs.stat(target) : await fs.stat(target, signal)
  if (info === undefined) throw new Error(`找不到文件：${path}`)
  if (info.type !== 'file') throw new Error(`不是普通文件：${path}`)
  return { target, info }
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
 *   attachments?: AttachmentsService,
 *   fs?: FsService,
 *   session?: import('../../types/host.js').SessionLike,
 *   files: unknown,
 *   limits: FileLimits,
 *   label?: string,
 * }} deps
 * @returns {Promise<{ sources: FileSource[], autoForwarded: boolean }>}
 */
async function resolveSources({ attachments, fs, session, files, limits, label = 'files' }) {
  const explicit = normalizeFileArgument(files, label)
  const autoForwarded = explicit === undefined
  /** @type {FileSource[]} */
  const sources = []

  if (explicit === undefined) {
    for (const ref of attachedFiles(session)) {
      const bytes = common.byteCountOf(ref.bytes)
      sources.push({
        kind: 'attachment',
        ref,
        name: common.textOf(ref.name) ?? 'file',
        ...(bytes === undefined ? {} : { bytes }),
      })
    }
  } else {
    for (const path of explicit) {
      const name = basename(path)
      if (fs?.resolve !== undefined && fs?.stat !== undefined) {
        const { info } = await resolveRegularFile(fs, path)
        if (info.size === undefined) {
          sources.push({ kind: 'path', path, name })
        } else {
          sources.push({ kind: 'path', path, name, bytes: info.size })
        }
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
  /** @type {FileSource[]} */
  const unique = []
  for (const source of sources) {
    let key
    if (source.kind === 'attachment') {
      const ref = /** @type {AttachmentRef} */ (source.ref)
      key = `attachment:${String(ref.attachmentId)}`
    } else {
      key = `path:${source.path}`
    }
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(source)
  }
  enforceFileLimits(unique, limits)
  return { sources: unique, autoForwarded }
}

/**
 * Reject a source set over the configured count/byte limits.
 * @param {FileSource[]} sources - resolved sources.
 * @param {FileLimits} limits - configured limits.
 */
function enforceFileLimits(sources, limits) {
  if (sources.length > limits.maxFilesPerSet) {
    throw new Error(`文件数量过多：${sources.length} > ${limits.maxFilesPerSet}（receiver.maxFilesPerSet）`)
  }
  let total = 0
  for (const source of sources) {
    if (source.bytes === undefined) continue
    if (source.bytes > limits.maxFileBytes) {
      throw new Error(
        `文件 ${source.name} 为 ${common.formatBytes(source.bytes)}；单文件上限为 ${common.formatBytes(limits.maxFileBytes)}（receiver.maxFileBytes）`,
      )
    }
    total += source.bytes
  }
  if (total > limits.maxFileSetBytes) {
    throw new Error(
      `文件合计 ${common.formatBytes(total)}；单次请求上限为 ${common.formatBytes(limits.maxFileSetBytes)}（receiver.maxFileSetBytes）`,
    )
  }
}

/**
 * Open one source as an async byte stream in the calling session's execution
 * world. The stream is never fully buffered by this module.
 * @param {{ attachments?: AttachmentsService, fs?: FsService, source: FileSource, signal?: AbortSignal }} deps
 * @returns {AsyncIterable<Uint8Array> | Promise<AsyncIterable<Uint8Array>>}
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

/**
 * Chunked read through `ctx.fs`, so the deployment's execution world decides readability.
 * @param {FsService} fs - host `ctx.fs`.
 * @param {string} path - absolute path.
 * @param {AbortSignal | undefined} signal - abort signal.
 * @returns {AsyncGenerator<Uint8Array, void, void>}
 */
async function* readByteRanges(fs, path, signal) {
  const { target } = await resolveRegularFile(fs, path, signal)
  let offset = 0
  for (;;) {
    const chunk = /** @type {Uint8Array} */ (/** @type {unknown} */ (await fs.readByteRange(target, { offset, length: READ_CHUNK_BYTES }, signal)))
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
 *   fileUploads?: FileUploadsService,
 *   attachments?: AttachmentsService,
 *   fs?: FsService,
 *   sessionId: string,
 *   sources: FileSource[],
 *   signal?: AbortSignal,
 * }} deps
 * @returns {Promise<{ parts: FilePart[], files: StagedFile[] } | undefined>}
 */
async function stageSources({ fileUploads, attachments, fs, sessionId, sources, signal }) {
  if (sources.length === 0) return { parts: [], files: [] }
  const uploads = fileUploads
  if (!hasFileUploads(uploads)) return undefined
  /** @type {FilePart[]} */
  const parts = []
  /** @type {StagedFile[]} */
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
 * @param {{ attachments?: AttachmentsService, sources: FileSource[], reason: string }} deps
 * @returns {string[]} body lines.
 */
function fallbackFileLines({ attachments, sources, reason }) {
  if (sources.length === 0) return []
  const lines = ['', `附件（未作为附件投递：${reason}）：`]
  for (const source of sources) {
    const size = common.formatBytes(source.bytes)
    lines.push(`- ${fallbackPathOf(attachments, source)}${size === undefined ? '' : `（${size}）`}`)
  }
  return lines
}

/**
 * "N 个文件（name、name…）" for notes and result text.
 * @param {Array<{ name: string, bytes?: number }>} files - file metadata.
 * @returns {string}
 */
function filesSummary(files) {
  const names = files.map(file => file.name)
  const shown = names.slice(0, 3).join('、')
  return `${names.length} 个文件${names.length === 0 ? '' : `（${shown}${names.length > 3 ? '…' : ''}）`}`
}

/** Public helpers and constants for the byte-source namespace. */
export const files = Object.freeze({
  FILE_LIMITS,
  fileLimitsOf,
  normalizeFileArgument,
  attachedFiles,
  resolveSources,
  enforceFileLimits,
  openSource,
  stageSources,
  fallbackFileLines,
  filesSummary,
})

/* -------------------------------------------------------------------------- */
/* fileRefs: reference and location normalization                              */
/* -------------------------------------------------------------------------- */

/**
 * File references carried by commissions, reports and tool results.
 *
 * A file reference describes one file and **one** location. Bytes never ride
 * the reference: `location` names a protocol and holds whatever that protocol
 * needs in `extra`. File protocol implementations own everything inside
 * `extra`; the tool layer only checks the envelope (`name`, optional size and
 * content hash, and a location with a non-empty protocol id) and never
 * interprets or rewrites protocol-specific fields.
 *
 * A protocol implementation may keep several backing copies of a file behind
 * one location; the reference deliberately has no replica list and no
 * protocol-specific fields beside `extra`.
 */

/** Protocol ids used by the bundled file locations. */
const FILE_PROTOCOL = Object.freeze({
  local: 'local',
  receiverBlob: 'receiver-blob',
  peerBlob: 'peer-blob',
  guildServer: 'guild-server',
})

/** Protocol ids reserved for the bundled implementations. */
const BUILTIN_FILE_PROTOCOLS = Object.freeze(Object.values(FILE_PROTOCOL))

/** Stable id shape for a protocol. */
const PROTOCOL_ID = /^[a-z][a-z0-9._-]*$/u

/**
 * Normalize one location. Unknown top-level fields are dropped: protocol
 * specific data belongs in `extra`, which is kept verbatim.
 * @param {unknown} value - raw location.
 * @returns {FileLocation | undefined} location.
 */
function normalizeLocation(value) {
  if (!common.isObject(value)) return undefined
  const protocol = common.textOf(value.protocol, true, '')
  if (!PROTOCOL_ID.test(protocol)) return undefined
  /** @type {FileLocation} */
  const location = { protocol }
  if (value.extra !== undefined) location.extra = value.extra
  return location
}

/**
 * Normalize one file reference. `bytes` and `sha256` are optional because a
 * protocol may only learn them while pulling the bytes.
 * @param {unknown} value - raw file reference.
 * @returns {FileRef | undefined}
 */
function normalizeFileRef(value) {
  if (!common.isObject(value)) return undefined
  const name = common.textOf(value.name, true, '')
  if (name === '') return undefined
  const location = normalizeLocation(value.location)
  if (location === undefined) return undefined
  /** @type {FileRefDraft} */
  const file = { name }
  const bytes = common.byteCountOf(value.bytes)
  if (bytes !== undefined) file.bytes = bytes
  const sha256 = common.textOf(value.sha256)
  if (sha256 !== undefined) file.sha256 = sha256
  file.location = location
  return /** @type {FileRef} */ (file)
}

/**
 * Stable identity for deduplication; protocol-specific `extra` is part of it.
 * @param {{ name?: string, location?: FileLocation } | undefined} file - file reference.
 * @returns {string}
 */
function fileRefKey(file) {
  let location
  try {
    location = JSON.stringify(file?.location ?? null)
  } catch {
    location = String(file?.location?.protocol ?? '')
  }
  return `${String(file?.name ?? '')}\u0000${location}`
}

/**
 * Normalize a file reference list, dropping malformed entries and duplicate
 * name+location pairs. No protocol-specific field is interpreted.
 * @param {unknown} values - raw `files` array.
 * @param {number} [limit] - maximum entries; callers pass the local limit.
 * @returns {FileRef[]}
 */
function normalizeFileRefs(values, limit = Number.POSITIVE_INFINITY) {
  if (!Array.isArray(values)) return []
  /** @type {FileRef[]} */
  const result = []
  const seen = new Set()
  for (const value of values) {
    const file = normalizeFileRef(value)
    if (file === undefined) continue
    const key = fileRefKey(file)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(file)
    if (result.length >= limit) break
  }
  return result
}

/**
 * Build one normalized file reference.
 * @param {{
 *   name: string,
 *   bytes?: number,
 *   sha256?: string,
 *   location: FileLocation,
 * }} fields - file fields.
 * @returns {FileRef}
 */
function makeFileRef(fields) {
  const file = normalizeFileRef(fields)
  if (file === undefined) throw new Error('文件引用必须包含 name 和有效的 location')
  return file
}

/** Public helpers and constants for the file-reference namespace. */
export const fileRefs = Object.freeze({
  FILE_PROTOCOL,
  BUILTIN_FILE_PROTOCOLS,
  normalizeLocation,
  normalizeFileRef,
  fileRefKey,
  normalizeFileRefs,
  makeFileRef,
})

/* -------------------------------------------------------------------------- */
/* fileSchema: model-facing JSON schema                                        */
/* -------------------------------------------------------------------------- */

/**
 * Model-facing file reference schema shared by the commission/report tools.
 *
 * The envelope is structural; protocol-specific data lives in `location.extra`
 * and is intentionally untyped so the tool layer never validates it.
 */

/** One file location: protocol id plus unvalidated protocol data. */
const fileLocationSchema = {
  type: 'object',
  description: '文件的唯一位置。协议实现自行解释 extra；工具不校验其内部结构。',
  properties: {
    protocol: { type: 'string' },
    extra: { description: '由文件协议实现自行定义和消费的数据；工具不校验其内部结构。' },
  },
  required: ['protocol'],
  additionalProperties: false,
}

/** One file reference; bytes never appear here. */
const fileRefSchema = {
  type: 'object',
  description: '文件引用：名字、可选大小/摘要，以及一个由协议定位的位置。',
  properties: {
    name: { type: 'string' },
    bytes: { type: 'integer' },
    sha256: { type: 'string' },
    location: fileLocationSchema,
  },
  required: ['name', 'location'],
  additionalProperties: false,
}

/** An array of file references. */
const fileRefsSchema = {
  type: 'array',
  items: fileRefSchema,
}

/** Public helpers and constants for the file-schema namespace. */
export const fileSchema = Object.freeze({
  fileLocationSchema,
  fileRefSchema,
  fileRefsSchema,
})

/* -------------------------------------------------------------------------- */
/* fileFlow: protocol export / pull / staging                                  */
/* -------------------------------------------------------------------------- */

/**
 * Common sender/receiver steps for file references.
 *
 * Senders resolve local sources and ask a registered protocol to turn each
 * source into one location. Receivers resolve a location through the same
 * protocol registry, stage the bytes into a Session, and never see the
 * protocol-specific payload (`location.extra`) in the shared code.
 */

/**
 * File metadata a protocol export receives; the source's name and size are defaults.
 * @param {FileSource | undefined} source - local source.
 * @returns {{ name: string, bytes?: number, sha256?: string }}
 */
function fileFieldsOfSource(source) {
  const bytes = common.byteCountOf(source?.bytes)
  return {
    name: typeof source?.name === 'string' ? source.name : '',
    ...(bytes === undefined ? {} : { bytes }),
  }
}

/**
 * Export one local source through a registered file protocol.
 *
 * Protocol-specific return data belongs in `extra`; anything else on the
 * protocol's result object is ignored. Only `bytes` and `sha256` are read as
 * common metadata so a receiver can enforce size and check content.
 * @param {{
 *   protocols: object,
 *   protocol: string,
 *   source: FileSource,
 *   file?: { name?: string, bytes?: number, sha256?: string },
 *   signal?: AbortSignal,
 *   target?: unknown,
 * }} deps
 * @returns {Promise<FileRef>}
 */
async function exportFileWithProtocol({
  protocols,
  protocol,
  source,
  file,
  signal,
  target,
}) {
  const entry = protocols.require(protocol, 'export')
  const initial = fileFieldsOfSource(source)
  const explicitName = common.textOf(file?.name, true, '')
  if (explicitName !== '') initial.name = explicitName
  const explicitBytes = common.byteCountOf(file?.bytes)
  if (explicitBytes !== undefined) initial.bytes = explicitBytes
  const explicitSha256 = common.textOf(file?.sha256)
  if (explicitSha256 !== undefined) initial.sha256 = explicitSha256
  if (initial.name === '') throw new Error('文件缺少 name，无法生成位置')

  const result = await entry.export({
    file: initial,
    source,
    ...(target === undefined ? {} : { target }),
    ...(signal === undefined ? {} : { signal }),
  })
  if (result !== undefined && !common.isObject(result)) {
    throw new Error(`文件协议 "${entry.label}"（${protocol}）的 export 未返回结果对象`)
  }
  const location = { protocol }
  if (result?.extra !== undefined) location.extra = result.extra
  const bytes = common.byteCountOf(result?.bytes) ?? initial.bytes
  const sha256 = common.textOf(result?.sha256) ?? initial.sha256
  const ref = normalizeFileRef({
    name: initial.name,
    ...(bytes === undefined ? {} : { bytes }),
    ...(sha256 === undefined ? {} : { sha256 }),
    location,
  })
  if (ref === undefined) throw new Error(`文件协议 "${entry.label}"（${protocol}）返回的文件位置无效`)
  return ref
}

/**
 * Export a source set in order. Used by implementations that attach the same
 * protocol to every file in one request.
 * @param {{
 *   protocols: object,
 *   protocol: string,
 *   sources: FileSource[],
 *   file?: { name?: string, bytes?: number, sha256?: string },
 *   signal?: AbortSignal,
 *   target?: unknown,
 * }} deps
 * @returns {Promise<FileRef[]>}
 */
async function exportFilesWithProtocol({ protocols, protocol, sources, file, signal, target }) {
  /** @type {FileRef[]} */
  const result = []
  for (const source of sources) {
    result.push(await exportFileWithProtocol({ protocols, protocol, source, file, signal, target }))
  }
  return result
}

/**
 * Pull one file reference's bytes through its protocol.
 * @param {{
 *   protocols: object,
 *   file: unknown,
 *   request?: object,
 *   signal?: AbortSignal,
 * }} deps
 * @returns {Promise<{ source: FileSource, extra?: unknown }>}
 */
async function pullFileSource({ protocols, file, request = {}, signal }) {
  const ref = normalizeFileRef(file)
  if (ref === undefined) throw new Error('文件引用无效：需要 name 与 location.protocol')
  const entry = protocols.require(ref.location.protocol, 'pull')
  if (entry.scope === 'local' && request.sameNode !== true) {
    throw new Error(`文件协议 "${entry.label}"（${entry.protocol}）只允许在本节点读取`)
  }
  const result = await entry.pull({
    ...request,
    file: ref,
    location: ref.location,
    ...(signal === undefined ? {} : { signal }),
  })
  if (!common.isObject(result)) {
    throw new Error(`文件协议 "${entry.label}"（${entry.protocol}）的 pull 未返回结果对象`)
  }
  /** @type {FileSource} */
  let source
  if (result.source !== undefined) {
    if (!common.isObject(result.source)) {
      throw new Error(`文件协议 "${entry.label}"（${entry.protocol}）返回的 source 无效`)
    }
    source = /** @type {FileSource} */ ({ ...result.source })
  } else {
    if (common.textOf(result.path) === undefined) {
      throw new Error(`文件协议 "${entry.label}"（${entry.protocol}）未返回 source 或 path`)
    }
    source = { kind: 'path', path: /** @type {string} */ (result.path), name: ref.name }
  }
  source.name = ref.name
  const refBytes = common.byteCountOf(ref.bytes)
  if (common.byteCountOf(source.bytes) === undefined && refBytes !== undefined) source.bytes = refBytes
  return {
    source,
    ...(result.extra === undefined ? {} : { extra: result.extra }),
  }
}

/**
 * Pull and stage a file-reference set into one Session.
 *
 * `undefined` means the host has no `fileUploads` service. In that case the
 * caller keeps the references for the durable record and renders the local
 * paths instead, as the local implementations do.
 * @param {{
 *   protocols: object,
 *   fileUploads?: FileUploadsService,
 *   attachments?: AttachmentsService,
 *   fs?: FsService,
 *   sessionId: string,
 *   files: unknown,
 *   request?: object,
 *   signal?: AbortSignal,
 *   limits?: { maxFileBytes?: number, maxFilesPerSet?: number, maxFileSetBytes?: number },
 *   prefetched?: Array<{ source: FileSource, extra?: unknown } | undefined>,
 * }} deps
 * @returns {Promise<{ parts: FilePart[], files: FileRef[] } | undefined>}
 */
async function stageFileRefs({
  protocols,
  fileUploads,
  attachments,
  fs,
  sessionId,
  files: rawFiles,
  request = {},
  signal,
  limits,
  prefetched,
}) {
  const refs = normalizeFileRefs(rawFiles)
  if (refs.length === 0) return { parts: [], files: [] }
  if (!hasFileUploads(fileUploads)) return undefined

  /** @type {Array<{ source: FileSource, extra?: unknown }>} */
  const pulls = []
  for (let index = 0; index < refs.length; index += 1) {
    const ready = prefetched?.[index]
    pulls.push(ready ?? await pullFileSource({ protocols, file: refs[index], request, signal }))
  }
  /** @type {FileSource[]} */
  const sources = pulls.map((pull, index) => ({
    ...pull.source,
    name: refs[index].name,
  }))
  if (limits !== undefined) {
    for (const source of sources) {
      if (common.byteCountOf(source.bytes) !== undefined || source.kind !== 'path') continue
      try {
        source.bytes = (await statFile(source.path)).size
      } catch {
        // Reading it will surface the real error with the protocol's context.
      }
    }
    enforceFileLimits(sources, /** @type {FileLimits} */ (limits))
  }
  const staged = await stageSources({ fileUploads, attachments, fs, sessionId, sources, signal })
  if (staged === undefined) return undefined
  const result = refs.map((ref, index) => {
    const uploaded = staged.files[index]
    const next = normalizeFileRef({
      ...ref,
      ...(uploaded === undefined
        ? {}
        : {
            bytes: uploaded.bytes,
            sha256: uploaded.sha256,
          }),
    })
    return next ?? ref
  })
  return { parts: staged.parts, files: result }
}

/** Public helpers and constants for the file-flow namespace. */
export const fileFlow = Object.freeze({
  exportFileWithProtocol,
  exportFilesWithProtocol,
  pullFileSource,
  stageFileRefs,
})
