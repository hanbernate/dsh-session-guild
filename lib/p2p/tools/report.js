/**
 * `guild_report` on a direct plugin↔plugin implementation, from the agent side.
 *
 * A agent working on a remote commission (`remote.role === "agent"`)
 * records the report in its own Session and publishes it on the in-process
 * event bus; the initiating node reads it from its peer link or a later
 * reconciliation. It never tries to deliver to a local client session that does
 * not exist.
 *
 * Report files are written to the shared blob store under the namespace of the
 * peer allowed to fetch them (the direct commissionClient, or the Guild Server that
 * forwarded the commission), so the publisher can download them by digest.
 * @module dsh-session-guild/lib/p2p/tools/report
 */

import { stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { files } from '../../shared/files.js'
import { fileFlow } from '../../shared/file-flow.js'
import { fileRefs } from '../../shared/file-refs.js'
import { paths } from '../../shared/paths.js'
import { protocol } from '../../shared/protocol.js'
import { records } from '../../shared/records.js'
import { signals } from '../../shared/signals.js'

/**
 * Stat every artifact on the machine that produced it, so the client can tell
 * a real delivery from a path the model merely typed. A missing path is still
 * recorded (with `exists: false`) instead of blocking the report.
 * @param {object[]} requested - normalized artifact requests.
 * @param {object} agent - reporting agent.
 * @param {object | undefined} workingDirectory - the workingDirectory service.
 * @returns {Promise<object[]>} artifacts with existence facts.
 */
async function inspectArtifacts(requested, agent, workingDirectory) {
  if (requested.length === 0) return []
  const base = paths.directoryOf(workingDirectory, agent)
  const result = []
  for (const artifact of requested) {
    const target = isAbsolute(artifact.path) || base === undefined
      ? artifact.path
      : resolve(base, artifact.path)
    const inspected = { ...artifact, path: target }
    try {
      const info = await stat(target)
      inspected.exists = true
      inspected.isDirectory = info.isDirectory()
      if (info.isFile()) inspected.bytes = info.size
    } catch {
      inspected.exists = false
    }
    result.push(protocol.normalizeArtifact(inspected))
  }
  return result
}

/**
 * @param {{
 *   runtime: object,
 *   record: object,
 *   args: object,
 *   exec: object,
 * }} deps
 * @returns {Promise<object>} the tool result value.
 */
async function reportP2PCommission({ runtime, record, args, exec }) {
  const {
    settings,
    cache,
    workingDirectory,
    attachments,
    fs,
    bus,
    blobs,
    fileProtocols,
  } = runtime
  if (record?.remote?.role !== 'agent') {
    throw new Error('reportP2PCommission 需要 p2p 契约 commissionAgent 的委托记录')
  }
  const sessionId = String(exec.agent?.session?.id ?? '')
  if (sessionId === '') throw new Error('guild_report 需要由 Agent 承载的会话')
  const summary = String(args?.summary ?? '').trim()
  if (summary.length === 0) throw new Error('summary 不能为空')
  if (record.status === records.RECORD_STATUS.Completed || record.status === records.RECORD_STATUS.Declined) {
    throw new Error(
      '本轮委托已汇报；再次汇报前，commissionClient 必须调用 guild_append 开启下一轮',
    )
  }
  const outcome = args?.outcome === 'declined' ? 'declined' : 'completed'
  const round = Number(record.round) || 1
  const artifacts = outcome === 'declined'
    ? []
    : await inspectArtifacts(
        protocol.normalizeArtifacts(args?.artifacts, settings.receiver?.maxArtifacts ?? 50),
        exec.agent,
        workingDirectory,
      )
  const notes = []
  if (outcome === 'declined' && Array.isArray(args?.artifacts) && args.artifacts.length > 0) {
    notes.push('declined 回报不记录 artifacts')
  }
  if (outcome === 'declined' && Array.isArray(args?.files) && args.files.length > 0) {
    notes.push('declined 回报不传输 files')
  }
  // `files` is explicit here (no auto-forward): the agent names the files
  // it produced, not the files the commission arrived with.
  const fileSources = outcome === 'declined'
    ? []
    : (await files.resolveSources({
        attachments,
        fs,
        session: exec.agent.session,
        files: args?.files ?? [],
        limits: files.fileLimitsOf(settings.receiver),
        label: 'files',
      })).sources
  let fileMetadata
  let fileNote

  if (fileSources.length > 0 && outcome === 'completed') {
    if (blobs === undefined) {
      fileNote = '本机没有 blob 存储，文件未跨机传输'
      notes.push(fileNote)
    } else {
      try {
        // Report files live in the Guild Server's namespace: that is the peer
        // allowed to fetch them (the direct commissionClient, or a Guild Server that forwarded
        // the commission).
        const peerId = String(record.remote.guild?.nodeId ?? record.remote.namespace ?? record.remote.node ?? '')
        if (peerId === '') throw new Error('该委托记录没有指定负责拉取汇报文件的 guild 节点')
        const written = []
        for (const source of fileSources) {
          written.push(await fileFlow.exportFileWithProtocol({
            protocols: fileProtocols,
            protocol: fileRefs.FILE_PROTOCOL.peerBlob,
            source,
            signal: signals.commitSignal(),
            target: { namespace: peerId },
          }))
        }
        fileMetadata = written
      } catch (error) {
        fileNote = `文件回传失败：${String(error?.message ?? error)}`
        notes.push(fileNote)
      }
    }
  }

  await cache.patch(record.id, {
    status: outcome,
    outcome,
    round,
    summary,
    artifacts: artifacts.length === 0 ? undefined : artifacts,
    ...(fileMetadata === undefined ? {} : { files: fileMetadata }),
    reportedAt: Date.now(),
    ...(outcome === 'declined'
      ? { note: `已拒绝：${summary}` }
      : notes.length === 0 ? { note: undefined } : { note: notes.join('；') }),
  })
  bus?.publish({
    type: 'commission.reported',
    commissionId: String(record.id),
    sessionId: String(sessionId),
    round,
    status: outcome,
    outcome,
    summary,
    ...(artifacts.length === 0 ? {} : { artifacts }),
    ...(fileMetadata === undefined ? {} : { files: fileMetadata }),
    reportedAt: Date.now(),
  })
  return {
    delivered: true,
    delivery: 'remote',
    settled: false,
    to: record.remote.client?.nodeName ?? record.remote.nodeName ?? record.remote.node ?? 'commissionClient',
    commissionId: String(record.id),
    round,
    outcome,
    ...(artifacts.length === 0 ? {} : { artifacts }),
    ...(fileMetadata === undefined ? {} : { files: fileMetadata }),
    note: [
      outcome === 'declined'
        ? '拒绝已记录；commissionClient 会通过链路或对账读取'
        : '摘要已记录；commissionClient 会通过链路或对账读取',
      ...notes,
    ].join('；'),
  }
}

export const report = Object.freeze({ reportP2PCommission })
