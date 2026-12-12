/**
 * The initiator's half of a remote quest publish.
 *
 * The remote peer creates the Session, so the initiator's job is to send a
 * self-contained request, record the quest durably in its own Session log, and
 * register the report receiver. The peer's session id is known synchronously
 * (the peer creates the session before it answers), so the tool contract is the
 * same as a local publish.
 *
 * A local background job is only the notification carrier. The peer already
 * accepted the quest, so a host without `jobs` must not fail the publish: the
 * report still arrives over the peer link (or is reconciled by `guild_collect`).
 * @module dsh-session-guild/lib/remote/publish
 */

import { randomUUID } from 'node:crypto'
import { selectionLabel, requestedSelection } from '../models.js'
import { remoteReportResult } from './apply.js'
import { recordBlock, questLabel, questRecord } from '../records.js'
import { DEFAULT_QUEST_MODE, isQuestMode } from '../quest-mode.js'

/**
 * @param {{
 *   runtime: object,
 *   args: object,
 *   exec: object,
 *   target: { peer: object, workspace: object },
 * }} deps
 * @returns {Promise<object>} the tool result value.
 */
export async function publishRemoteQuest({ runtime, args, exec, target }) {
  const { settings, peers, sessions, permissions, cache, questJobs, inbox } = runtime
  const agent = exec.agent
  if (agent === undefined) throw new Error('guild_publish_quest requires an Agent-backed session')
  const peer = target.peer
  const workspace = target.workspace

  const quest = String(args?.quest ?? '').trim()
  if (quest.length === 0) throw new Error('quest must not be empty')
  const mode = args?.mode === undefined ? DEFAULT_QUEST_MODE : args.mode
  if (!isQuestMode(mode)) throw new Error('mode must be "review" or "unattended"')
  // Parse the model arguments before anything leaves this machine. The peer
  // validates the route against its own catalog before the requirement lands.
  const wantedSelection = requestedSelection(args)
  const explicitPermission = typeof args?.permission === 'string' && args.permission.trim() !== ''
    ? args.permission.trim()
    : null

  const approval = await permissions.confirmPublishQuest(
    agent,
    exec,
    { title: `${peer.name} / ${workspace.title ?? workspace.id}`, path: workspace.path },
    { name: explicitPermission ?? '远端节点默认权限' },
    quest,
  )
  if (!approval.ok) throw new Error(approval.message ?? 'the quest was not approved')

  const questId = `q-${randomUUID().slice(0, 8)}`
  const clientSessionId = String(agent.session.id)
  const clientTitle = await sessions.sessionTitleOf(clientSessionId)
  const label = questLabel(args)

  const created = await peers.publish(peer, {
    protocol: 1,
    questId,
    workspace: String(workspace.id),
    title: label,
    quest,
    mode,
    // Omitted means "the peer's own default". Never the initiator's preset:
    // inheriting across machines would silently widen or narrow the grant, and
    // the peer has no caller Session to read anyway.
    permission: explicitPermission,
    ...(wantedSelection === undefined ? {} : { selection: wantedSelection }),
    client: {
      sessionId: clientSessionId,
      ...(clientTitle === undefined ? {} : { title: clientTitle }),
    },
    initiator: {
      nodeId: settings.control.nodeId,
      nodeName: settings.control.nodeName,
    },
  })

  const sessionId = typeof created?.sessionId === 'string' ? created.sessionId : ''
  if (sessionId === '') {
    throw new Error(`远端节点「${peer.name}」没有返回受托会话 id；检查两端插件版本是否一致`)
  }

  const notes = Array.isArray(created.notes) ? [...created.notes] : []
  if (created.duplicate === true) {
    notes.push('该 questId 此前已被远端接收，本次是幂等返回原会话')
  }
  notes.push(`受托会话位于远端节点「${peer.name}」的工作区「${workspace.title ?? workspace.id}」；产物路径是该机器上的路径，文件不会跨机传输。`)

  const record = {
    id: questId,
    clientSessionId,
    contractorSessionId: sessionId,
    workspaceId: String(workspace.id),
    workspace: String(workspace.title ?? ''),
    workspacePath: String(workspace.path ?? ''),
    permission: String(created.permission ?? explicitPermission ?? ''),
    mode,
    quest,
    label,
    status: 'in_progress',
    delivery: 'remote',
    round: 1,
    ...(wantedSelection === undefined ? {} : { selection: wantedSelection }),
    remote: {
      role: 'client',
      peer: peer.id,
      peerName: peer.name,
      url: peer.url,
      questId,
    },
  }

  // The link is what turns the peer's report into a local notification. Start
  // it before the record is cached so a very fast report is applied to a known
  // record; a report that still races the cache is reconciled on `ready`.
  inbox.ensure(peer)
  cache.add(record)

  let jobId
  try {
    const started = questJobs.start(record, exec.callId === undefined ? undefined : {
      callId: exec.callId,
      rootCallId: exec.rootCallId ?? exec.callId,
    })
    if (started.jobId !== undefined) {
      jobId = started.jobId
      cache.patch(record.id, { delivery: 'job', jobId })
    } else {
      notes.push('本机没有后台任务服务；远端回报会通过链路/对账写入本地记录，用 guild_collect 读取。')
    }
  } catch (error) {
    // The peer already accepted the quest; failing the publish here would leave
    // an untracked remote session. Degrade to collect-only and say so.
    notes.push(`本机无法登记回报任务（${String(error?.message ?? error)}）；远端回报会通过链路/对账写入本地记录，用 guild_collect 读取。`)
    if (settings.reportDelivery === 'job') {
      notes.push('reportDelivery: "job" 在远端委托上降级为 collect-only：对端已经接收，不能把已投递的委托回滚。')
    }
  }

  // The peer may have reported before this instance registered its job: the
  // event handler patches the cache but has no receiver to settle yet. Settle
  // the freshly registered job from the cached terminal state, and run one
  // reconciliation to cover an event that raced `cache.add`.
  const raced = cache.get(questId)
  if (raced !== undefined && (raced.status === 'completed' || raced.status === 'declined')) {
    if (jobId !== undefined) {
      if (raced.status === 'completed') {
        questJobs.deliver(questId, {
          status: 'completed',
          result: remoteReportResult(peer, questId, String(raced.summary ?? ''), Array.isArray(raced.artifacts) ? raced.artifacts : []),
          detail: `reported by peer ${peer.id}`,
        }, 1)
      } else {
        questJobs.deliver(questId, {
          status: 'failed',
          detail: `declined by peer ${peer.id}: ${String(raced.summary ?? '')}`,
        }, 1)
      }
    }
  } else {
    void inbox.reconcile(peer)
  }

  return {
    questId,
    sessionId,
    clientSessionId,
    workspace: record.workspace,
    path: record.workspacePath,
    permission: record.permission,
    mode,
    status: 'in_progress',
    round: 1,
    peer: peer.id,
    peerName: peer.name,
    ...(wantedSelection === undefined ? {} : { selection: wantedSelection }),
    notes,
    ...(jobId === undefined ? {} : { jobId }),
  }
}

/**
 * Render the second, machine-readable block for a remote publish result.
 * Kept next to the publish logic so the block and the record cannot drift.
 * @param {object} value - tool result value.
 * @returns {object} text block.
 */
export function remoteQuestBlock(value) {
  return recordBlock(questRecord({
    questId: value.questId,
    clientSessionId: value.clientSessionId,
    contractorSessionId: value.sessionId,
    workspace: value.workspace,
    workspacePath: value.path,
    permission: value.permission,
    mode: value.mode,
    delivery: value.jobId === undefined ? 'remote' : 'job',
    round: value.round,
    ...(value.selection === undefined ? {} : { selection: value.selection }),
    ...(value.jobId === undefined ? {} : { jobId: value.jobId }),
    remote: {
      role: 'client',
      peer: value.peer,
      peerName: value.peerName,
      questId: value.questId,
    },
  }))
}

/** Text paragraph the remote publish result renders. */
export function remotePublishText(value) {
  return [
    `已把委托交给远端节点「${value.peerName}」（${value.peer}）的工作区「${value.workspace}」的新会话（${value.sessionId}），初始权限：${value.permission}。`,
    value.mode === 'unattended'
      ? '回报方式：无人值守（受托会话完成后直接回报）。'
      : '回报方式：人在环（受托会话先给该会话里的用户过目，确认后才回报）。',
    value.selection === undefined
      ? '模型：远端部署默认模型（未指定）。'
      : `模型：${selectionLabel(value.selection)}（由远端校验并只作用于该会话）。`,
    '该会话已在远端工作区侧栏中，你可以直接在那边打开、插话或修改权限。',
    '报告通过本机到远端的常驻事件流推回；常驻链路断开时任务保持 in_progress，远端恢复并完成后会自动对账，不会自动判失败。',
    value.jobId === undefined
      ? '本机没有后台任务承载回报；用 guild_collect 读取远端回报。'
      : `回报由后台任务 ${value.jobId} 承载：报告就绪时会通知本会话，用 job_output 读取；也可以随时用 guild_collect 主动对账。`,
    ...value.notes.map(note => `注意：${note}`),
  ].join('\n')
}
