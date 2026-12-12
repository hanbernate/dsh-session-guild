/**
 * `guild_report`: the contractor returns a summary to the client session and
 * completes the quest. A job-delivered report settles the client's background
 * job, whose `result` the client reads with `job_output`; only a quest
 * published in the legacy prompt mode admits a user message.
 *
 * The same tool exists on every node. A contractor working on a remote quest
 * (`remote.role === "contractor"`) records the report in its own Session and
 * publishes it on the in-process event bus; the initiating node reads it from
 * its peer link or a later reconciliation. It never tries to deliver to a local
 * client session that does not exist.
 *
 * A report may also be `declined`: that is how a receiver says "this machine
 * cannot or will not take this quest" without a receiver-only tool. A declined
 * report closes the round with a reason instead of a summary.
 *
 * The tool description carries the review gate: a quest is human-in-the-loop
 * by default, so the contractor presents the summary in its own session and
 * waits for the user's approval before calling this.
 * @module dsh-session-guild/lib/tools/report
 */

import { stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { directoryOf } from '../paths.js'
import { normalizeArtifacts } from '../remote/protocol.js'
import { artifactLine } from '../remote/apply.js'
import { reportRecord, recordBlock, reportRpcId } from '../records.js'
import { commitSignal } from '../signals.js'

/**
 * Stat every artifact on the machine that produced it, so the client can tell
 * a real delivery from a path the model merely typed. A missing path is still
 * recorded (with `exists: false`) instead of blocking the report.
 * @param {object[]} requested - normalized artifact requests.
 * @param {object} agent - reporting agent.
 * @param {object} host - host facade.
 * @returns {Promise<object[]>} artifacts with existence facts.
 */
async function inspectArtifacts(requested, agent, host) {
  if (requested.length === 0) return []
  const base = directoryOf(host, agent)
  const result = []
  for (const artifact of requested) {
    const target = isAbsolute(artifact.path) || base === undefined
      ? artifact.path
      : resolve(base, artifact.path)
    const inspected = { ...artifact, path: target }
    try {
      const info = await stat(target)
      inspected.exists = true
      inspected.isDirectory = info.isDirectory()
      if (info.isFile()) inspected.bytes = info.size
    } catch {
      inspected.exists = false
    }
    result.push(inspected)
  }
  return result
}

/**
 * @param {object} runtime
 */
export function createReportTool(runtime) {
  const { settings, sessions, cache, host, questJobs, bus } = runtime

  /**
   * Classify why `deliver` found no receiver, using the durable job id the
   * record carries. The registry is read as the owner the record names (the
   * client session — the access the registry's fence allows); any refusal is
   * treated as "gone".
   * @param {object} record - quest record (`jobId`, `clientSessionId`).
   * @returns {string | undefined} the tool-result note, when a job id exists.
   */
  function settlementNote(record) {
    const jobId = typeof record.jobId === 'string' && record.jobId !== '' ? record.jobId : undefined
    if (jobId === undefined) return undefined
    const jobs = host.jobs()
    if (jobs === undefined || typeof jobs.get !== 'function') {
      return `后台任务 ${jobId} 已不可查询（宿主 jobs 服务不在），摘要不会作为任务结果交出；`
    }
    let status
    try {
      status = jobs.get(jobId, record.clientSessionId)?.status
    } catch {
      status = undefined
    }
    if (status === 'running') {
      return `后台任务 ${jobId} 仍在运行，但结算句柄已丢失（插件热重载会重建实例）；`
        + '该任务名额仍被占用，委托方可 job_kill 释放；'
    }
    return `后台任务 ${jobId} 已${status === undefined
      ? '不存在（宿主重启、会话释放或已被终止）'
      : `处于终态 ${status}`}，摘要不会作为任务结果交出；`
  }

  /** Text paragraph for one artifact list. */
  function artifactsText(artifacts, remote) {
    if (artifacts.length === 0) return []
    return [
      remote ? '交付产物（远端机器上的路径，文件未跨机传输）：' : '交付产物（本机路径）：',
      ...artifacts.map(artifact => `- ${artifactLine(artifact)}`),
    ]
  }

  return {
    name: 'guild_report',
    description:
      'Report a quest result back to the client session — but only after the user in this session has approved sending '
      + 'it. Only a session that received a quest may call this. '
      + 'A quest is human-in-the-loop by default: finish the work, put the summary and anything the user must decide in '
      + 'front of the user here, and get their go-ahead before you report. Ask with the question tool whether to send it '
      + '("ok, report it", "回报吧"): it waits for the answer, so a clear yes in the same turn is fine. The only exception '
      + 'is a quest published as unattended, whose delivered requirement says to report when done without stopping; that '
      + 'line overrides this rule. '
      + 'A remote quest also uses this tool: a receiver that cannot or will not take the quest calls it with '
      + '`outcome: "declined"` and a reason in `summary`; a receiver that did the work reports `completed`. '
      + 'When the work produced files, pass `artifacts` with each file\'s absolute path on this machine; the tool checks '
      + 'whether the path exists and reports its size. Files are not transferred to the client, only these paths travel. '
      + 'The summary settles the round and its background job: the client reads it with job_output (or guild_collect) and '
      + 'the quest becomes completed, so this call does not post a chat message into the client session. Report once per '
      + 'round; a second report for the same round is refused. When the client appends a follow-up to a completed quest it '
      + 'opens the next round, and this tool reports that round instead. '
      + 'If the tool result reports that the background job could not be settled, carry that warning into your summary too: '
      + 'the client must know the report is collect-only.',
    parameters: {
      type: 'object',
      properties: {
        summary: {
          type: 'string',
          description: 'Concise result: what changed, key decisions, and anything the client session must confirm. For a declined report this is the reason.',
        },
        outcome: {
          type: 'string',
          enum: ['completed', 'declined'],
          description:
            '`completed` (default) or `declined`. Use `declined` when this machine cannot or will not take the quest: '
            + 'explain why in `summary` and do not start the work.',
        },
        artifacts: {
          type: 'array',
          description:
            'Files or directories the quest produced, with absolute paths on this machine. The client receives the paths '
            + 'and existence/size facts, not the files.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              description: { type: 'string' },
            },
            required: ['path'],
            additionalProperties: false,
          },
        },
      },
      required: ['summary'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          delivered: { type: 'boolean' },
          delivery: { type: 'string' },
          settled: { type: 'boolean' },
          to: { type: 'string' },
          questId: { type: 'string' },
          round: { type: 'integer' },
          outcome: { type: 'string' },
          jobId: { type: 'string' },
          note: { type: 'string' },
          artifacts: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                description: { type: 'string' },
                exists: { type: 'boolean' },
                bytes: { type: 'integer' },
                isDirectory: { type: 'boolean' },
              },
              required: ['path'],
              additionalProperties: false,
            },
          },
        },
        required: ['delivered', 'delivery', 'settled', 'to', 'questId', 'round', 'outcome'],
        additionalProperties: false,
      },
      render: (args, value) => {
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
            return `摘要已记录到本机委托账本（远端委托 ${value.questId}），发起端会通过链路或对账读取。${value.note ?? ''}`
          }
          return `摘要已记录到委托账本（被委托人 ${value.questId}），委托会话没有活跃的接收任务；`
            + `${value.note ?? ''}它下次用 guild_collect 即可读到。`
        })()
        return [
          { type: 'text', text: [head, ...artifacts].join('\n') },
          recordBlock(reportRecord({
            questId: value.questId,
            round: value.round,
            outcome: value.outcome,
            summary: String(args?.summary ?? '').trim(),
            ...(value.artifacts === undefined ? {} : { artifacts: value.artifacts }),
          })),
        ]
      },
    },
    async execute(args, exec) {
      const agent = exec.agent
      const sessionId = agent?.session?.id
      if (sessionId === undefined) throw new Error('guild_report requires an Agent-backed session')
      const summary = String(args?.summary ?? '').trim()
      if (summary.length === 0) throw new Error('summary must not be empty')
      const outcome = args?.outcome === 'declined' ? 'declined' : 'completed'

      await cache.ensureContractor(agent.session)
      const record = cache.byContractor(String(sessionId))
      if (record === undefined) {
        throw new Error('this session did not receive a quest, so there is nothing to report back')
      }
      if (record.status === 'completed' || record.status === 'declined') {
        throw new Error(
          'this quest round was already reported; the client must call guild_append to open the next round before another report',
        )
      }
      const round = Number(record.round) || 1
      const artifacts = outcome === 'declined'
        ? []
        : await inspectArtifacts(
            normalizeArtifacts(args?.artifacts, settings.control?.maxArtifacts ?? 50),
            agent,
            host,
          )
      const notes = []
      if (outcome === 'declined' && Array.isArray(args?.artifacts) && args.artifacts.length > 0) {
        notes.push('declined 回报不记录 artifacts')
      }

      // Remote contractor: record the report in this Session and push it over
      // the peer link. There is no local client Session to deliver to.
      if (record.remote?.role === 'contractor') {
        await cache.patch(record.id, {
          status: outcome,
          outcome,
          round,
          summary,
          artifacts: artifacts.length === 0 ? undefined : artifacts,
          reportedAt: Date.now(),
          ...(outcome === 'declined' ? { note: `已拒绝：${summary}` } : { note: undefined }),
        })
        bus?.publish({
          type: 'quest.reported',
          questId: String(record.id),
          sessionId: String(sessionId),
          round,
          status: outcome,
          outcome,
          summary,
          ...(artifacts.length === 0 ? {} : { artifacts }),
          reportedAt: Date.now(),
        })
        return {
          delivered: true,
          delivery: 'remote',
          settled: false,
          to: record.remote.peerName ?? record.remote.peer ?? '发起端',
          questId: String(record.id),
          round,
          outcome,
          ...(artifacts.length === 0 ? {} : { artifacts }),
          note: outcome === 'declined'
            ? '拒绝已记录；发起端会通过链路或对账读取'
            : '摘要已记录；发起端会通过链路或对账读取',
        }
      }

      const delivery = record.delivery === 'job' ? 'job' : 'prompt'

      if (outcome === 'declined') {
        const note = `已拒绝：${summary}`
        if (delivery === 'prompt') {
          const service = host.controller()
          if (service === undefined) throw new Error('sessionController is not mounted, so the decline cannot be delivered')
          await service.prompt({
            sessionId: record.clientSessionId,
            requestId: reportRpcId(record.id, round),
            mode: 'queue',
            content: [
              { type: 'text', text: `[guild report #${record.id} declined from=${record.workspace || '受托会话'} session=${String(sessionId)}]\n${summary}` },
              recordBlock(reportRecord({
                questId: record.id,
                contractorSessionId: String(sessionId),
                to: record.clientSessionId,
                round,
                outcome: 'declined',
                summary,
              })),
            ],
          }, commitSignal())
          await cache.patch(record.id, { status: 'declined', outcome, round, summary, note, reportedAt: Date.now() })
          return { delivered: true, delivery, settled: false, to: record.clientSessionId, questId: record.id, round, outcome, note }
        }
        const jobId = questJobs.deliver(record.id, {
          status: 'failed',
          detail: `declined by ${String(sessionId)}: ${summary}`,
        }, round)
        await cache.patch(record.id, { status: 'declined', outcome, round, summary, note, reportedAt: Date.now() })
        const settled = jobId !== undefined
        return {
          delivered: settled,
          delivery,
          settled,
          to: record.clientSessionId,
          questId: record.id,
          round,
          outcome,
          ...(jobId === undefined ? {} : { jobId }),
          note: note + (settled ? '' : `（${settlementNote(record) ?? '没有活跃的结算句柄'}）`),
        }
      }

      if (delivery === 'prompt') {
        const service = host.controller()
        if (service === undefined) throw new Error('sessionController is not mounted, so the report cannot be delivered')
        const contractorTitle = await sessions.sessionTitleOf(String(sessionId))
        // Plain text on purpose: `dsh-session:` is the Host's *reference* form,
        // not a link. A raw id fails the receiving turn's parse
        // (`invalid session reference URI`), and a canonical URI makes the Host
        // re-inject the contractor's whole surface into every later client turn.
        const label = record.workspace === undefined || record.workspace === '' ? '受托会话' : `${record.workspace}`
        const text = [
          `[guild report #${record.id} from=${label} session=${String(sessionId)}]`,
          contractorTitle === undefined ? '' : `会话：${contractorTitle}`,
          '',
          summary,
          ...artifactsText(artifacts, record.remote !== undefined),
        ].filter(line => line !== '').join('\n')
        // Deliver first: admission lands durably in the client inbox, so a
        // later quest-state write failure cannot swallow the summary.
        await service.prompt({
          sessionId: record.clientSessionId,
          requestId: reportRpcId(record.id, round),
          mode: 'queue',
          content: [
            { type: 'text', text },
            recordBlock(reportRecord({
              questId: record.id,
              contractorSessionId: sessionId,
              to: record.clientSessionId,
              round,
              outcome: 'completed',
              summary,
              ...(artifacts.length === 0 ? {} : { artifacts }),
            })),
          ],
        }, commitSignal())
        await cache.patch(record.id, {
          status: 'completed',
          outcome: 'completed',
          round,
          summary,
          artifacts: artifacts.length === 0 ? undefined : artifacts,
          reportedAt: Date.now(),
        })
        return {
          delivered: true,
          delivery,
          settled: false,
          to: record.clientSessionId,
          questId: record.id,
          round,
          outcome: 'completed',
          ...(artifacts.length === 0 ? {} : { artifacts }),
          ...(notes.length === 0 ? {} : { note: notes.join(';') }),
        }
      }

      // The job result is the delivery: `job_output` hands it out once, and a
      // live waiter suppresses the completion notice entirely.
      const jobId = questJobs.deliver(record.id, {
        status: 'completed',
        result: summary,
        detail: `reported by ${String(sessionId)}`,
      }, round)
      await cache.patch(record.id, {
        status: 'completed',
        outcome: 'completed',
        round,
        summary,
        artifacts: artifacts.length === 0 ? undefined : artifacts,
        reportedAt: Date.now(),
      })
      const settled = jobId !== undefined
      const note = settled ? undefined : settlementNote(record)
      const combinedNote = [note, ...notes].filter(value => typeof value === 'string' && value !== '').join(';')
      return {
        delivered: settled,
        delivery,
        settled,
        to: record.clientSessionId,
        questId: record.id,
        round,
        outcome: 'completed',
        ...(artifacts.length === 0 ? {} : { artifacts }),
        ...(jobId === undefined ? {} : { jobId }),
        ...(combinedNote === '' ? {} : { note: combinedNote }),
      }
    },
  }
}
