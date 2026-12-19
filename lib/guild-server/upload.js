/**
 * File export helper for a guild-server implementation.
 *
 * Each resolved source becomes a `guild-server` location: the protocol's
 * export operation uploads the bytes to `POST /blobs` and the file reference
 * carries only the returned location. A failure throws before the request
 * that references the file, so a partially transferred set never produces a
 * publish/append/report.
 * @module dsh-session-guild/lib/guild-server/upload
 */

import { fileFlow, fileRefs } from '../shared/files.js'
import { common } from '../shared/common.js'

/**
 * @typedef {import('../../types/domain.js').GuildRuntime} GuildRuntime
 * @typedef {import('../../types/domain.js').NormalizedTarget} GuildServerTarget
 * @typedef {import('../../types/domain.js').FileSource} FileSource
 * @typedef {import('../../types/domain.js').FileRef} FileRef
 */

/**
 * @param {{
 *   runtime: GuildRuntime,
 *   peer: GuildServerTarget,
 *   sources: FileSource[],
 *   signal?: AbortSignal,
 * }} deps
 * @returns {Promise<FileRef[]>} file references with `guild-server` locations.
 */
async function uploadSources({ runtime, peer, sources, signal }) {
  if (sources.length === 0) return []
  /** @type {FileRef[]} */
  const files = []
  for (const source of sources) {
    try {
      files.push(/** @type {FileRef} */ (await fileFlow.exportFileWithProtocol({
        protocols: runtime.fileProtocols,
        protocol: fileRefs.FILE_PROTOCOL.guildServer,
        source,
        signal,
        target: { peer },
      })))
    } catch (error) {
      throw new Error(
        `附件 ${source.name} 上传到 Guild Server 失败：${common.errorText(error)}`,
        { cause: error },
      )
    }
  }
  return files
}

export const upload = Object.freeze({ uploadSources })
