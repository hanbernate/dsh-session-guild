/**
 * File transfer helper for a guild-server implementation.
 *
 * The Guild Server answers `POST /blobs` with the unified envelope, so the
 * upload itself lives in `./client.js`; this module only turns the caller's
 * resolved file sources into the metadata a publish/append payload carries.
 * @module dsh-session-guild/lib/guild-server/upload
 */

import { openSource } from '../shared/files.js'
import { withRetry } from '../shared/retry.js'
import { guildServerTarget } from './client.js'

/**
 * Upload one source set and return the wire metadata (`digest`, `name`,
 * `bytes`). Fails before the request that references the files when any upload
 * fails, so a partially transferred set never produces a publish.
 * @param {{
 *   runtime: object,
 *   peer: object,
 *   sources: Array<object>,
 *   signal?: AbortSignal,
 * }} deps
 * @returns {Promise<Array<{ digest: string, name: string, bytes: number }>>}
 */
export async function uploadSources({ runtime, peer, sources, signal }) {
  if (sources.length === 0) return []
  const { settings, host } = runtime
  const auth = runtime.peers?.auth?.() ?? runtime.identity
  const files = []
  for (const source of sources) {
    let uploaded
    try {
      uploaded = await withRetry(
        () => guildServerTarget.uploadBlob(peer, {
          source: openSource({ host, source, signal }),
          signal,
          timeoutMs: settings.receiver?.fileTimeoutMs,
          auth,
        }),
        { attempts: 3, baseDelayMs: 200, maxDelayMs: 2000, signal },
      )
    } catch (error) {
      // No silent downgrade: a report that names files must not go out with
      // only artifact locations. The caller surfaces this and the commission stays
      // in_progress, so the same report can be retried.
      throw new Error(
        `附件 ${source.name} 上传到 Guild Server 失败：${String(error?.message ?? error)}`,
        { cause: error },
      )
    }
    files.push({ digest: uploaded.digest, name: source.name, bytes: uploaded.bytes })
  }
  return files
}
