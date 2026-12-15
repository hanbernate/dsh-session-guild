/**
 * `guild_list_workspaces`: discovery. This is the only Guild tool registered
 * before the Session services are mounted, and the only one that stays
 * registered when a profile composes no `sessionController`.
 *
 * With remote/guild-server targets configured it also returns every reachable target's workspaces,
 * marked with `peer`, `peerName`, and a `ref` the model can pass straight to
 * `guild_publish_quest`. Guild-server nodes also expose their `groups` (and a
 * `group` argument filters nodes by membership). A failing target becomes a
 * `peers` row with `ok: false` and an explicit error; it never hides the local
 * list or another peer.
 * @module dsh-session-guild/lib/tools/list-workspaces
 */

import { listLocalWorkspaces } from '../local/tools/list-workspaces.js'
import { listRemoteWorkspaces } from '../remote/tools/list-workspaces.js'
import { listServerWorkspaces } from '../guild-server/tools/list-workspaces.js'

/**
 * Model-facing copy. Static text lives here so the schema below stays
 * structural; runtime-dependent text stays a computed field.
 */
const PARAMETER_DESCRIPTION = {
  tool: 'List the workspaces registered in this Harness and, when remote or guild-server targets are configured, the workspaces of every remote DSH peer. '
    + 'Each remote row carries `peer`, `peerName`, and a `ref` such as "winbox/w-video"; pass that ref as the `workspace` '
    + 'of guild_publish_quest to create the contractor session on that machine. A peer that is offline is reported in the '
    + '`peers` array with its error instead of failing the whole list. Call it first whenever a quest may belong to a '
    + 'workspace other than the current one. `group` filters guild-server nodes by group membership; direct peers have '
    + 'no groups and are always listed.',
  group: 'Optional guild-server node group id. Only nodes that belong to this group are returned; direct plugin peers are not filtered.',
}

/**
 * @param {{ workspaces: ReturnType<import('../shared/workspaces.js').createWorkspaces>, peers?: object }} runtime
 */
export function createListWorkspacesTool(runtime) {
  const { peers } = runtime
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
                error: { type: 'string' },
              },
              required: ['id', 'name', 'url', 'ok', 'workspaceCount'],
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
              if (value.peers === undefined) {
                return `${item.current ? '* ' : '- '}${item.title} → ${item.path}`
              }
              const owner = item.peer === undefined
                ? '[本机]'
                : `[${item.nodeName === undefined ? item.peerName : `${item.peerName} / ${item.nodeName}`}`
                  + `${Array.isArray(item.nodeGroups) && item.nodeGroups.length > 0 ? `（组：${item.nodeGroups.join('、')}）` : ''}]`
              const location = item.path === undefined ? '' : ` → ${item.path}`
              return `${item.current ? '* ' : '- '}${owner} ${item.title}${location}${item.ref === undefined ? '' : ` (ref: ${item.ref})`}`
            }).join('\n'))
          + (value.peers === undefined
            ? ''
            : `\n\n远端节点：\n${value.peers.map(peer => `${peer.ok ? '✔' : '✕'} ${peer.name} (${peer.id}) ${peer.url}`
              + `${peer.ok ? `，${peer.workspaceCount} 个工作区` : `：${peer.error ?? '不可用'}`}`
              + `${Array.isArray(peer.groups) && peer.groups.length > 0 ? `，组：${peer.groups.join('、')}` : ''}`).join('\n')}`),
      }],
    },
    async execute(args, exec) {
      const group = typeof args?.group === 'string' && args.group.trim() !== '' ? args.group.trim() : undefined
      let local = { workspaces: [] }
      try {
        local = await listLocalWorkspaces({ runtime, exec })
      } catch (error) {
        local = { workspaces: [], localError: String(error?.message ?? error) }
      }
      if (peers.configured().length === 0) {
        if (local.localError !== undefined) throw new Error(local.localError)
        return { workspaces: local.workspaces }
      }
      const [remote, server] = await Promise.all([
        listRemoteWorkspaces({ runtime }),
        listServerWorkspaces({ runtime, group }),
      ])
      return {
        workspaces: [...local.workspaces, ...remote.workspaces, ...server.workspaces],
        peers: [...remote.peers, ...server.peers],
        ...(local.localError === undefined ? {} : { localError: local.localError }),
      }
    },
  }
}
