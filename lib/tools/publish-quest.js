/**
 * `guild_publish_quest`: create a fresh ordinary Session in another
 * workspace, seed its permission, cache the quest, and deliver its requirement.
 * @module dsh-session-guild/lib/tools/publish-quest
 */

import { filesSummary } from '../shared/files.js'
import { questRecord, recordBlock } from '../shared/records.js'
import { publishLocalQuest } from '../local/tools/publish.js'
import { publishRemoteQuest } from '../remote/tools/publish.js'
import { publishServerQuest } from '../guild-server/tools/publish.js'
import { remotePublishText, remoteQuestBlock } from '../shared/publish-render.js'

/**
 * Archive every contractor of an archived client Session. This is part of the
 * publish-quest tool: the tool owns the relationship that makes the cascade.
 * A repeated event is a no-op because the contractors are already archived.
 * @param {object} runtime
 * @param {{ sessionId?: unknown }} payload - Archive event payload.
 */
export function cascadeArchive(runtime, payload) {
  const clientId = typeof payload?.sessionId === 'string' ? payload.sessionId : undefined
  if (clientId === undefined) return
  void (async () => {
    const clientSession = await runtime.sessions.liveSession(clientId)
    if (clientSession !== undefined) await runtime.cache.ensureClient(clientSession)
    const contractors = runtime.cache.byClient(clientId)
    for (const record of contractors) {
      try {
        const service = runtime.host.registry()
        if (service === undefined) return
        if (runtime.workspaces.archivedIds().includes(record.contractorSessionId)) continue
        await runtime.host.adapter().archive(service, record.contractorSessionId)
      } catch (error) {
        runtime.ctx.logger?.warn?.(`session-guild: could not archive contractor ${String(record.contractorSessionId)} of ${clientId}: ${String(error)}`)
      }
    }
  })()
}

/**
 * @param {object} runtime
 */
export function createPublishQuestTool(runtime) {
  const { permissions, peers } = runtime
  const catalog = permissions.presetCatalog()
  const names = catalog.map(preset => preset.value)
  // The permission module owns the default; this file only embeds its wording.
  const defaultText = permissions.defaultPermissionText()
  const permissionField = {
    type: 'string',
    description:
      `Initial permission of the new session. Pick the value that matches what the user asked for. `
      + `When omitted, the contractor starts with ${defaultText}; pass a higher preset only when the quest needs write access. `
      + `On a remote peer this is a requirement, not a grant: that session starts at the peer's default and its user escalates. `
      + `available: ${names.length > 0 ? names.join(', ') : '(no permission catalog)'}`,
    ...(names.length > 0 ? { enum: names } : {}),
  }

  return {
    name: 'guild_publish_quest',
    description:
      'Publish a quest: start a fresh ordinary session owned by the target workspace (visible in that workspace\'s sidebar), '
      + 'set its initial permission, and deliver the requirement as its first user message. '
      + 'Unlike a subagent, the contractor session gets only the goal and acceptance criteria and works out the design '
      + 'itself; the person there can do the work, direct it, or collaborate, and can escalate its permission while it '
      + 'runs. Use it when the work belongs to a '
      + 'DIFFERENT workspace than the current one (do not reach into that workspace with shell, read, edit, or write tools), '
      + 'when the user asks for a sub-session (子会话) they can see and talk to, or when this session is already long and the '
      + 'work should continue elsewhere. Keep a standard subagent for focused, self-contained pieces that need neither '
      + 'supervision nor a sidebar session. '
      + '`files` carries attachment bytes as read-only attachments, never as model context; a remote target receives them '
      + 'over the peer transfer route, subject to both nodes\' file limits. '
      + 'Quests are independent — one in another workspace shares no files or state with this one — so keep several in flight '
      + 'and collect their reports later; a same-workspace sub-session shares this checkout, so do not publish one that edits '
      + 'files you are editing. '
      + 'With remote/guild-server targets configured, `workspace` may be `peerId/workspaceId`: the session is created on that remote DSH node, '
      + 'appears in its sidebar, and reports back over an event link. That node starts the session at its own default '
      + 'permission and decides whether to accept the quest; `permission` is only a statement of what the work needs. '
      + 'The requirement is delivered verbatim; if the delegation needs a particular reporting discipline, write it in `quest`. '
      + 'Load the `guild-workflow` skill for the publish → report → collect → append cycle, and `guild-remote` before the first '
      + 'remote quest.',
    parameters: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Target workspace: id, title, absolute path, or directory basename. The current workspace is allowed and opens a sub-session inside it. Use guild_list_workspaces to discover.',
        },
        quest: {
          type: 'string',
          description: 'The quest: goal and acceptance criteria, self-contained. The contractor session does not see this conversation. Do not include your execution plan or approach; the contractor decides how to do the work. Include any reporting discipline (for example whether to confirm with the user before reporting) in this text; the plugin does not add one.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Absolute paths of files to deliver with the quest, normally the saved paths from the file handle text. '
            + 'Omit to forward the files attached to the newest user message automatically; pass [] to forward none. '
            + 'Files are attached read-only to the contractor session and never enter the model context.',
        },
        title: {
          type: 'string',
          description:
            'Title of the contractor session: a short name for this quest, shown in that session\'s sidebar entry and in the quest list. '
            + 'Write a title that names the deliverable or the outcome — a few words, at most about 12 Chinese characters — '
            + 'not a sentence, not a restatement of the quest, and no trailing punctuation.',
        },
        permission: permissionField,
        provider: {
          type: 'string',
          description:
            'Optional model provider route for the contractor session (for example "opencode-go"). '
            + 'Give it together with model, or omit both to keep the deployment default model. '
            + 'The selection applies to this one session only; the deployment default model is not changed. '
            + 'Only local quests support it: a remote target always uses its own deployment default model.',
        },
        model: {
          type: 'string',
          description:
            'Optional model id under provider. Must be available in the host model catalog; an unavailable route '
            + 'fails the publish before the requirement is delivered.',
        },
        reasoning_effort: {
          type: 'string',
          description:
            'Optional reasoning effort for the explicit provider/model. Requires provider and model, and must be '
            + 'one this model advertises.',
        },
        group: {
          type: 'string',
          description:
            'Optional receiving ACL group id. Omitted on a guild-server target: the server resolves the owner\'s primary group '
            + 'and returns the effective group; pass it explicitly when the owner has no primary group or it is ambiguous. '
            + 'On a direct peer there is no group, so the group bits are empty. '
            + 'The group only selects the ACL audience; `workspace` still names the execution target.',
        },
        access: {
          type: 'object',
          description:
            'Quest ACL bits, independent of the sandbox `permission`: owner/group/other x read/write/complete. '
            + 'Defaults to 750 (owner rwx, effective group r-x, other ---).',
          properties: {
            owner: { type: 'string', pattern: '^[r-][w-][x-]$' },
            group: { type: 'string', pattern: '^[r-][w-][x-]$' },
            other: { type: 'string', pattern: '^[r-][w-][x-]$' },
          },
          additionalProperties: false,
        },
      },
      required: ['workspace', 'quest', 'title'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          questId: { type: 'string' },
          sessionId: { type: 'string' },
          clientSessionId: { type: 'string' },
          workspace: { type: 'string' },
          path: { type: 'string' },
          permission: { type: 'string' },
          permissionKnown: { type: 'boolean' },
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
          status: { type: 'string' },
          round: { type: 'integer' },
          selection: {
            type: 'object',
            properties: {
              provider: { type: 'string' },
              model: { type: 'string' },
              reasoningEffort: { type: 'string' },
            },
            required: ['provider', 'model'],
            additionalProperties: false,
          },
          notes: { type: 'array', items: { type: 'string' } },
          jobId: { type: 'string' },
          peer: { type: 'string' },
          peerName: { type: 'string' },
          files: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                bytes: { type: 'integer' },
                digest: { type: 'string' },
                sha256: { type: 'string' },
              },
              required: ['name', 'bytes'],
              additionalProperties: false,
            },
          },
        },
        required: ['questId', 'clientSessionId', 'workspace', 'path', 'permission', 'status', 'round', 'notes'],
        additionalProperties: false,
      },
      /**
       * The second block is a machine-readable record. It is durable, replayable,
       * and visible through `Session.deriveMessages()`, which is where the
       * in-memory cache rebuilds from after a restart.
       */
      render: (_args, value) => value.peer === undefined
        ? [
            {
              type: 'text',
              text: [
                `已把委托交给工作区「${value.workspace}」的新会话（${value.sessionId}），初始权限：${value.permission}。`,
                value.selection === undefined
                  ? '模型：部署默认模型（未指定）。'
                  : `模型：${selectionLabel(value.selection)}（只作用于该会话，部署默认模型不变）。`,
                ...(value.group === undefined ? [] : [`ACL：group ${value.group}，access ${value.access.owner}${value.access.group}${value.access.other}（与 sandbox 权限是两套概念）。`]),
                ...(value.files === undefined
                  ? []
                  : [`随委托投递：${filesSummary(value.files)}（只读副本，需要修改时先复制）。`]),
                '该会话已在受托工作区侧栏中；委托状态为 in_progress，受托会话调用 guild_report 回报后自动置为 completed。',
                value.jobId === undefined
                  ? '本次回报通过会话消息投递（该宿主没有后台任务服务）。'
                  : `回报由后台任务 ${value.jobId} 承载：结果就绪时会以通知唤醒本会话，用 job_output 读取；不要等待或轮询。`,
                ...value.notes.map(note => `注意：${note}`),
              ].join('\n'),
            },
            recordBlock(questRecord({
              questId: value.questId,
              clientSessionId: value.clientSessionId,
              ...(value.sessionId === undefined ? {} : { contractorSessionId: value.sessionId }),
              workspace: value.workspace,
              workspacePath: value.path,
              permission: value.permission,
              delivery: value.jobId === undefined ? 'prompt' : 'job',
              round: value.round,
              ...(value.selection === undefined ? {} : { selection: value.selection }),
              ...(value.jobId === undefined ? {} : { jobId: value.jobId }),
              ...(value.files === undefined ? {} : { files: value.files }),
              ...(value.group === undefined ? {} : { group: value.group }),
              ...(value.access === undefined ? {} : { access: value.access }),
            })),
          ]
        : [
            { type: 'text', text: remotePublishText(value) },
            remoteQuestBlock(value),
          ],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('guild_publish_quest requires an Agent-backed session')
      const quest = String(args?.quest ?? '').trim()
      if (quest.length === 0) throw new Error('quest must not be empty')

      const target = await peers.resolveTarget(args?.workspace)
      if (target.kind === 'local') {
        return await publishLocalQuest({ runtime, args, exec, workspace: target.workspace })
      }
      if (target.kind === 'server') {
        return await publishServerQuest({ runtime, args, exec, target })
      }
      return await publishRemoteQuest({ runtime, args, exec, target })
    },
  }
}
