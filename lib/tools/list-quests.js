/**
 * `guild_list_quests`: the client session's cross-workspace quest list.
 * Status is quest state; archived/running are only live observations.
 * A quest shows its current round and the model it was told to use (when the
 * publish named one), so a delegated review can be checked at a glance.
 * @module dsh-session-guild/lib/tools/list-quests
 */

import { selectionLabel } from '../shared/models.js'
import { createTargetContext } from '../targets/context.js'
import { targetKindOfRecord } from '../targets/record.js'

/** Model-facing copy; the schema below stays structural. */
const PARAMETER_DESCRIPTION = {
  tool: 'List this session\'s cross-workspace quests. `in_progress` means the contractor session has not reported back yet, '
    + 'even when it is idle, waiting for permission, interrupted, or archived. `completed` appears only after the contractor '
    + 'called guild_report. The current round is shown: guild_append opens the next round after a report. Use it to answer '
    + '"what is still running in other workspaces" and to find '
    + 'archived contractors that guild_resume should restore.',
}

/**
 * @param {object} runtime
 */
export function createListQuestsTool(runtime) {
  const { cache, peers, inbox, targets } = runtime

  return {
    name: 'guild_list_quests',
    description: PARAMETER_DESCRIPTION.tool,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          quests: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                questId: { type: 'string' },
                sessionId: { type: 'string' },
                workspace: { type: 'string' },
                title: { type: 'string' },
                status: { type: 'string' },
                group: { type: 'string' },
                access: {
                  type: 'object',
                  properties: {
                    owner: { type: 'string' },
                    group: { type: 'string' },
                    other: { type: 'string' },
                  },
                  required: ['owner', 'group', 'other'],
                  additionalProperties: false,
                },
                round: { type: 'integer' },
                model: { type: 'string' },
                files: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      name: { type: 'string' },
                      bytes: { type: 'integer' },
                    },
                    required: ['name'],
                    additionalProperties: false,
                  },
                },
                peer: { type: 'string' },
                peerName: { type: 'string' },
                archived: { type: 'boolean' },
                running: { type: 'boolean' },
                note: { type: 'string' },
              },
              required: ['questId', 'workspace', 'title', 'status', 'round', 'archived', 'running'],
              additionalProperties: false,
            },
          },
        },
        required: ['quests'],
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.quests.length === 0
          ? '当前没有委托。'
          : value.quests.map(item => {
            const flags = [
              item.status === 'completed' ? '已完成' : undefined,
              item.status === 'declined' ? '已拒绝' : undefined,
              item.status === 'failed' ? '失败' : undefined,
              item.archived ? '已归档' : undefined,
              item.running ? '执行中' : undefined,
              item.status === 'in_progress' && !item.archived && !item.running ? '等待中' : undefined,
            ].filter(Boolean).join('，')
            const model = item.model === undefined ? '' : `，模型 ${item.model}`
            const round = item.round > 1 ? `，第 ${item.round} 轮` : ''
            const peer = item.peerName === undefined ? '' : ` @${item.peerName}`
            const files = Array.isArray(item.files) && item.files.length > 0 ? `，${item.files.length} 个文件` : ''
            const acl = item.group === undefined ? '' : `，ACL ${item.group}/${item.access.owner}${item.access.group}${item.access.other}`
            return `${item.status === 'completed' ? '✔' : item.status === 'declined' ? '✕' : '◌'} ${item.title} → ${item.workspace}${peer}（${flags}${round}${model}${files}${acl}）`
          }).join('\n'),
      }],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('guild_list_quests requires an Agent-backed session')
      await cache.ensureClient(agent.session)
      const records = cache.byClient(String(agent.session.id))
      const quests = []
      for (const original of records) {
        const isRemote = original.remote?.role === 'client'
        let observed
        let targetNote
        try {
          const kind = targetKindOfRecord({ record: original, role: 'client', peers })
          const entry = targets.get(kind)
          if (entry === undefined) {
            observed = { archived: false, running: false }
            targetNote = `target "${kind}" is not installed or has been unloaded`
          } else if (typeof entry.observe !== 'function') {
            observed = { archived: false, running: false }
            targetNote = `target "${entry.label}" (${kind}) does not support observe`
          } else {
            observed = await entry.observe({ record: original, exec }, createTargetContext({ runtime, entry }))
          }
        } catch {
          observed = { archived: false, running: false }
        }
        const record = cache.get(original.id) ?? original
        const model = selectionLabel(record.selection)
        const link = isRemote ? inbox.stateOf(record.remote.peer) : undefined
        const linkNote = link !== undefined && (link.state === 'offline' || link.state === 'unauthorized' || link.state === 'stopped')
          ? `远端节点「${record.remote.peerName ?? record.remote.peer}」链路 ${link.state}${link.error === undefined ? '' : `：${link.error}`}`
          : undefined
        const note = [linkNote, targetNote, typeof record.note === 'string' && record.note !== '' ? record.note : undefined]
          .filter(value => value !== undefined).join('；')
        quests.push({
          questId: String(record.id),
          ...(record.contractorSessionId === undefined || record.contractorSessionId === ''
            ? {}
            : { sessionId: String(record.contractorSessionId) }),
          workspace: String(record.workspace ?? ''),
          title: String(record.label ?? record.id),
          status: String(record.status ?? 'in_progress'),
          ...(typeof record.group === 'string' && record.group !== '' ? { group: record.group } : {}),
          ...(record.access !== undefined ? { access: record.access } : {}),
          round: Number(record.round) || 1,
          ...(model === undefined ? {} : { model }),
          ...(Array.isArray(record.files) && record.files.length > 0
            ? { files: record.files.map(file => ({ name: String(file.name), ...(Number.isSafeInteger(file.bytes) ? { bytes: file.bytes } : {}) })) }
            : {}),
          ...(isRemote ? { peer: String(record.remote.peer ?? ''), peerName: String(record.remote.peerName ?? '') } : {}),
          archived: observed.archived === true,
          running: observed.running === true,
          ...(note === '' ? {} : { note }),
        })
      }
      return { quests }
    },
  }
}
