/**
 * Common sender/receiver steps for file references.
 *
 * Senders resolve local sources and ask a registered protocol to turn each
 * source into one location. Receivers resolve a location through the same
 * protocol registry, stage the bytes into a Session, and never see the
 * protocol-specific payload (`location.extra`) in the shared code.
 * @module dsh-session-guild/lib/shared/file-flow
 */

import { stat as statFile } from 'node:fs/promises'
import { fileRefs } from './file-refs.js'
import { files as sharedFiles } from './files.js'

/** File metadata a protocol export receives; the source's name and size are defaults. */
function fileFieldsOfSource(source) {
  return {
    name: typeof source?.name === 'string' ? source.name : '',
    ...(Number.isSafeInteger(source?.bytes) && source.bytes >= 0 ? { bytes: source.bytes } : {}),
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
 *   source: object,
 *   file?: { name?: string, bytes?: number, sha256?: string },
 *   signal?: AbortSignal,
 *   target?: object,
 * }} deps
 * @returns {Promise<{ name: string, bytes?: number, sha256?: string, location: object }>}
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
  if (typeof file?.name === 'string' && file.name.trim() !== '') initial.name = file.name.trim()
  if (Number.isSafeInteger(file?.bytes) && file.bytes >= 0) initial.bytes = file.bytes
  if (typeof file?.sha256 === 'string' && file.sha256 !== '') initial.sha256 = file.sha256
  if (initial.name === '') throw new Error('文件缺少 name，无法生成位置')

  const result = await entry.export({
    file: initial,
    source,
    ...(target === undefined ? {} : { target }),
    ...(signal === undefined ? {} : { signal }),
  })
  if (result !== undefined && (result === null || typeof result !== 'object' || Array.isArray(result))) {
    throw new Error(`文件协议 "${entry.label}"（${protocol}）的 export 未返回结果对象`)
  }
  const location = { protocol }
  if (result?.extra !== undefined) location.extra = result.extra
  const bytes = Number.isSafeInteger(result?.bytes) && result.bytes >= 0 ? result.bytes : initial.bytes
  const sha256 = typeof result?.sha256 === 'string' && result.sha256 !== ''
    ? result.sha256
    : initial.sha256
  const ref = fileRefs.normalizeFileRef({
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
 * @param {Parameters<typeof exportFileWithProtocol>[0] & { sources: object[] }} deps
 * @returns {Promise<Array<object>>}
 */
async function exportFilesWithProtocol({ protocols, protocol, sources, file, signal, target }) {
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
 *   file: object,
 *   request?: object,
 *   signal?: AbortSignal,
 * }} deps
 * @returns {Promise<{ source: object, cleanup?: () => Promise<void>, extra?: unknown }>}
 */
async function pullFileSource({ protocols, file, request = {}, signal }) {
  const ref = fileRefs.normalizeFileRef(file)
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
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error(`文件协议 "${entry.label}"（${entry.protocol}）的 pull 未返回结果对象`)
  }
  let source
  if (result.source !== undefined) {
    if (result.source === null || typeof result.source !== 'object' || Array.isArray(result.source)) {
      throw new Error(`文件协议 "${entry.label}"（${entry.protocol}）返回的 source 无效`)
    }
    source = { ...result.source }
  } else if (typeof result.path === 'string' && result.path !== '') {
    source = { kind: 'path', path: result.path }
  } else {
    throw new Error(`文件协议 "${entry.label}"（${entry.protocol}）未返回 source 或 path`)
  }
  source.name = ref.name
  if (!Number.isSafeInteger(source.bytes) && Number.isSafeInteger(ref.bytes)) source.bytes = ref.bytes
  return {
    source,
    ...(typeof result.cleanup === 'function' ? { cleanup: result.cleanup } : {}),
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
 *   fileUploads?: object,
 *   attachments?: object,
 *   fs?: object,
 *   sessionId: string,
 *   files: unknown,
 *   request?: object,
 *   signal?: AbortSignal,
 *   limits?: { maxFileBytes?: number, maxFilesPerSet?: number, maxFileSetBytes?: number },
 * }} deps
 * @returns {Promise<{ parts: object[], files: Array<object> } | undefined>}
 */
async function stageFileRefs({
  protocols,
  fileUploads,
  attachments,
  fs,
  sessionId,
  files,
  request = {},
  signal,
  limits,
}) {
  const refs = fileRefs.normalizeFileRefs(files)
  if (refs.length === 0) return { parts: [], files: [] }
  const uploads = fileUploads
  if (typeof uploads?.uploadStream !== 'function') return undefined

  const pulls = []
  try {
    for (const file of refs) {
      pulls.push(await pullFileSource({ protocols, file, request, signal }))
    }
    const sources = pulls.map((pull, index) => ({
      ...pull.source,
      name: refs[index].name,
    }))
    if (limits !== undefined) {
      for (const source of sources) {
        if (Number.isSafeInteger(source.bytes) || source.kind !== 'path') continue
        try {
          source.bytes = (await statFile(source.path)).size
        } catch {
          // Reading it will surface the real error with the protocol's context.
        }
      }
      sharedFiles.enforceFileLimits(sources, limits)
    }
    const staged = await sharedFiles.stageSources({ fileUploads, attachments, fs, sessionId, sources, signal })
    if (staged === undefined) return undefined
    const result = refs.map((ref, index) => {
      const uploaded = staged.files[index]
      const next = fileRefs.normalizeFileRef({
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
  } finally {
    for (const pull of pulls) {
      try {
        await pull.cleanup?.()
      } catch {
        // A protocol's temporary cleanup is best effort.
      }
    }
  }
}

/** Public helpers and constants for this module. */
export const fileFlow = Object.freeze({
  exportFileWithProtocol,
  exportFilesWithProtocol,
  pullFileSource,
  stageFileRefs,
})
