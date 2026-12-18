/**
 * Local implementation of `guild_collect`'s refresh step: pick up a report the
 * client's in-memory cache has not seen yet.
 *
 * A live agent is enough (its own log rebuilds the cache). A cold
 * agent has no local Session, so its message-aligned history is read once
 * and folded by round; a missing/older report is a note, never a hang. Remote
 * records are reconciled by the peer implementation.
 * @module dsh-session-guild/lib/local/tools/collect
 */

import { records } from '../../shared/records.js'
import { signals } from '../../shared/signals.js'

/** Message budget for one cold agent read; the report is its last turn's result. */
const COLD_PAGE_MESSAGES = 200

/**
 * Find the newest round's summary for one commission in a cold history page.
 * Later rounds append a `guild.report` block per round, so the page is folded
 * by round: an old round's report must not answer an open newer round.
 * @param {readonly object[] | undefined} records - `SessionEventsPage.records`.
 * @param {string} commissionId - commission whose report is wanted.
 * @returns {{ summary: string, round: number, outcome: string, artifacts?: object[], files?: object[] } | undefined} the recorded report.
 */
function reportSummaryOf(rows, commissionId) {
  let found
  for (const row of rows ?? []) {
    const data = row?.event?.data
    const blocks = []
    if (Array.isArray(data?.content)) blocks.push(...data.content)
    if (Array.isArray(data?.message?.content)) blocks.push(...data.message.content)
    if (blocks.length === 0) continue
    const report = records.machineRecord({ content: blocks }, records.RECORD_KIND.Report)
    if (report === undefined || String(report.commissionId) !== String(commissionId)) continue
    const round = Number.isSafeInteger(report.round) && report.round > 0 ? report.round : 1
    if (found !== undefined && round < found.round) continue
    if (typeof report.summary === 'string' && report.summary !== '') {
      const outcome = report.outcome === 'declined' ? 'declined' : 'completed'
      const artifacts = records.artifactRecords(report.artifacts)
      const files = records.fileRecords(report.files)
      found = {
        summary: report.summary,
        round,
        outcome,
        ...(artifacts === undefined ? {} : { artifacts }),
        ...(files === undefined ? {} : { files }),
      }
    }
  }
  return found
}

/**
 * @param {{ runtime: object, record: object }} deps
 * @returns {Promise<string | undefined>} why the commission state is still unknown, when it is.
 */
async function refreshLocalCommission({ runtime, record }) {
  const { cache, sessions, sessionController } = runtime
  if (record.status === records.RECORD_STATUS.Completed || record.status === records.RECORD_STATUS.Declined) return undefined
  if (record.remote?.role === 'client') {
    throw new Error('refreshLocalCommission 只处理本地委托；远端记录必须与节点对账')
  }

  const live = await sessions.liveSession(record.commissionSessionId)
  if (live !== undefined) {
    await cache.ensureAgent(live)
    return undefined
  }
  const controller = sessionController
  if (typeof controller?.events !== 'function') return 'commissionSession 未加载，无法读取其历史'
  try {
    const page = await controller.events({
      address: { kind: 'session', sessionId: record.commissionSessionId },
      maxMessages: COLD_PAGE_MESSAGES,
    }, signals.commitSignal())
    const report = reportSummaryOf(page?.records, record.id)
    if (report === undefined) return 'commissionSession 未加载，且历史中没有找到该委托的回报'
    const round = Number(record.round) || 1
    if (report.round < round) {
      return `commissionSession 未加载，历史中只有第 ${report.round} 轮的旧回报，当前第 ${round} 轮还没有回报`
    }
    await cache.patch(record.id, {
      status: report.outcome,
      outcome: report.outcome,
      round: report.round,
      summary: report.summary,
      artifacts: report.artifacts,
      files: report.files,
      reportedAt: Date.now(),
    })
    return undefined
  } catch (error) {
    return `commissionSession 未加载，读取历史失败：${String(error?.message ?? error)}`
  }
}

export const collect = Object.freeze({ refreshLocalCommission })
