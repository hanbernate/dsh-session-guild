/**
 * `guild_publish_commission`: create a fresh ordinary Session in another
 * workspace, seed its permission, cache the commission, and deliver its requirement.
 * @module dsh-session-guild/lib/tools/publish-commission
 */

import { publishCommissionBlock } from '../shared/publish-render.js'
import { publishImplementationField } from '../contracts/registry.js'

/**
 * Model-facing copy. Static text lives here so the schema below stays
 * structural; runtime-dependent text stays a computed field.
 */
const PARAMETER_DESCRIPTION = {
  tool: 'Publish a commission: start a fresh ordinary commissionSession owned by the target workspace (visible in that workspace\'s sidebar), '
    + 'set its initial permission, and deliver the requirement as its first user message. '
    + 'Terms: the publishing session is the questClient (client); the agent handling the commission is the questAgent '
    + '(agent), and it works inside the commissionSession. '
    + 'Unlike a subagent, the commission session gets only the goal and acceptance criteria and works out the design '
    + 'itself; the person there can do the work, direct it, or collaborate, and can escalate its permission while it '
    + 'runs. Use it when the work belongs to a '
    + 'DIFFERENT workspace than the current one (do not reach into that workspace with shell, read, edit, or write tools), '
    + 'when the user asks for a sub-session (子会话) they can see and talk to, or when this session is already long and the '
    + 'work should continue elsewhere. Keep a standard subagent for focused, self-contained pieces that need neither '
    + 'supervision nor a sidebar session. '
    + '`files` carries attachment bytes as read-only attachments, never as model context; a remote implementation receives them '
    + 'over the peer transfer route, subject to both nodes\' file limits. '
    + 'Commissions are independent — one in another workspace shares no files or state with this one — so keep several in flight '
    + 'and collect their reports later; a same-workspace sub-session shares this checkout, so do not publish one that edits '
    + 'files you are editing. '
    + 'With additional implementations installed (for example remote/guild-server), `workspace` may be an implementation-specific ref such as '
    + '`peerId/workspaceId`: the session is created on that implementation, appears in its sidebar, and reports back over that '
    + 'implementation\'s link. The selected implementation starts the session at its own default permission and decides whether to accept the '
    + 'commission; `sandboxPermission` is only a statement of what the work needs. The request must name `implementation` for any '
    + 'installed implementation other than `local`, because `implementation` defaults to `local`. '
    + 'The requirement is delivered verbatim; if the delegation needs a particular reporting discipline, write it in `commission`. '
    + 'Load the `guild-workflow` skill for the publish → report → collect → append cycle, and `guild-remote` before the first '
    + 'remote commission. '
    + 'The tool result is compact structured JSON describing the published commission; report the outcome to the user yourself '
    + 'in the user\'s language instead of pasting that JSON.',
  workspace: 'Target workspace: id, title, absolute path, or directory basename. The current workspace is allowed and opens a sub-session inside it. Use guild_list_workspaces to discover.',
  commission: 'The commission: goal and acceptance criteria, self-contained. The commission session does not see this conversation. Do not include your execution plan or approach; the agent decides how to do the work. Include any reporting discipline (for example whether to confirm with the user before reporting) in this text; the plugin does not add one.',
  files: 'Absolute paths of files to deliver with the commission, normally the saved paths from the file handle text. '
    + 'Omit to forward the files attached to the newest user message automatically; pass [] to forward none. '
    + 'Files are attached read-only to the commission session and never enter the model context.',
  title: 'Title of the commission session: a short name for this commission, shown in that session\'s sidebar entry and in the commission list. '
    + 'Write a title that names the deliverable or the outcome — a few words, at most about 12 Chinese characters — '
    + 'not a sentence, not a restatement of the commission, and no trailing punctuation.',
  provider: 'Optional model provider route for the commission session (for example "opencode-go"). '
    + 'Give it together with model, or omit both to keep the deployment default model. '
    + 'The selection applies to this one session only; the deployment default model is not changed. '
    + 'Only local commissions support it: a remote implementation always uses its own deployment default model.',
  model: 'Optional model id under provider. Must be available in the host model catalog; an unavailable route '
    + 'fails the publish before the requirement is delivered.',
  reasoningEffort: 'Optional reasoning effort for the explicit provider/model. Requires provider and model, and must be '
    + 'one this model advertises.',
  group: 'Optional receiving ACL group id. Omitted on the guild-server implementation: the server resolves the owner\'s primary group '
    + 'and returns the effective group; pass it explicitly when the owner has no primary group or it is ambiguous. '
    + 'On a direct peer there is no group, so the group bits are empty. '
    + 'The group only selects the ACL audience; `workspace` still names the execution target.',
  access: 'Commission ACL bits, independent of `sandboxPermission`: owner/group/other x read/write/complete. '
    + 'Defaults to 750 (owner rwx, effective group r-x, other ---).',
}

/**
 * @param {object} runtime
 */
export function createPublishCommissionTool(runtime) {
  const { permissions, implementations } = runtime
  const catalog = permissions.presetCatalog()
  const names = catalog.map(preset => preset.value)
  // The permission module owns the default; this file only embeds its wording.
  const defaultText = permissions.defaultPermissionText()
  const sandboxPermissionField = {
    type: 'string',
    description:
      `Initial sandbox permission preset of the new session. Pick the value that matches what the user asked for. `
      + `When omitted, the agent starts with ${defaultText}; pass a higher preset only when the commission needs write access. `
      + `On a remote peer this is a requirement, not a grant: that session starts at the peer's default and its user escalates. `
      + `available: ${names.length > 0 ? names.join(', ') : '(no permission catalog)'}`,
    ...(names.length > 0 ? { enum: names } : {}),
  }

  /**
   * Internal publish results waiting for their durable `guild.commission` block.
   * `projectContent` runs immediately after the value is validated and the
   * summary is rendered, then removes the entry.
   * @type {Map<string, object>}
   */
  const pendingRecords = new Map()

  return {
    name: 'guild_publish_commission',
    description: PARAMETER_DESCRIPTION.tool,
    parameters: {
      type: 'object',
      properties: {
        implementation: publishImplementationField(implementations),
        workspace: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.workspace,
        },
        commission: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.commission,
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: PARAMETER_DESCRIPTION.files,
        },
        title: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.title,
        },
        sandboxPermission: sandboxPermissionField,
        provider: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.provider,
        },
        model: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.model,
        },
        reasoningEffort: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.reasoningEffort,
        },
        group: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.group,
        },
        access: {
          type: 'object',
          description: PARAMETER_DESCRIPTION.access,
          properties: {
            owner: { type: 'string', pattern: '^[r-][w-][x-]$' },
            group: { type: 'string', pattern: '^[r-][w-][x-]$' },
            other: { type: 'string', pattern: '^[r-][w-][x-]$' },
          },
          additionalProperties: false,
        },
      },
      required: ['workspace', 'commission', 'title'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          commissionId: { type: 'string' },
          commissionSessionId: { type: 'string' },
          workspace: { type: 'string' },
          extra: {
            type: 'object',
            properties: {
              sandboxPermission: { type: 'string' },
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
            },
            additionalProperties: false,
          },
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
          jobId: { type: 'string' },
          notes: { type: 'array', items: { type: 'string' } },
        },
        required: ['commissionId', 'workspace', 'notes'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    projectContent(_exec, result) {
      if (result.isError) return undefined
      const commissionId = result.value?.commissionId
      if (typeof commissionId !== 'string') return undefined
      const pendingRecord = pendingRecords.get(commissionId)
      if (pendingRecord === undefined) return undefined
      pendingRecords.delete(commissionId)
      return [...result.content, publishCommissionBlock(pendingRecord)]
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('guild_publish_commission requires an Agent-backed session')
      const commission = String(args?.commission ?? '').trim()
      if (commission.length === 0) throw new Error('commission must not be empty')

      const label = args?.implementation === undefined ? 'local' : String(args.implementation)
      const entry = implementations.byLabel(label)
      if (entry === undefined) {
        const available = implementations.entriesFor('publish').map(item => item.label)
        throw new Error(`unknown implementation "${label}"; use one of: ${available.join(', ') || '(none)'}`)
      }
      if (typeof entry.publish !== 'function') {
        throw new Error(`implementation "${label}" does not support publish`)
      }
      const value = await entry.publish({ args, exec })
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`implementation "${label}" publish returned no result object`)
      }
      const pendingRecord = value.pendingRecord
      const result = value.result
      if (pendingRecord === null || typeof pendingRecord !== 'object' || Array.isArray(pendingRecord)) {
        throw new Error(`implementation "${label}" publish returned no pendingRecord object`)
      }
      if (result === null || typeof result !== 'object' || Array.isArray(result)) {
        throw new Error(`implementation "${label}" publish returned no client result object`)
      }
      if (typeof pendingRecord.commissionId !== 'string' || pendingRecord.commissionId === '') {
        throw new Error(`implementation "${label}" publish returned no pendingRecord commissionId`)
      }
      if (typeof result.commissionId !== 'string' || result.commissionId === '') {
        throw new Error(`implementation "${label}" publish returned no commissionId`)
      }
      if (result.commissionId !== pendingRecord.commissionId) {
        throw new Error(`implementation "${label}" publish returned a client result for a different commissionId`)
      }
      pendingRecords.set(result.commissionId, pendingRecord)
      return result
    },
  }
}
