/**
 * Local implementation of `guild_resume`: restore an archived agent with
 * the original Session and wake it in place.
 *
 * The entry tool picks the records and catches failures into the resumed row;
 * this function returns one row. It never reopens the round, never changes
 * status, and never registers a report job — a completed commission is woken only so
 * `guild_append` has a live session to land in.
 * @module dsh-session-guild/lib/local/tools/resume
 */

import { randomUUID } from 'node:crypto'
import { compat } from '../../shared/compat.js'
import { records } from '../../shared/records.js'
import { signals } from '../../shared/signals.js'
import { common } from '../../shared/common.js'

/**
 * @typedef {import('../../../types/domain.js').CommissionRecord} CommissionRecord
 * @typedef {import('../../../types/domain.js').GuildRuntime} GuildRuntime
 * @typedef {import('../../../types/domain.js').ResumeOutcome} ResumeOutcome
 * @typedef {import('../../../types/host.js').ToolExec} ToolExec
 * @typedef {GuildRuntime & {
 *   workspaces: {
 *     archivedIds(): string[],
 *   },
 *   cache: {
 *     patch(id: string, changes: Record<string, unknown>): unknown,
 *   },
 *   observeCommissionSession(sessionId: string): Promise<{ archived: boolean, running: boolean, active: boolean, live: boolean }>,
 *   sessionController?: {
 *     prompt(input: object, signal?: AbortSignal): Promise<unknown>,
 *   },
 *   workspaceRegistry?: object,
 * }} LocalRuntime
 */

/**
 * @param {{
 *   runtime: GuildRuntime,
 *   record: CommissionRecord,
 *   exec: ToolExec,
 * }} deps
 * @returns {Promise<ResumeOutcome>}
 */
async function resumeLocalCommission({ runtime, record, exec }) {
  const { workspaces, cache, observeCommissionSession, sessionController, workspaceRegistry } = /** @type {LocalRuntime} */ (runtime)
  const agentId = String(record.commissionSessionId)
  const completed = record.status === records.RECORD_STATUS.Completed
  /** @type {ResumeOutcome} */
  const outcome = { commissionId: String(record.id), sessionId: agentId, restored: false, delivered: false }

  const service = sessionController
  if (service === undefined) throw new Error('sessionController 未挂载，无法恢复 commissionSession')

  if (workspaces.archivedIds().includes(agentId)) {
    const registryService = workspaceRegistry
    if (registryService === undefined) throw new Error('workspaceRegistry 不可用，无法恢复已归档的 commissionAgent 会话')
    try {
      outcome.restored = await compat.unarchiveSession(registryService, agentId)
    } catch (error) {
      outcome.note = `从归档恢复失败：${common.errorText(error)}`
    }
    if (!outcome.restored) {
      // A profile without unarchiveSession can still wake the agent in
      // place; it simply stays hidden from the sidebar.
      outcome.note = outcome.note ?? '宿主没有 unarchiveSession；commissionSession 仍在归档列表中，但已唤醒继续执行'
    }
  }

  let observed
  try {
    observed = await observeCommissionSession(agentId)
  } catch (error) {
    // The agent is already restored (when needed) and about to be woken;
    // observation is read-only, so treat a failed read as not running and
    // continue with the wake instead of reporting a false failure.
    observed = undefined
    const observationNote = `无法观察 commissionSession 状态：${common.errorText(error)}`
    outcome.note = outcome.note === undefined || outcome.note === ''
      ? observationNote
      : `${outcome.note}；${observationNote}`
  }
  if (observed !== undefined && observed.running) {
    outcome.note = 'commissionSession 已在执行，跳过'
    return outcome
  }

  await service.prompt({
    sessionId: agentId,
    requestId: `resume:${record.id}:${randomUUID()}`,
    mode: 'queue',
    content: [{
      type: 'text',
      // A completed commission must not report again: its round is settled.
      // The wake exists so the follow-up append has a live session to
      // land in, and says exactly that.
      text: completed
        ? `[guild resume #${record.id}]\n这条委托已回报完成；本次恢复会话是为了让 commissionClient 用 guild_append 追加下一轮。请等待追加指令，不要主动回报。`
        : `[guild resume #${record.id}]\n用户要求继续这条委托。请接着上一轮的工作做下去。`,
    }],
  }, signals.turnSignal(exec))
  outcome.delivered = true
  if (completed) outcome.note = outcome.note ?? '等待 guild_append 追加下一轮'
  await cache.patch(record.id, {
    resumedAt: Date.now(),
    resumeCount: (Number(record.resumeCount) || 0) + 1,
  })
  return outcome
}

export const resume = Object.freeze({ resumeLocalCommission })
