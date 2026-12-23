/**
 * Background-job bridge for commission reports.
 *
 * A commission's report is a value, and the Harness job registry already owns that
 * shape: `jobs.start` registers the work synchronously and returns an id, the
 * producer's `done` settles it later, and `JobOutcome.result` is handed to the
 * model once by its next `job_output` read. That is what lets the client
 * collect a report as a tool result instead of admitting a `user/message`
 * through `sessionController.prompt`.
 *
 * The bridge holds no durable state of its own. The report is durable twice
 * over: the agent's `guild_report` tool result carries the `guild.report`
 * block (with the summary), and the client's `guild.commission` block carries the
 * job id. When the receiver is gone — a restart, or the owner's disposal
 * cancelling the job — `guild_report` records the report in the cache and the
 * durable block instead of falling back to a message, and `guild_collect`
 * rebuilds it from the agent's Session.
 *
 * The receiver map is shared through the application root scope passed in by
 * `index.js`: an HMR reload (this plugin's `lib/` is a watch root) disposes the
 * running instance and applies a fresh one, while the host's job registry
 * keeps the old instance's `done` promise alive. The replacement instance
 * reaches the same map and settles jobs its predecessor registered. Only a
 * genuinely gone handle (for example a replaced `jobs` service or a pre-fix
 * zombie) degrades to a note and the `guild_collect` cleanup hint.
 *
 * @module dsh-session-guild/lib/runtime/commission-jobs
 */

import { records } from '../shared/records.js'
import { remoteHelper } from '../shared/remote-helper.js'

/** @typedef {import('../../types/domain.js').CommissionRecord} CommissionRecord */
/** @typedef {import('../../types/domain.js').NormalizedConfig} NormalizedConfig */
/** @typedef {import('../../types/host.js').JobsService} JobsService */
/** @typedef {import('../../types/host.js').Logger} Logger */
/** @typedef {import('../../types/host.js').SessionControllerService} SessionControllerService */
/** @typedef {import('./cache.js').CommissionCache} CommissionCache */

/**
 * Terminal outcome settled into one report job.
 * @typedef {{ status: 'completed' | 'killed' | 'failed', result?: string, detail?: string }} JobOutcome
 */

/**
 * Live settlement handle for one report job.
 * @typedef {{ jobId: string, round: number, settle: (outcome: JobOutcome) => void }} JobReceiver
 */

/**
 * Report-job bridge surface consumed by tools and status application.
 * @typedef {Object} CommissionJobs
 * @property {(record: CommissionRecord, toolCall?: { callId: string, rootCallId: string }) => { delivery: 'job', jobId: string } | { delivery: 'prompt' }} start
 * @property {(commissionId: string, outcome: JobOutcome, round?: number) => string | undefined} deliver
 * @property {(commissionId: string, detail: string, round?: number) => void} fail
 */

/** Producer kind: also the job id prefix (`guild-commission-<short-uuid>`). */
const COMMISSION_JOB_KIND = 'guild-commission'

/**
 * @param {{
 *   jobs?: JobsService,
 *   controller?: SessionControllerService,
 *   logger?: Logger,
 *   settings: NormalizedConfig,
 *   cache: CommissionCache,
 *   receivers?: Map<string, JobReceiver>,
 * }} deps
 * @returns {CommissionJobs}
 */
function createCommissionJobs({ jobs, controller, logger, settings, cache, receivers = new Map() }) {
  /** commissionId → the live producer's settlement handle. Shared across plugin instances. */
  // A killed report job is otherwise only visible in the host job registry:
  // let cold cache rebuilds map its terminal status back to `cancelled`.
  cache?.attachJobs?.(jobs)

  /**
   * Register the job that will carry one commission's report.
   *
   * The receiver lands on the shared map, so an HMR reload between this
   * publish and the agent's report cannot lose it: the successor instance
   * settles this job exactly as this one would.
   *
   * The job is owner-fenced to the client session: its disposal cancels the
   * job, and the registry refuses to start one for an owner without a live
   * Agent or an attached job controller. Both refusals are reported as thrown
   * errors so `auto` can fall back to prompt delivery.
   *
   * @param {CommissionRecord} record - commission record (id, clientSessionId, commissionSessionId, workspace, round).
   * @param {{ callId: string, rootCallId: string } | undefined} toolCall - publishing invocation.
   * @returns {{ delivery: 'job', jobId: string } | { delivery: 'prompt' }}
   */
  function start(record, toolCall) {
    const round = Number(record.round) || 1
    if (settings.reportDelivery === 'prompt') return { delivery: 'prompt' }
    if (jobs === undefined) {
      if (settings.reportDelivery === 'job') {
        throw new Error(
          'reportDelivery 为 "job"，但此宿主未提供 jobs 服务；'
          + '请加载 @deepseek-ai/dsh-jobs 和 @deepseek-ai/dsh-tool-jobs，或设置 reportDelivery: "auto"',
        )
      }
      return { delivery: 'prompt' }
    }

    /** @type {(outcome: JobOutcome) => void} */
    let finish
    /** @type {Promise<JobOutcome>} */
    const done = new Promise(resolve => { finish = resolve })
    let ended = false
    /** @type {(outcome: JobOutcome) => void} */
    const settle = outcome => {
      if (ended) return
      ended = true
      receivers.delete(String(record.id))
      finish(outcome)
    }

    const remote = remoteHelper.remoteOf(record)
    const jobId = jobs.start({
      kind: COMMISSION_JOB_KIND,
      // Round 1 keeps the historical label; a reopened round says which one.
      // A remote commission names its node so the job list is unambiguous.
      label: `${record.id}${round > 1 ? `（第 ${round} 轮）` : ''} → ${remote?.role === 'client'
        ? `${remote.nodeName ?? remote.node ?? '节点'}/${record.workspace || record.commissionSessionId}`
        : record.workspace || record.commissionSessionId}`,
      owner: record.clientSessionId,
      ...(toolCall === undefined ? {} : { toolCall }),
      // No producer-side output cap: the agent decides how long its
      // report needs to be, and the host's own tool-output policy bounds
      // what reaches the model. Omitting `outputLimitBytes` keeps it unbounded.
      run: () => ({
        cancel: reason => {
          if (ended) return
          settle({ status: 'killed', detail: typeof reason === 'string' && reason !== '' ? reason : '已取消' })
          cache.patch(record.id, {
            status: /** @type {import('../../types/domain.js').CommissionStatus} */ (records.RECORD_STATUS.Cancelled),
            note: `后台任务已终止${typeof reason === 'string' && reason !== '' ? `：${reason}` : ''}`,
          })
          stopCommissionSession(record)
        },
        done,
      }),
    })

    receivers.set(String(record.id), { jobId, round, settle })
    return { delivery: 'job', jobId }
  }

  /**
   * Settle the live receiver for one commission, if the client still owns it.
   * @param {string} commissionId - commission whose job should settle.
   * @param {JobOutcome} outcome - terminal outcome.
   * @param {number} [round] - the reporting round; a receiver for another round is left alone.
   * @returns {string | undefined} the settled job id, or undefined when no matching receiver is live.
   */
  function deliver(commissionId, outcome, round) {
    const receiver = receivers.get(String(commissionId))
    if (receiver === undefined) return undefined
    if (round !== undefined && receiver.round !== round) return undefined
    receiver.settle(outcome)
    return receiver.jobId
  }

  /**
   * Settle a receiver as failed without a report; used when commission delivery
   * itself failed after the job was registered.
   * @param {string} commissionId - commission to fail.
   * @param {string} detail - terminal reason.
   * @param {number} [round] - the round whose registration is being abandoned.
   * @returns {void}
   */
  function fail(commissionId, detail, round) {
    deliver(commissionId, { status: 'failed', detail }, round)
  }

  /**
   * Stop the agent's current turn after the client killed the commission.
   * Best effort: a cold or already-idle agent simply rejects nothing.
   * @param {CommissionRecord} record - commission record.
   * @returns {void}
   */
  function stopCommissionSession(record) {
    if (remoteHelper.isClient(record)) {
      // Remote p2p and Guild Server commissions have no cancel endpoint: killing
      // the local report job only frees the local record (marked cancelled). The
      // remote turn is left alone.
      return
    }
    try {
      controller?.cancel?.({ sessionId: record.commissionSessionId })
    } catch (error) {
      logger?.warn?.(
        `session-guild: 委托 ${String(record.id)} 取消后，无法停止 commissionAgent ${String(record.commissionSessionId)}：${String(error)}`,
      )
    }
  }

  return { start, deliver, fail }
}

export const commissionJobs = Object.freeze({ COMMISSION_JOB_KIND, createCommissionJobs })
