/**
 * Pure `output.render` functions for the Guild tools.
 *
 * Each renderer receives the host's `(args, value)` pair and returns the text
 * and record blocks for one tool result. Renderers never access runtime
 * services, so every branch is directly testable without constructing a host.
 * @module dsh-session-guild/lib/tools/render
 */

import { artifactsText } from '../shared/report-common.js'
import { reportRecord, recordBlock } from '../shared/records.js'

/**
 * Render `guild_list_workspaces`.
 * @param {object} _args - tool arguments.
 * @param {object} value - tool result.
 * @returns {object[]} text blocks.
 */
export function renderListWorkspaces(_args, value) {
  const nodes = new Map((Array.isArray(value.nodes) ? value.nodes : []).map(node => [node.id, node]))
  return [{
    type: 'text',
    text: (() => {
      return (value.localError === undefined ? '' : `本机工作区不可用：${value.localError}\n\n`)
        + (value.workspaces.length === 0
          ? '没有已注册的工作区。'
          : value.workspaces.map(item => {
            const locator = item.node !== undefined
              ? `[${nodes.get(item.node)?.name ?? item.node}]`
              : item.implementation === undefined || item.implementation === 'local'
                ? '[本机]'
                : `[${item.implementation}]`
            const location = item.path === undefined ? '' : ` → ${item.path}`
            const ref = item.node === undefined ? '' : ` (${item.node}/${item.id})`
            return `${item.current ? '* ' : '- '}${locator} ${item.title}${location}${ref}`
          }).join('\n'))
        + (Array.isArray(value.nodes) && value.nodes.length > 0
          ? `\n\n远端节点：\n${value.nodes.map(node => {
            const label = `${node.name} (${node.id}) ${node.url}`
              + `${node.implementation === undefined ? '' : ` [${node.implementation}]`}`
            return `- ${label}${Array.isArray(node.groups) && node.groups.length > 0 ? `，组：${node.groups.join('、')}` : ''}`
          }).join('\n')}`
          : '')
    })(),
  }]
}

/**
 * Render `guild_publish_commission`.
 * @param {object} _args - tool arguments.
 * @param {object} value - tool result.
 * @returns {object[]} text blocks.
 */
export function renderPublishCommission(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

/**
 * Render `guild_list_commissions`.
 * @param {object} _args - tool arguments.
 * @param {object} value - tool result.
 * @returns {object[]} text blocks.
 */
export function renderListCommissions(_args, value) {
  return [{
    type: 'text',
    text: value.commissions.length === 0
      ? '当前没有委托。'
      : value.commissions.map(item => {
        const flags = [
          item.status === 'completed' ? '已完成' : undefined,
          item.status === 'declined' ? '已拒绝' : undefined,
          item.status === 'failed' ? '失败' : undefined,
          item.archived ? '已归档' : undefined,
          item.running ? '执行中' : undefined,
          item.status === 'in_progress' && !item.archived && !item.running ? '等待中' : undefined,
        ].filter(Boolean).join('，')
        const selection = item.selection
        const model = selection === undefined
          ? ''
          : `，模型 provider=${selection.provider}，model=${selection.model}`
            + (selection.reasoningEffort === undefined ? '' : `，reasoningEffort=${selection.reasoningEffort}`)
        const round = item.round > 1 ? `，第 ${item.round} 轮` : ''
        const extra = item.extra !== null && typeof item.extra === 'object' ? item.extra : undefined
        const nodeName = typeof extra?.nodeName === 'string' && extra.nodeName !== ''
          ? extra.nodeName
          : typeof extra?.node === 'string' && extra.node !== '' ? extra.node : undefined
        const node = nodeName === undefined ? '' : ` @${nodeName}`
        const files = Array.isArray(item.files) && item.files.length > 0 ? `，${item.files.length} 个文件` : ''
        const acl = item.group === undefined ? '' : `，ACL ${item.group}/${item.access.owner}${item.access.group}${item.access.other}`
        return `${item.status === 'completed' ? '✔' : item.status === 'declined' ? '✕' : '◌'} ${item.title} → ${item.workspace}${node}（${flags}${round}${model}${files}${acl}）`
      }).join('\n'),
  }]
}

/**
 * Render `guild_collect`.
 * @param {object} _args - tool arguments.
 * @param {object} value - tool result.
 * @returns {object[]} text blocks.
 */
export function renderCollect(_args, value) {
  const commission = value.commission
  const round = commission.round > 1 ? `，第 ${commission.round} 轮` : ''
  const mark = commission.status === 'completed' ? '✔' : commission.status === 'declined' ? '✕' : '◌'
  const extra = commission.extra !== null && typeof commission.extra === 'object' ? commission.extra : undefined
  const nodeName = typeof extra?.nodeName === 'string' && extra.nodeName !== '' ? extra.nodeName : undefined
  const node = nodeName === undefined ? '' : `[${nodeName}] `
  const head = `${mark} ${commission.title} → ${node}${commission.workspace}（${commission.status}${round}）`
  const report = value.report
  const lines = [
    head,
    commission.jobId === undefined ? '' : `job: ${commission.jobId}`,
    ...(report?.files === undefined
      ? []
      : [`回传文件：${report.files.map(file => `${file.name} [${file.location.protocol}]${Number.isSafeInteger(file.bytes) ? `（${file.bytes} B）` : ''}`).join('，')}`]),
    report?.summary === undefined ? '' : report.summary,
    ...(report?.artifacts === undefined
      ? []
      : [
          nodeName === undefined
            ? '交付产物（本机路径）：'
            : `交付产物（远端节点「${nodeName}」上的路径，文件未跨机传输）：`,
          ...report.artifacts.map(artifact => `- ${artifact.artifactLine}`),
        ]),
    commission.notes === undefined ? '' : `注意：${commission.notes.join('；')}`,
  ]
  return [{ type: 'text', text: lines.filter(line => line !== '').join('\n') }]
}

/**
 * Render `guild_append`.
 * @param {object} _args - tool arguments.
 * @param {object} value - tool result.
 * @returns {object[]} text blocks.
 */
export function renderAppend(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

/**
 * Render `guild_resume`.
 * @param {object} _args - tool arguments.
 * @param {object} value - tool result.
 * @returns {object[]} text blocks.
 */
export function renderResume(_args, value) {
  return [{
    type: 'text',
    text: value.resumed.length === 0
      ? '没有需要继续的委托。'
      : value.resumed.map(item => {
        const commission = item.commission
        const action = item.restored ? '已从归档恢复' : '保持原会话'
        const title = commission.title === commission.commissionId ? '' : ` ${commission.title}`
        const notes = commission.notes === undefined ? '' : `，${commission.notes.join('；')}`
        return `${commission.commissionId}${title}（${action}${item.delivered ? '，已发送继续指令' : '，未发送继续指令'}${notes}）`
      }).join('\n'),
  }]
}

/**
 * Render `guild_report`.
 * @param {object} args - tool arguments.
 * @param {object} value - tool result.
 * @returns {object[]} the receipt text and the durable `guild.report` block.
 */
export function renderReport(args, value) {
  const round = value.round > 1 ? `第 ${value.round} 轮` : '本轮'
  const artifacts = artifactsText(value.artifacts ?? [], value.delivery === 'remote')
  const head = (() => {
    if (value.outcome === 'declined') {
      return `已把拒绝结果（${round}）交给 ${value.to}：${String(args?.summary ?? '').trim()}`
    }
    if (value.settled) {
      return `摘要已交给委托会话 ${value.to} 的后台任务 ${String(value.jobId)}，${round}委托已标记为 completed。`
    }
    if (value.delivery === 'prompt') {
      return `摘要已作为消息投递给委托会话 ${value.to}，${round}委托已标记为 completed。`
    }
    if (value.delivery === 'remote') {
      return `摘要已记录到本机委托账本（远端委托 ${value.commissionId}），commissionClient 会通过链路或对账读取。${value.note ?? ''}`
    }
    return `摘要已记录到委托账本（commissionAgent ${value.commissionId}），委托会话没有活跃的接收任务；`
      + `${value.note ?? ''}它下次用 guild_collect 即可读到。`
  })()
  return [
    { type: 'text', text: [head, ...artifacts].join('\n') },
    recordBlock(reportRecord({
      commissionId: value.commissionId,
      round: value.round,
      outcome: value.outcome,
      summary: String(args?.summary ?? '').trim(),
      ...(value.artifacts === undefined ? {} : { artifacts: value.artifacts }),
      ...(value.files === undefined ? {} : { files: value.files }),
    })),
  ]
}
