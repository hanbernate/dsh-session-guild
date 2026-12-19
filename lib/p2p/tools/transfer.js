/**
 * Outbound file export for a direct peer.
 *
 * A publish/append that carries files exports each source to a location before
 * the request that references it. The bundled `receiver-blob` protocol writes
 * the bytes into the peer's blob store under the commission id; the request
 * itself carries only the resulting file references.
 * The local pre-check uses this machine's own `receiver.maxFile*` limits, so an
 * oversized set fails before a byte leaves the machine.
 * @module dsh-session-guild/lib/p2p/tools/transfer
 */

import { fileFlow, fileRefs, files as sharedFiles } from '../../shared/files.js'
import { RemoteNodeError } from '../../shared/protocol.js'

/**
 * @typedef {import('../../../types/domain.js').GuildRuntime & {
 *   fileProtocols?: import('../../../types/domain.js').FileProtocolRegistry,
 * }} P2PTransferRuntime
 */

/**
 * Export one source set to a direct peer and return the file references the
 * publish/append payload carries.
 * @param {{
 *   runtime: P2PTransferRuntime,
 *   peer: import('../peers.js').PeerConfig,
 *   commissionId: string,
 *   sources: import('../../../types/domain.js').FileSource[],
 *   signal?: AbortSignal,
 * }} deps
 * @returns {Promise<import('../../../types/domain.js').FileRef[]>}
 */
async function exportP2PFiles({ runtime, peer, commissionId, sources, signal }) {
  if (sources.length === 0) return []
  if (typeof commissionId !== 'string' || commissionId === '') {
    throw new RemoteNodeError(
      '文件上传缺少 commissionId',
      { code: 'request', peer: peer.id, url: peer.url },
    )
  }
  const { settings } = runtime
  const limits = sharedFiles.fileLimitsOf(settings.receiver)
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
  /** @type {import('../../../types/domain.js').FileRef[]} */
  const files = []
  for (const source of sources) {
    files.push(/** @type {import('../../../types/domain.js').FileRef} */ (await fileFlow.exportFileWithProtocol({
      protocols: runtime.fileProtocols,
      protocol: fileRefs.FILE_PROTOCOL.receiverBlob,
      source,
      signal,
      target: { peer, commissionId },
    })))
  }
  return files
}

export const transfer = Object.freeze({ exportP2PFiles })
