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
import { accessWithoutGroup, normalizeAccess, normalizeGroup } from '../../shared/access.js'
import { extraFields, publicFiles } from '../../shared/client-view.js'
import { archiveSession } from '../../shared/compat.js'
import { fallbackFileLines, fileLimitsOf, filesSummary, resolveSources } from '../../shared/files.js'
import { exportFilesWithProtocol, stageFileRefs } from '../../shared/file-flow.js'
import { FILE_PROTOCOL } from '../../shared/file-refs.js'
import { requestedSelection } from '../../shared/models.js'
import { sameDirectory } from '../../shared/paths.js'
import { publishCommissionBlock } from '../../shared/publish-render.js'
import { commissionLabel, commissionRecord, recordBlock } from '../../shared/records.js'
import { commissionSessionTitle } from '../../shared/sessions.js'
import { commitSignal } from '../../shared/signals.js'

/**
 * The commissionClient-facing projection owned by the local implementation.
 * @param {object} value - internal local publish result.
 * @returns {object} commissionClient-facing publish result.
 */
function clientResult(value) {
  const result = {
    commissionId: value.commissionId,
    ...(typeof value.sessionId === 'string' && value.sessionId !== ''
      ? { commissionSessionId: value.sessionId }
      : {}),
    workspace: value.workspace,
  }
  const extra = extraFields(value)
  if (extra !== undefined) result.extra = extra
  if (value.files !== undefined) {
    const files = publicFiles(value.files)
    if (files !== undefined) result.files = files
  }
  if (value.jobId !== undefined) result.jobId = value.jobId
  result.notes = Array.isArray(value.notes) ? value.notes.filter(note => typeof note === 'string') : []
  return result
}

/**
 * @param {{
 *   runtime: object,
 *   args: object,
 *   exec: { agent?: object, callId?: string, rootCallId?: string, signal?: AbortSignal },
 *   workspace: { id: string, title?: string, path?: string },
 * }} deps
 */
export async function publishLocalQuest({ runtime, args, exec, workspace }) {
  const { settings, workspaces, sessions, permissions, models, cache, host, commissionJobs, fileProtocols } = runtime
  const agent = exec.agent
  if (agent === undefined) throw new Error('guild_publish_commission 需要 Agent 支持的会话')
  if (workspace === undefined) throw new Error('本地发布需要已解析的工作区')

  const commission = String(args?.commission ?? '').trim()
  if (commission.length === 0) throw new Error('委托内容不能为空')
  // Parse the model arguments before anything is created: a lone provider
  // or a stray reasoning effort must not leave a session behind.
  const wantedSelection = requestedSelection(args)

  const directory = workspaces.currentDirectory(agent)
  // The current workspace is a valid target: the commission becomes a sub-session
  // beside this one. It shares the same checkout, so the note tells the
  // caller not to edit the same files concurrently.
  const sameWorkspace = await sameDirectory(workspace.path, directory)
  const group = normalizeGroup(args?.group)
  const access = args?.access === undefined && group === undefined
    ? undefined
    : normalizeAccess(args?.access)
  const effectiveAccess = access === undefined
    ? undefined
    : group === undefined
      ? accessWithoutGroup(access)
      : access

  const permission = permissions.resolvePermission(args?.sandboxPermission, agent)
  const notes = permission.note === undefined ? [] : [permission.note]
  if (sameWorkspace) {
    notes.push(`「${workspace.title}」是本会话所在的工作区：commissionSession 是与本会话并列的子会话，共用同一份文件，不要让它和本会话同时修改同一批文件。`)
  }

  // Resolve files before anything is created: a missing file or an
  // over-limit set must not leave an empty commission session behind.
  const { sources } = await resolveSources({
    host,
    session: agent.session,
    files: args?.files,
    limits: fileLimitsOf(settings.receiver),
  })

  const approval = await permissions.confirmPublishQuest(agent, exec, workspace, permission, commission, sources)
  if (!approval.ok) throw new Error(approval.message ?? '委托未获批准')

  const service = host.controller()
  if (service === undefined) {
    throw new Error('此部署未挂载 sessionController，无法跨会话发布委托')
  }

  const created = await service.create({ workspaceId: workspace.id })
  const sessionId = String(created.sessionId)
  const commissionId = `q-${randomUUID().slice(0, 8)}`

  const session = await sessions.waitForSession(sessionId)
  if (session === undefined) {
    throw new Error(`会话 ${sessionId} 已在「${workspace.title}」中创建，但未能进入活动状态；请手动设置其权限并删除这个空会话`)
  }

  const applied = await permissions.applyPermission(session, permission, agent, notes)

  // Select the model after the permission and before the session is named
  // or a report receiver exists: an unavailable route fails here, so no
  // commission is ever delivered to a session that would run the wrong model.
  let selection
  if (wantedSelection !== undefined) {
    await models.apply(sessionId, wantedSelection, notes)
    selection = wantedSelection
  }

  const label = commissionLabel(args)
  const sourceWorkspace = await workspaces.currentWorkspace(agent)
  const sourceLabel = sourceWorkspace?.title ?? '来源工作区'
  await sessions.renameSession(sessionId, commissionSessionTitle(label, sourceLabel, settings.titleMaxBytes), notes)

  // Stage files into the agent before delivery. A host without
  // `fileUploads` falls back to naming the local read-only paths in the
  // body; that only works when both sessions share this machine.
  let fileParts = []
  let fileRecords
  const fileNote = []
  if (sources.length > 0) {
    const refs = await exportFilesWithProtocol({
      protocols: fileProtocols,
      protocol: FILE_PROTOCOL.local,
      sources,
      signal: commitSignal(),
    })
    let staged
    try {
      staged = await stageFileRefs({
        protocols: fileProtocols,
        host,
        sessionId,
        files: refs,
        request: { sameNode: true },
        signal: commitSignal(),
        limits: fileLimitsOf(settings.receiver),
      })
    } catch (error) {
      // The session is live but nothing was delivered; archive it so the
      // sidebar does not keep an empty agent behind a failed publish.
      try {
        const registry = host.registry()
        if (registry !== undefined) await archiveSession(registry, sessionId)
      } catch {
        // Best effort; the error below already names the session.
      }
      throw new Error(`会话 ${sessionId} 已在「${workspace.title}」中创建，但文件暂存失败：${String(error?.message ?? error)}`)
    }
    if (staged === undefined) {
      fileRecords = refs
      fileNote.push(`宿主没有 fileUploads 服务，文件按本机只读路径随需求投递（${filesSummary(sources)}）`)
    } else {
      fileParts = staged.parts
      fileRecords = staged.files
    }
  }

  const clientTitle = await sessions.sessionTitleOf(String(agent.session.id))
  // The prompt carries the goal and its context verbatim. Any reporting
  // discipline belongs in the commission text the caller supplied; the plugin
  // no longer injects or interprets one.
  const bodyLines = [
    `来自${clientTitle === undefined ? '另一个工作区' : `「${clientTitle}」`}的委托：`,
    commission,
    '',
  ]
  if (sources.length > 0 && fileParts.length === 0) {
    bodyLines.push(...fallbackFileLines({ host, sources, reason: '宿主没有 fileUploads 服务' }))
  }
  if (fileParts.length > 0) {
    bodyLines.push('', `随本委托附带 ${filesSummary(fileRecords)}（只读副本，需要修改时先复制到工作区）。`)
  }
  const body = bodyLines.join('\n')

  const record = {
    id: commissionId,
    clientSessionId: String(agent.session.id),
    commissionSessionId: sessionId,
    workspaceId: String(workspace.id),
    workspace: String(workspace.title ?? ''),
    workspacePath: String(workspace.path ?? ''),
    sandboxPermission: applied,
    ...(group === undefined ? {} : { group }),
    ...(effectiveAccess === undefined ? {} : { access: effectiveAccess }),
    commission,
    label,
    status: 'in_progress',
    delivery: 'prompt',
    round: 1,
    implementation: runtime.implementation ?? 'local',
    ...(selection === undefined ? {} : { selection }),
    ...(fileRecords === undefined ? {} : { files: fileRecords }),
    deliveredAt: undefined,
  }

  // Register the report receiver before the requirement lands, so a fast
  // agent can never report into nothing. The job belongs to this
  // session: "auto" falls back to the legacy message delivery when the
  // host cannot start one, and "job" refuses to publish without it.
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
      cache.add({ ...record, status: 'failed' })
      throw new Error(
        `会话 ${sessionId} 已在「${workspace.title}」中创建，但没有后台任务可以承载其回报：`
        + `${String(error?.message ?? error)}`,
      )
    }
    notes.push(`后台任务不可用，回报将退化为消息投递：${String(error?.message ?? error)}`)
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
      content: [{ type: 'text', text: body }, ...fileParts, recordBlock(commissionRecord(record))],
    }, commitSignal())
  } catch (error) {
    commissionJobs.fail(commissionId, `委托投递失败：${String(error?.message ?? error)}`)
    cache.patch(commissionId, {
      status: 'failed',
      note: `投递失败：${String(error?.message ?? error)}`,
    })
    throw new Error(`会话 ${sessionId} 已在「${workspace.title}」中创建，但需求未投递：${String(error?.message ?? error)}`)
  }

  cache.patch(commissionId, { deliveredAt: Date.now() })

  const blockRecord = {
    commissionId,
    sessionId,
    clientSessionId: record.clientSessionId,
    workspace: record.workspace,
    path: record.workspacePath,
    sandboxPermission: applied,
    ...(group === undefined ? {} : { group }),
    ...(effectiveAccess === undefined ? {} : { access: effectiveAccess }),
    round: 1,
    ...(selection === undefined ? {} : { selection }),
    ...(fileRecords === undefined ? {} : { files: fileRecords }),
    notes: [...notes, ...fileNote],
    ...(jobId === undefined ? {} : { jobId }),
    implementation: runtime.implementation ?? 'local',
  }
  return { pendingBlock: publishCommissionBlock(blockRecord), result: clientResult(blockRecord) }
}
