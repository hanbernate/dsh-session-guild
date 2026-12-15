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
 * The receiver map lives only in the plugin instance's memory: an HMR reload
 * (this plugin's `lib/` is a watch root) disposes the running instance and
 * applies a fresh one, so the replacement plugin instance starts with an empty
 * map. A job started before the reload keeps its live `done` promise on the
 * host's job registry, but its settlement handle is gone; a later report
 * records the commission and cannot settle that old job. The tools already
 * degrade with a note, and `guild_collect` flags the zombie job.
 *
 * @module dsh-session-guild/lib/shared/commission-jobs
 */

/** Producer kind: also the job id prefix (`guild-commission-<short-uuid>`). */
export const QUEST_JOB_KIND = 'guild-commission'

/**
 * @param {{
 *   host: object,
 *   settings: object,
 *   cache: object,
 *   cancelRemote?: (record: object) => Promise<unknown> | unknown,
 * }} deps
 */
export function createQuestJobs({ host, settings, cache, cancelRemote }) {
  /** commissionId → the live producer's settlement handle. Instance-local. */
  const receivers = new Map()

  /**
   * Register the job that will carry one commission's report.
   *
   * The receiver lands on this instance's map. An HMR reload between this
   * publish and the agent's report loses it: a report still records the
   * commission, but no settlement handle reaches the old job.
   *
   * The job is owner-fenced to the client session: its disposal cancels the
   * job, and the registry refuses to start one for an owner without a live
   * Agent or an attached job controller. Both refusals are reported as thrown
   * errors so `auto` can fall back to prompt delivery.
   *
   * @param {object} record - commission record (id, clientSessionId, commissionSessionId, workspace, round).
   * @param {{ callId: string, rootCallId: string } | undefined} toolCall - publishing invocation.
   * @returns {{ delivery: 'job', jobId: string } | { delivery: 'prompt' }}
   */
  function start(record, toolCall) {
    const round = Number(record.round) || 1
    if (settings.reportDelivery === 'prompt') return { delivery: 'prompt' }
    const jobs = host.jobs()
    if (jobs === undefined) {
      if (settings.reportDelivery === 'job') {
        throw new Error(
          'reportDelivery is "job" but this host exposes no jobs service; '
          + 'load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs, or set reportDelivery: "auto"',
        )
      }
      return { delivery: 'prompt' }
    }

    let finish
    const done = new Promise(resolve => { finish = resolve })
    let ended = false
    const settle = outcome => {
      if (ended) return
      ended = true
      receivers.delete(String(record.id))
      finish(outcome)
    }

    const jobId = jobs.start({
      kind: QUEST_JOB_KIND,
      // Round 1 keeps the historical label; a reopened round says which one.
      // A remote commission names its node so the job list is unambiguous.
      label: `${record.id}${round > 1 ? ` (round ${round})` : ''} → ${record.remote?.role === 'client'
        ? `${record.remote.peerName ?? record.remote.peer ?? 'peer'}/${record.workspace || record.commissionSessionId}`
        : record.workspace || record.commissionSessionId}`,
      owner: record.clientSessionId,
      ...(toolCall === undefined ? {} : { toolCall }),
      // No producer-side output cap: the agent decides how long its
      // report needs to be, and the host's own tool-output policy bounds
      // what reaches the model. Omitting `outputLimitBytes` keeps it unbounded.
      run: () => ({
        cancel: reason => {
          if (ended) return
          settle({ status: 'killed', detail: typeof reason === 'string' && reason !== '' ? reason : 'cancelled' })
          cache.patch(record.id, {
            status: 'cancelled',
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
   * @param {{ status: 'completed' | 'killed' | 'failed', result?: string, detail?: string }} outcome - terminal outcome.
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
   */
  function fail(commissionId, detail, round) {
    deliver(commissionId, { status: 'failed', detail }, round)
  }

  /**
   * Stop the agent's current turn after the client killed the commission.
   * Best effort: a cold or already-idle agent simply rejects nothing.
   * @param {object} record - commission record.
   */
  function stopCommissionSession(record) {
    if (record.remote?.role === 'client') {
      // The agent lives on another machine; the local controller has no
      // session with that id. Ask the peer to cancel its active turn instead,
      // and never let an unreachable peer block the local cancellation.
      try {
        const pending = cancelRemote?.(record)
        if (pending !== undefined && typeof pending.then === 'function') {
          pending.catch(error => host.logger?.warn?.(
            `session-guild: could not cancel remote agent ${String(record.commissionSessionId)} of ${String(record.id)}: ${String(error)}`,
          ))
        }
      } catch (error) {
        host.logger?.warn?.(
          `session-guild: could not cancel remote agent ${String(record.commissionSessionId)} of ${String(record.id)}: ${String(error)}`,
        )
      }
      return
    }
    try {
      host.controller()?.cancel?.({ sessionId: record.commissionSessionId })
    } catch (error) {
      host.logger?.warn?.(
        `session-guild: could not stop agent ${String(record.commissionSessionId)} after ${String(record.id)} was cancelled: ${String(error)}`,
      )
    }
  }

  return { start, deliver, fail }
}
