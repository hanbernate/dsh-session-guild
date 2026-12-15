/**
 * Outbound file transfer to a direct peer.
 *
 * A publish/append that carries files uploads the bytes *before* the request
 * that references them: the receiver stores them under this node's namespace
 * and stages them into the commission session itself. This module owns only
 * that upload half; report files travel the other way and are written by
 * `guild_report` (shared blob store), never here.
 *
 * The local pre-check uses this machine's own `receiver.maxFile*` limits, so an
 * oversized set fails before a single byte leaves the machine; the receiver
 * checks the same request again against its own config.
 * @module dsh-session-guild/lib/remote/tools/transfer
 */

import { fileLimitsOf, openSource } from '../../shared/files.js'
import { uploadBlob } from '../../shared/client.js'
import { RemoteNodeError } from '../../shared/protocol.js'

/**
 * Upload one source set to a direct peer and return the metadata the
 * publish/append payload carries.
 * @param {{
 *   runtime: object,
 *   peer: object,
 *   sources: import('../../shared/files.js').FileSource[],
 *   signal?: AbortSignal,
 * }} deps
 * @returns {Promise<Array<{ digest: string, name: string, bytes: number }>>}
 */
export async function uploadRemoteFiles({ runtime, peer, sources, signal }) {
  if (sources.length === 0) return []
  const { settings, host, peers } = runtime
  const limits = fileLimitsOf(settings.receiver)
  if (sources.length > limits.maxFilesPerSet) {
    throw new RemoteNodeError(
      `本次带 ${sources.length} 个文件，超过本机 receiver.maxFilesPerSet（${limits.maxFilesPerSet}）`,
      { code: 'request', peer: peer.id, url: peer.url },
    )
  }
  let total = 0
  for (const source of sources) {
    if (Number.isSafeInteger(source.bytes)) {
      if (source.bytes > limits.maxFileBytes) {
        throw new RemoteNodeError(
          `文件 ${source.name} 超过本机 receiver.maxFileBytes（${limits.maxFileBytes} B）`,
          { code: 'request', peer: peer.id, url: peer.url },
        )
      }
      total += source.bytes
    }
  }
  if (total > limits.maxFileSetBytes) {
    throw new RemoteNodeError(
      `文件合计 ${total} B 超过本机 receiver.maxFileSetBytes（${limits.maxFileSetBytes} B）`,
      { code: 'request', peer: peer.id, url: peer.url },
    )
  }
  const files = []
  for (const source of sources) {
    const uploaded = await uploadBlob(peer, {
      source: openSource({ host, source, signal }),
      signal,
      timeoutMs: settings.receiver?.fileTimeoutMs,
      auth: peers.auth(),
    })
    files.push({ digest: uploaded.digest, name: source.name, bytes: uploaded.bytes })
  }
  return files
}
