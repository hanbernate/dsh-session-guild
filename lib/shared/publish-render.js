/**
 * Shared render helpers for a remote publish result. The value shape is the
 * same for direct and guild-server targets; only the wire and id source differ.
 * @module dsh-session-guild/lib/shared/publish-render
 */

import { filesSummary } from './files.js'
import { recordBlock, questRecord } from './records.js'

/**
 * The machine-readable `guild.quest` block for a remote publish result.
 * @param {object} value - tool result value.
 * @returns {object} text block.
 */
export function remoteQuestBlock(value) {
  return recordBlock(questRecord({
    questId: value.questId,
    clientSessionId: value.clientSessionId,
    ...(value.sessionId === undefined ? {} : { contractorSessionId: value.sessionId }),
    workspace: value.workspace,
    workspacePath: value.path,
    sandboxPermission: value.sandboxPermission,
    ...(value.group === undefined ? {} : { group: value.group }),
    ...(value.access === undefined ? {} : { access: value.access }),
    delivery: value.jobId === undefined ? 'remote' : 'job',
    round: value.round,
    ...(value.targetKind === undefined ? {} : { targetKind: value.targetKind }),
    ...(value.jobId === undefined ? {} : { jobId: value.jobId }),
    remote: {
      role: 'client',
      peer: value.peer,
      peerName: value.peerName,
      questId: value.questId,
    },
  }))
}

/**
 * The machine-readable block for a target that does not identify itself as a
 * peer (no `peer`/`peerName` result fields). The target kind is the durable
 * dispatch key; no remote marker is fabricated.
 */
export function targetQuestBlock(value) {
  return recordBlock(questRecord({
    questId: value.questId,
    clientSessionId: value.clientSessionId,
    ...(value.sessionId === undefined ? {} : { contractorSessionId: value.sessionId }),
    workspace: value.workspace,
    workspacePath: value.path,
    sandboxPermission: value.sandboxPermission,
    ...(value.group === undefined ? {} : { group: value.group }),
    ...(value.access === undefined ? {} : { access: value.access }),
    delivery: value.jobId === undefined ? 'remote' : 'job',
    round: value.round,
    ...(value.targetKind === undefined ? {} : { targetKind: value.targetKind }),
    ...(value.jobId === undefined ? {} : { jobId: value.jobId }),
    ...(value.files === undefined ? {} : { files: value.files }),
  }))
}

/** Text paragraph the remote publish result renders. */
export function remotePublishText(value) {
  const session = value.sessionId === undefined ? '新会话' : `新会话（${value.sessionId}）`
  const permission = value.sandboxPermissionKnown === false
    ? `请求权限：${value.sandboxPermission === '' ? '未指定' : value.sandboxPermission}；实际授予值由目标节点决定（wire 不返回）。`
    : `初始权限：${value.sandboxPermission}。`
  return [
    `已把委托交给远端节点「${value.peerName}」（${value.peer}）的工作区「${value.workspace}」的${session}${value.sandboxPermissionKnown === false ? '' : `，${permission}`}`,
    ...(value.sandboxPermissionKnown === false ? [permission] : []),
    ...(value.group === undefined
      ? []
      : [`ACL：group ${value.group}，access ${value.access.owner}${value.access.group}${value.access.other}（与 sandbox 权限是两套概念）。`]),
    '模型：远端部署默认模型（远端委托不支持指定模型）。',
    ...(value.files === undefined
      ? []
      : [`随委托投递：${filesSummary(value.files)}（已跨机传输，只读副本）。`]),
    '该会话已在远端工作区侧栏中，你可以直接在那边打开、插话或修改权限。',
    '报告通过本机到远端的常驻事件流推回；常驻链路断开时任务保持 in_progress，远端恢复并完成后会自动对账，不会自动判失败。',
    value.jobId === undefined
      ? '本机没有后台任务承载回报；用 guild_collect 读取远端回报。'
      : `回报由后台任务 ${value.jobId} 承载：报告就绪时会通知本会话，用 job_output 读取；也可以随时用 guild_collect 主动对账。`,
    ...value.notes.map(note => `注意：${note}`),
  ].join('\n')
}

/** Text paragraph for a non-local target whose result has no peer fields. */
export function targetPublishText(value, targetLabel) {
  const session = value.sessionId === undefined ? '新会话' : `新会话（${value.sessionId}）`
  const permission = value.sandboxPermissionKnown === false
    ? `请求权限：${value.sandboxPermission === '' ? '未指定' : value.sandboxPermission}；实际授予值由目标决定。`
    : `初始权限：${value.sandboxPermission}。`
  return [
    `已把委托交给目标「${targetLabel}」的工作区「${value.workspace}」的${session}${value.sandboxPermissionKnown === false ? '' : `，${permission}`}`,
    ...(value.sandboxPermissionKnown === false ? [permission] : []),
    ...(value.group === undefined
      ? []
      : [`ACL：group ${value.group}，access ${value.access.owner}${value.access.group}${value.access.other}（与 sandbox 权限是两套概念）。`]),
    ...(value.files === undefined
      ? []
      : [`随委托投递：${filesSummary(value.files)}（只读副本）。`]),
    '该会话由目标扩展管理；回报通过该目标的链路交付，也可以用 guild_collect 主动读取。',
    ...value.notes.map(note => `注意：${note}`),
  ].join('\n')
}
