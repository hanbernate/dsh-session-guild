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

import { fileFlow } from '../shared/file-flow.js'
import { fileRefs } from '../shared/file-refs.js'

/**
 * @param {{
 *   runtime: object,
 *   peer: object,
 *   sources: Array<object>,
 *   signal?: AbortSignal,
 * }} deps
 * @returns {Promise<Array<object>>} file references with `guild-server` locations.
 */
async function uploadSources({ runtime, peer, sources, signal }) {
  if (sources.length === 0) return []
  const files = []
  for (const source of sources) {
    try {
      files.push(await fileFlow.exportFileWithProtocol({
        protocols: runtime.fileProtocols,
        protocol: fileRefs.FILE_PROTOCOL.guildServer,
        source,
        signal,
        target: { peer },
      }))
    } catch (error) {
      throw new Error(
        `附件 ${source.name} 上传到 Guild Server 失败：${String(error?.message ?? error)}`,
        { cause: error },
      )
    }
  }
  return files
}

export const upload = Object.freeze({ uploadSources })
