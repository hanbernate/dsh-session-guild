/**
 * guild-server implementation of `guild_append`.
 *
 * The round semantics are the same as a direct implementation: an `in_progress` commission
 * only steers the open round, while a `completed` commission registers the next
 * round's report job before the server reopens it. The message and any files
 * travel through the guild-server append route.
 * @module dsh-session-guild/lib/guild-server/tools/append
 */

import { commissionView } from '../../shared/commission-view.js'
import { files } from '../../shared/files.js'
import { publishRender } from '../../shared/publish-render.js'
import { records, recordExtra } from '../../shared/records.js'
import { guildServerExtra } from '../extra.js'
import { remoteHelper } from '../../shared/remote-helper.js'
import { signals } from '../../shared/signals.js'
import { guildServerClient } from '../client.js'
import { upload } from '../upload.js'
import { common } from '../../shared/common.js'

/**
 * @typedef {import('../../../types/domain.js').CommissionRecord} CommissionRecord
 * @typedef {import('../../../types/domain.js').CommissionView} CommissionView
 * @typedef {import('../../../types/domain.js').GuildRuntime} GuildRuntime
 * @typedef {import('../../../types/domain.js').NormalizedTarget} GuildServerTarget
 * @typedef {import('../../../types/domain.js').AppendArgs} AppendArgs
 * @typedef {import('../../../types/domain.js').AppendResult} AppendResult
 * @typedef {import('../../../types/domain.js').AppendToolResult} AppendToolResult
 * @typedef {import('../../../types/domain.js').DeliveryMode} DeliveryMode
 * @typedef {import('../../../types/domain.js').FileRef} FileRef
 * @typedef {import('../../../types/domain.js').FileSource} FileSource
 * @typedef {import('../../../types/host.js').ToolExec} ToolExec
 * @typedef {GuildRuntime & {
 *   implementation?: string,
 *   nodes: {
 *     nodeOfRecord(record: CommissionRecord): GuildServerTarget,
 *     auth(): { nodeId?: string, privateKey?: object, fingerprint?: string },
 *   },
 *   cache: import('../../runtime/cache.js').CommissionCache,
 *   commissionJobs: {
 *     start(record: unknown, toolCall?: { callId?: string, rootCallId?: string }): { delivery: DeliveryMode, jobId?: string },
 *     fail(commissionId: string, detail: string, round?: number): unknown,
 *   },
 *   approval?: { request(input: object): Promise<string> },
 *   attachments?: object,
 *   fs?: object,
 * }} LocalRuntime
 */

/**
 * The commissionClient-facing append result: one public Commission snapshot plus
 * the delivery fact. `sandboxPermission` is never reported: the guild-server has
 * no outlet for the granted preset.
 * @param {object} value - internal guild-server append result.
 * @returns {AppendResult} append result.
 */
function clientResult(value) {
  return {
    commission: /** @type {CommissionView} */ (commissionView.commissionView(value)),
    delivered: value.delivered === true,
  }
}

/**
 * @param {{
 *   runtime: GuildRuntime,
 *   record: CommissionRecord,
 *   args: AppendArgs,
 *   exec: ToolExec,
 * }} deps
 * @returns {Promise<AppendToolResult>} the tool result value.
 */
async function appendServerCommission({ runtime, record, args, exec }) {
  const { settings, cache, approval, attachments, fs, commissionJobs, nodes, implementation } = /** @type {LocalRuntime} */ (runtime)
  const agent = exec.agent
  if (agent === undefined) throw new Error('guild_append 需要由 Agent 支撑的会话')
  if (!remoteHelper.isClient(record)) {
    throw new Error('appendServerCommission 需要客户端侧的远端委托记录')
  }
  const message = String(args?.message ?? '').trim()
  if (message.length === 0) throw new Error('message 不能为空')
  // A guild-server commission is addressed by `commissionId`; there is no agent
  // session id on the wire and the receiver owns its own mapping.
  const commissionId = String(record.id ?? '').trim()
  if (commissionId === '') throw new Error('委托记录里没有 commissionId；请用 guild_collect 重新读取')
  const peer = nodes.nodeOfRecord(record)

  // Resolve before approval and before any upload: a missing file must not
  // leave a reopened round without a message.
  /** @type {{ sources: FileSource[] }} */
  const { sources } = await files.resolveSources({
    attachments,
    fs,
    session: agent.session,
    files: args?.files,
    limits: files.fileLimitsOf(settings.receiver),
  })
  const filePreview = sources.length === 0
    ? ''
    : `\n\n附件：\n${sources.map(file => `- ${file.name}${Number.isSafeInteger(file.bytes) ? `（${file.bytes} B）` : ''}`).join('\n')}`

  if (settings.approveAppend === true) {
    if (approval === undefined) throw new Error('已开启 approveAppend，但审批服务不可用')
    const outcome = await approval.request({
      agent,
      toolName: 'guild_append',
      callId: exec.callId,
      reason: `向委托 ${commissionId} 的 commissionSession 发送追加指令`,
      displayReason: {
        en: `Send this follow-up instruction to the commission session?\n\n${message.slice(0, 400)}${filePreview}`,
        zh: `是否把这条追加指令发送给 commissionSession？\n\n${message.slice(0, 400)}${filePreview}`,
      },
      signal: signals.turnSignal(exec),
    })
    if (outcome !== 'allowed-once') throw new Error(`追加指令未获批准（outcome：${outcome}）`)
  }

  const reopening = record.status === records.RECORD_STATUS.Completed
  const round = reopening ? (Number(record.round) || 1) + 1 : (Number(record.round) || 1)
  const title = typeof record.label === 'string' && record.label !== ''
    ? record.label
    : typeof record.title === 'string' && record.title !== ''
      ? record.title
      : commissionId
  const extra = remoteHelper.remoteOf(record) === undefined
    ? guildServerExtra.compose({
        remote: { role: 'client', node: peer.id, nodeName: peer.name, url: peer.url, commissionId },
      })
    : recordExtra.extraOf(record)
  /** @type {DeliveryMode} */
  let delivery = record.delivery === 'job' ? 'job' : 'remote'
  /** @type {string | undefined} */
  let jobId
  if (reopening) {
    // Register the next round's receiver before the commission is reopened: a host
    // that cannot carry the report fails here, with the record still completed,
    // instead of leaving an open round that nothing can settle.
    try {
      const started = commissionJobs.start(
        { ...record, round },
        exec.callId === undefined ? undefined : { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId },
      )
      delivery = started.delivery === 'job' ? 'job' : 'remote'
      if (started.jobId !== undefined) jobId = started.jobId
    } catch (error) {
      throw new Error(
        `委托 ${record.id} 无法在远端节点「${peer.name}」开启第 ${round} 轮：`
        + `没有后台任务能承接它的回报（${common.errorText(error)}）`,
      )
    }
    await cache.patch(record.id, {
      status: records.RECORD_STATUS.InProgress,
      round,
      delivery,
      ...(jobId === undefined ? { jobId: undefined } : { jobId }),
      outcome: undefined,
      summary: undefined,
      artifacts: undefined,
      reportedAt: undefined,
      note: undefined,
    })
  }

  /** @type {FileRef[]} */
  let uploadedFiles = []
  try {
    uploadedFiles = await upload.uploadSources({ runtime, peer, sources, signal: signals.turnSignal(exec) })
    const files = uploadedFiles
    await guildServerClient.append(peer, commissionId, {
      commissionId,
      message,
      round,
      ...(files.length === 0 ? {} : { files }),
    }, nodes.auth())
    if (!reopening && record.question !== undefined) {
      await cache.patch(record.id, { question: undefined })
    }
    // Older cached records may carry the request hint in the granted-value
    // field, and may lack the target identity in `extra`. Normalize both so the
    // later list/collect projections stay truthful.
    /** @type {Record<string, unknown>} */
    const cleanup = {}
    if (record.sandboxPermission !== '') cleanup.sandboxPermission = ''
    if (remoteHelper.remoteOf(record) === undefined) cleanup.extra = extra
    if (Object.keys(cleanup).length > 0) await cache.patch(commissionId, cleanup)
    const currentState = cache.get(record.id) ?? record
    const blockRecord = {
      delivered: true,
      running: remoteHelper.runtimeOf(record).running === true,
      commissionId,
      clientSessionId: record.clientSessionId,
      workspace: String(record.workspace ?? ''),
      path: String(record.workspacePath ?? ''),
      workspacePath: String(record.workspacePath ?? ''),
      title,
      status: records.RECORD_STATUS.InProgress,
      sandboxPermission: '',
      round,
      acceptance: currentState.acceptance === 'accepted' ? 'accepted' : 'pending',
      ...(currentState.question === undefined ? {} : { question: currentState.question }),
      delivery,
      ...(jobId === undefined ? {} : { jobId }),
      ...(uploadedFiles.length === 0 ? {} : { files: uploadedFiles }),
      extra,
      implementation: record.implementation ?? implementation ?? 'server',
    }
    return { pendingBlock: publishRender.publishCommissionBlock(blockRecord), result: clientResult(blockRecord) }
  } catch (error) {
    if (reopening) {
      // Undo the reopen: the new job will never be settled, and the commission keeps
      // the answer it already had.
      commissionJobs.fail(record.id, `第 ${round} 轮投递失败：${common.errorText(error)}`, round)
      await cache.replace(record.id, record)
    }
    throw new Error(`远端节点「${peer.name}」没有收到追加指令：${common.errorText(error)}`)
  }
}

export const append = Object.freeze({ appendServerCommission })
