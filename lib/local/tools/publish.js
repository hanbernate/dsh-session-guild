/**
 * Local implementation of `guild_publish_commission`: create the agent Session
 * in a registered workspace of this DSH node, seed its permission and model,
 * stage the files, cache the commission, and deliver the requirement.
 *
 * The entry tool resolves the workspace and validates the shared arguments. A
 * local implementation has no peer/network step, so everything from the model selection
 * to the report-job registration happens here, in the same process.
 * @module dsh-session-guild/lib/local/tools/publish
 */

import { randomUUID } from 'node:crypto'
import { compat } from '../../shared/compat.js'
import { commissionView } from '../../shared/commission-view.js'
import { files, fileFlow, fileRefs } from '../../shared/files.js'
import { models as sharedModels } from '../../shared/models.js'
import { paths } from '../../shared/paths.js'
import { protocol } from '../../shared/protocol.js'
import { publishRender } from '../../shared/publish-render.js'
import { records } from '../../shared/records.js'
import { sessions as sharedSessions } from '../../shared/sessions.js'
import { signals } from '../../shared/signals.js'
import { common } from '../../shared/common.js'

/** Commission ids carry 64 random bits (`q-` plus 16 hex digits). */
const COMMISSION_ID_PREFIX = 'q-'
const COMMISSION_ID_RANDOM_HEX = 16

/**
 * @typedef {import('../../../types/domain.js').CommissionRecord} CommissionRecord
 * @typedef {import('../../../types/domain.js').CommissionView} CommissionView
 * @typedef {import('../../../types/domain.js').GuildRuntime} GuildRuntime
 * @typedef {import('../../../types/domain.js').ModelSelection} ModelSelection
 * @typedef {import('../../../types/domain.js').PublishArgs} PublishArgs
 * @typedef {import('../../../types/domain.js').PublishToolResult} PublishToolResult
 * @typedef {import('../../../types/domain.js').FilePart} FilePart
 * @typedef {import('../../../types/domain.js').FileRef} FileRef
 * @typedef {import('../../../types/domain.js').DeliveryMode} DeliveryMode
 * @typedef {import('../../../types/domain.js').FileProtocolRegistry} FileProtocolRegistry
 * @typedef {import('../../../types/host.js').ToolExec} ToolExec
 * @typedef {import('../../../types/host.js').WorkspaceDescriptor} WorkspaceDescriptor
 * @typedef {import('../../../types/host.js').SessionLike} SessionLike
 */

/**
 * Local implementation-owned `record.extra` shape.
 * @typedef {{ selection?: ModelSelection, routing?: { reason: string, source: 'user_selected' | 'model_inferred' } }} LocalExtra
 */


/**
 * Runtime services consumed by the local publish operation.
 * @typedef {GuildRuntime & {
 *   implementation?: string,
 *   workspaces: {
 *     currentDirectory(agent: unknown): string | undefined,
 *     currentWorkspace(agent: unknown): Promise<{ id: string, title?: string, path?: string } | undefined>,
 *   },
 *   sessions: {
 *     waitForSession(sessionId: string): Promise<SessionLike | undefined>,
 *     sessionTitleOf(sessionId: string): Promise<string | undefined>,
 *     renameSession(sessionId: string, wanted: string, notes: string[]): Promise<void>,
 *   },
 *   permissions: {
 *     resolvePermission(requested: unknown, agent: unknown): { note?: string, [key: string]: unknown },
 *     confirmPublishCommission(agent: unknown, exec: unknown, workspace: unknown, permission: unknown, commission: string, sources: unknown[]): Promise<{ ok: boolean, message?: string }>,
 *     applyPermission(session: unknown, permission: unknown, agent: unknown, notes: string[]): Promise<string>,
 *   },
 *   models: {
 *     apply(sessionId: string, selection: ModelSelection, notes: string[]): Promise<unknown>,
 *   },
 *   cache: {
 *     get?(id: string): CommissionRecord | undefined,
 *     add(record: CommissionRecord | Record<string, unknown>): unknown,
 *     patch(id: string, changes: Record<string, unknown>): unknown,
 *   },
 *   sessionController?: {
 *     create(input: { workspaceId?: string }): Promise<{ sessionId?: string }>,
 *     prompt(input: object, signal?: AbortSignal): Promise<unknown>,
 *   },
 *   workspaceRegistry?: object,
 *   attachments?: object,
 *   fs?: object,
 *   fileUploads?: object,
 *   fileProtocols: FileProtocolRegistry,
 *   commissionJobs: {
 *     start(record: unknown, toolCall?: { callId?: string, rootCallId?: string }): { delivery: DeliveryMode, jobId?: string },
 *     fail(commissionId: string, detail: string, round?: number): unknown,
 *   },
 * }} LocalRuntime
 */

/**
 * Generate a commission id that is unique in the current cache. A collision
 * with an existing record retries with fresh randomness; the fallback keeps
 * the full 128-bit UUID so it can never loop forever.
 * @param {{ get?: (id: string) => CommissionRecord | undefined }} [cache] - commission cache.
 * @returns {string} a `q-` prefixed id matching the shared identifier shape.
 */
function newCommissionId(cache) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = `${COMMISSION_ID_PREFIX}${randomUUID().replace(/-/g, '').slice(0, COMMISSION_ID_RANDOM_HEX)}`
    if (cache?.get?.(candidate) === undefined) return candidate
  }
  return `${COMMISSION_ID_PREFIX}${randomUUID().replace(/-/g, '')}`
}

/**
 * The commissionClient-facing projection owned by the local implementation.
 * @param {object} value - internal local publish result.
 * @returns {{ commission: CommissionView }} commissionClient-facing publish result.
 */
function clientResult(value) {
  return { commission: /** @type {CommissionView} */ (commissionView.commissionView(value)) }
}

/**
 * @param {{
 *   runtime: GuildRuntime,
 *   args: PublishArgs,
 *   exec: ToolExec,
 *   workspace: WorkspaceDescriptor,
 * }} deps
 * @returns {Promise<PublishToolResult>}
 */
async function publishLocalCommission({ runtime, args, exec, workspace }) {
  const {
    settings,
    workspaces,
    sessions,
    permissions,
    models,
    cache,
    sessionController,
    workspaceRegistry,
    attachments,
    fs,
    fileUploads,
    commissionJobs,
    fileProtocols,
    implementation,
  } = /** @type {LocalRuntime} */ (runtime)
  const agent = exec.agent
  if (agent === undefined) throw new Error('guild_publish_commission 需要 Agent 支持的会话')
  if (workspace === undefined) throw new Error('本地发布需要已解析的工作区')

  const commission = String(args?.commission ?? '').trim()
  if (commission.length === 0) throw new Error('委托内容不能为空')
  // Parse the model arguments before anything is created: a lone provider
  // or a stray reasoning effort must not leave a session behind.
  /** @type {ModelSelection | undefined} */
  const wantedSelection = sharedModels.requestedSelection(args)
  const routing = protocol.routingFromArgs(args)

  const directory = workspaces.currentDirectory(agent)
  // The current workspace is a valid target: the commission becomes a sub-session
  // beside this one. It shares the same checkout, so the note tells the
  // caller not to edit the same files concurrently.
  const sameWorkspace = await paths.sameDirectory(workspace.path, directory)
  const permission = permissions.resolvePermission(args?.sandboxPermission, agent)
  const notes = permission.note === undefined ? [] : [permission.note]
  if (sameWorkspace) {
    notes.push(`「${workspace.title}」是本会话所在的工作区：commissionSession 是与本会话并列的子会话，共用同一份文件，不要让它和本会话同时修改同一批文件。`)
  }

  // Resolve files before anything is created: a missing file or an
  // over-limit set must not leave an empty commission session behind.
  const { sources } = await files.resolveSources({
    attachments,
    fs,
    session: agent.session,
    files: args?.files,
    limits: files.fileLimitsOf(settings.receiver),
  })

  const approval = await permissions.confirmPublishCommission(agent, exec, workspace, permission, commission, sources)
  if (!approval.ok) throw new Error(approval.message ?? '委托未获批准')

  const service = sessionController
  if (service === undefined) {
    throw new Error('此部署未挂载 sessionController，无法跨会话发布委托')
  }

  const created = await service.create({ workspaceId: workspace.id })
  const sessionId = String(created.sessionId)
  const commissionId = newCommissionId(cache)

  const session = await sessions.waitForSession(sessionId)
  if (session === undefined) {
    throw new Error(`会话 ${sessionId} 已在「${workspace.title}」中创建，但未能进入活动状态；请手动设置其权限并删除这个空会话`)
  }

  const applied = await permissions.applyPermission(session, permission, agent, notes)

  // Select the model after the permission and before the session is named
  // or a report receiver exists: an unavailable route fails here, so no
  // commission is ever delivered to a session that would run the wrong model.
  /** @type {ModelSelection | undefined} */
  let selection
  if (wantedSelection !== undefined) {
    await models.apply(sessionId, wantedSelection, notes)
    selection = wantedSelection
  }

  const label = records.commissionLabel(args)
  const sourceWorkspace = await workspaces.currentWorkspace(agent)
  const sourceLabel = sourceWorkspace?.title ?? '来源工作区'
  await sessions.renameSession(sessionId, sharedSessions.commissionSessionTitle(label, sourceLabel, settings.titleMaxBytes), notes)

  // Stage files into the agent before delivery. A host without
  // `fileUploads` falls back to naming the local read-only paths in the
  // body; that only works when both sessions share this machine.
  /** @type {FilePart[]} */
  let fileParts = []
  /** @type {FileRef[] | undefined} */
  let fileRecords
  /** @type {string[]} */
  const fileNote = []
  if (sources.length > 0) {
    const refs = await fileFlow.exportFilesWithProtocol({
      protocols: fileProtocols,
      protocol: fileRefs.FILE_PROTOCOL.local,
      sources,
      signal: signals.commitSignal(),
    })
    let staged
    try {
      staged = await fileFlow.stageFileRefs({
        protocols: fileProtocols,
        fileUploads,
        attachments,
        fs,
        sessionId,
        files: refs,
        request: { sameNode: true },
        signal: signals.commitSignal(),
        limits: files.fileLimitsOf(settings.receiver),
      })
    } catch (error) {
      // The session is live but nothing was delivered; archive it so the
      // sidebar does not keep an empty agent behind a failed publish.
      try {
        const registry = workspaceRegistry
        if (registry !== undefined) await compat.archiveSession(registry, sessionId)
      } catch {
        // Best effort; the error below already names the session.
      }
      throw new Error(`会话 ${sessionId} 已在「${workspace.title}」中创建，但文件暂存失败：${common.errorText(error)}`)
    }
    if (staged === undefined) {
      fileRecords = /** @type {FileRef[]} */ (refs)
      fileNote.push(`宿主没有 fileUploads 服务，文件按本机只读路径随需求投递（${files.filesSummary(sources)}）`)
    } else {
      fileParts = /** @type {FilePart[]} */ (staged.parts)
      fileRecords = /** @type {FileRef[]} */ (staged.files)
    }
  }

  const clientTitle = await sessions.sessionTitleOf(String(agent.session.id))
  // The prompt carries the goal and its context verbatim. Any reporting
  // discipline belongs in the commission text the caller supplied; the plugin
  // no longer injects or interprets one.
  const bodyLines = [
    `来自${clientTitle === undefined ? '另一个工作区' : `「${clientTitle}」`}的委托：`,
    ...(routing === undefined
      ? []
      : [`投递原因：${routing.reason}`, `目标选择来源：${routing.source}`, '']),
    commission,
    '',
  ]
  if (sources.length > 0 && fileParts.length === 0) {
    bodyLines.push(...files.fallbackFileLines({ attachments, sources, reason: '宿主没有 fileUploads 服务' }))
  }
  if (fileParts.length > 0) {
    bodyLines.push('', `随本委托附带 ${files.filesSummary(fileRecords)}（只读副本，需要修改时先复制到工作区）。`)
  }
  const body = bodyLines.join('\n')

  /** @type {CommissionRecord} */
  const record = {
    id: commissionId,
    clientSessionId: String(agent.session.id),
    commissionSessionId: sessionId,
    workspaceId: String(workspace.id),
    workspace: String(workspace.title ?? ''),
    workspacePath: String(workspace.path ?? ''),
    sandboxPermission: applied,
    commission,
    label,
    status: records.RECORD_STATUS.InProgress,
    delivery: 'prompt',
    round: 1,
    implementation: implementation ?? 'local',
    ...((selection === undefined && routing === undefined)
      ? {}
      : {
          extra: /** @type {LocalExtra} */ ({
            ...(selection === undefined ? {} : { selection }),
            ...(routing === undefined ? {} : { routing }),
          }),
        }),
    ...(fileRecords === undefined ? {} : { files: fileRecords }),
    deliveredAt: undefined,
  }

  // Register the report receiver before the requirement lands, so a fast
  // agent can never report into nothing. The job belongs to this
  // session: "auto" falls back to the legacy message delivery when the
  // host cannot start one, and "job" refuses to publish without it.
  /** @type {string | undefined} */
  let jobId
  try {
    const started = commissionJobs.start(record, exec.callId === undefined ? undefined : {
      callId: exec.callId,
      rootCallId: exec.rootCallId ?? exec.callId,
    })
    record.delivery = started.delivery
    if (started.jobId !== undefined) {
      jobId = started.jobId
      record.jobId = jobId
    } else if (settings.reportDelivery === 'auto') {
      notes.push('该宿主没有后台任务服务，回报会作为消息投递到本会话。')
    }
  } catch (error) {
    if (settings.reportDelivery === 'job') {
      cache.add({ ...record, status: records.RECORD_STATUS.Failed })
      throw new Error(
        `会话 ${sessionId} 已在「${workspace.title}」中创建，但没有后台任务可以承载其回报：`
        + `${common.errorText(error)}`,
      )
    }
    notes.push(`后台任务不可用，回报将退化为消息投递：${common.errorText(error)}`)
  }

  // Cache before delivery so the next step sees the commission immediately. The
  // durable copy is the structured tool result in the Session log, not a
  // plugin store.
  cache.add(record)

  try {
    await service.prompt({
      sessionId,
      requestId: commissionId,
      mode: 'queue',
      content: [{ type: 'text', text: body }, ...fileParts, records.recordBlock(records.recordOf({ kind: records.RECORD_KIND.Commission, ...record }))],
    }, signals.commitSignal())
  } catch (error) {
    commissionJobs.fail(commissionId, `委托投递失败：${common.errorText(error)}`)
    cache.patch(commissionId, {
      status: records.RECORD_STATUS.Failed,
      note: `投递失败：${common.errorText(error)}`,
    })
    throw new Error(`会话 ${sessionId} 已在「${workspace.title}」中创建，但需求未投递：${common.errorText(error)}`)
  }

  cache.patch(commissionId, { deliveredAt: Date.now() })

  const blockRecord = {
    commissionId,
    title: label,
    status: records.RECORD_STATUS.InProgress,
    sessionId,
    clientSessionId: record.clientSessionId,
    workspace: record.workspace,
    path: record.workspacePath,
    sandboxPermission: applied,
    round: 1,
    acceptance: 'pending',
    delivery: record.delivery,
    ...(record.extra === undefined ? {} : { extra: record.extra }),
    ...(fileRecords === undefined ? {} : { files: fileRecords }),
    notes: [...notes, ...fileNote],
    ...(jobId === undefined ? {} : { jobId }),
    implementation: implementation ?? 'local',
  }
  return { pendingBlock: publishRender.publishCommissionBlock(blockRecord), result: clientResult(blockRecord) }
}

export const publish = Object.freeze({ publishLocalCommission, newCommissionId })
