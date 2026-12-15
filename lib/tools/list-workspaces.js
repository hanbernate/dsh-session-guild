/**
 * `guild_list_workspaces`: discovery. This is the only Guild tool registered
 * before the Session services are mounted, and the only one that stays
 * registered when a profile composes no `sessionController`.
 *
 * Discovery is delegated to every target extension that implements
 * `listWorkspaces`. Each row carries the label of the target that produced it,
 * so the model can pass that label to `guild_publish_quest`; a target that
 * throws is reported in `targets` with `ok: false` and never hides another
 * target's rows.
 * @module dsh-session-guild/lib/tools/list-workspaces
 */

import { createTargetContext } from '../targets/context.js'

/**
 * Model-facing copy. Static text lives here so the schema below stays
 * structural; runtime-dependent text stays a computed field.
 */
const PARAMETER_DESCRIPTION = {
  tool: 'List the workspaces registered in this Harness and the workspaces exposed by installed target extensions '
    + '(for example remote DSH peers and guild-server nodes). Each row carries `target`, and remote rows carry '
    + '`peer`, `peerName`, and a `ref` such as "winbox/w-video"; pass the row\'s target and workspace/ref as the '
    + '`target` and `workspace` of guild_publish_quest. A target or peer that is offline is reported with its error '
    + 'instead of failing the whole list. Call it first whenever a quest may belong to a workspace other than the '
    + 'current one. `group` filters guild-server nodes by group membership; direct peers have no groups and are always '
    + 'listed.',
  group: 'Optional guild-server node group id. Only nodes that belong to this group are returned; direct plugin peers are not filtered.',
}

/**
 * @param {{ targets: object, workspaces: ReturnType<import('../shared/workspaces.js').createWorkspaces> }} runtime
 */
export function createListWorkspacesTool(runtime) {
  const { targets } = runtime
  return {
    name: 'guild_list_workspaces',
    description: PARAMETER_DESCRIPTION.tool,
    parameters: {
      type: 'object',
      properties: {
        group: {
          type: 'string',
          description: PARAMETER_DESCRIPTION.group,
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          workspaces: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                path: { type: 'string' },
                current: { type: 'boolean' },
                target: { type: 'string' },
                peer: { type: 'string' },
                peerName: { type: 'string' },
                nodeId: { type: 'string' },
                nodeName: { type: 'string' },
                nodeGroups: { type: 'array', items: { type: 'string' } },
                ref: { type: 'string' },
              },
              required: ['id', 'title', 'current'],
              additionalProperties: false,
            },
          },
          peers: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                url: { type: 'string' },
                ok: { type: 'boolean' },
                workspaceCount: { type: 'integer' },
                groups: { type: 'array', items: { type: 'string' } },
                target: { type: 'string' },
                error: { type: 'string' },
              },
              required: ['id', 'name', 'url', 'ok', 'workspaceCount'],
              additionalProperties: false,
            },
          },
          targets: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                target: { type: 'string' },
                kind: { type: 'string' },
                ok: { type: 'boolean' },
                workspaceCount: { type: 'integer' },
                error: { type: 'string' },
              },
              required: ['target', 'kind', 'ok', 'workspaceCount'],
              additionalProperties: false,
            },
          },
          localError: { type: 'string' },
        },
        required: ['workspaces'],
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: (value.localError === undefined ? '' : `本机工作区不可用：${value.localError}\n\n`)
          + (value.workspaces.length === 0
            ? '没有已注册的工作区。'
            : value.workspaces.map(item => {
              const locator = item.peer !== undefined
                ? `[${item.nodeName === undefined ? item.peerName : `${item.peerName} / ${item.nodeName}`}`
                  + `${Array.isArray(item.nodeGroups) && item.nodeGroups.length > 0 ? `（组：${item.nodeGroups.join('、')}）` : ''}]`
                : item.target === undefined || item.target === 'local'
                  ? '[本机]'
                  : `[${item.target}]`
              const location = item.path === undefined ? '' : ` → ${item.path}`
              return `${item.current ? '* ' : '- '}${locator} ${item.title}${location}${item.ref === undefined ? '' : ` (ref: ${item.ref})`}`
            }).join('\n'))
          + (value.peers === undefined
            ? ''
            : `\n\n远端节点：\n${value.peers.map(peer => `${peer.ok ? '✔' : '✕'} ${peer.name} (${peer.id}) ${peer.url}`
              + `${peer.ok ? `，${peer.workspaceCount} 个工作区` : `：${peer.error ?? '不可用'}`}`
              + `${Array.isArray(peer.groups) && peer.groups.length > 0 ? `，组：${peer.groups.join('、')}` : ''}`).join('\n')}`)
          + (Array.isArray(value.targets) && value.targets.some(target => target.ok === false)
            ? `\n\n目标错误：\n${value.targets.filter(target => target.ok === false)
              .map(target => `✕ ${target.target} (${target.kind})：${target.error ?? '不可用'}`).join('\n')}`
            : ''),
      }],
    },
    async execute(args, exec) {
      const entries = targets.entriesFor('listWorkspaces')
      const results = await Promise.all(entries.map(async entry => {
        try {
          return { entry, result: await entry.listWorkspaces({ args, exec }, createTargetContext({ runtime, entry })) }
        } catch (error) {
          return { entry, error: error instanceof Error ? error.message : String(error) }
        }
      }))

      const workspaces = []
      const peers = []
      const targetRows = []
      let localError
      for (const { entry, result, error } of results) {
        const body = result !== null && typeof result === 'object' ? result : {}
        const failure = error ?? (typeof body.error === 'string' && body.error !== '' ? body.error : undefined)
        const rows = Array.isArray(body.workspaces)
          ? body.workspaces.map(row => ({ ...row, target: entry.label }))
          : []
        workspaces.push(...rows)
        if (Array.isArray(body.peers)) {
          peers.push(...body.peers.map(row => ({ ...row, target: entry.label })))
        }
        if (failure === undefined && typeof body.localError === 'string' && localError === undefined) {
          localError = body.localError
        }
        targetRows.push({
          target: entry.label,
          kind: entry.kind,
          ok: failure === undefined,
          workspaceCount: rows.length,
          ...(failure === undefined ? {} : { error: failure }),
        })
      }

      if (workspaces.length === 0 && peers.length === 0 && localError !== undefined
        && targetRows.every(row => row.ok)) {
        throw new Error(localError)
      }
      return {
        workspaces,
        ...(peers.length === 0 ? {} : { peers }),
        targets: targetRows,
        ...(localError === undefined ? {} : { localError }),
      }
    },
  }
}
