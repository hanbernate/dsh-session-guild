/**
 * `guild_list_workspaces`: discovery. This is the only Guild tool registered
 * before the Session services are mounted, and the only one that survives on
 * hosts older than 0.1.2.
 *
 * With remote/guild-server targets configured it also returns every reachable target's workspaces,
 * marked with `peer`, `peerName`, and a `ref` the model can pass straight to
 * `guild_publish_quest`. Guild-server nodes also expose their `groups` (and a
 * `group` argument filters nodes by membership). A failing target becomes a
 * `peers` row with `ok: false` and an explicit error; it never hides the local
 * list or another peer.
 * @module dsh-session-guild/lib/tools/list-workspaces
 */

import { sameDirectory } from '../paths.js'

/**
 * @param {{ workspaces: ReturnType<import('../workspaces.js').createWorkspaces>, peers?: object }} runtime
 */
export function createListWorkspacesTool({ workspaces, peers }) {
  return {
    name: 'guild_list_workspaces',
    description:
      'List the workspaces registered in this Harness and, when remote or guild-server targets are configured, the workspaces of every remote DSH peer. '
      + 'Each remote row carries `peer`, `peerName`, and a `ref` such as "winbox/w-video"; pass that ref as the `workspace` '
      + 'of guild_publish_quest to create the contractor session on that machine. A peer that is offline is reported in the '
      + '`peers` array with its error instead of failing the whole list. Call it first whenever a quest may belong to a '
      + 'workspace other than the current one. `group` filters guild-server nodes by group membership; direct peers have '
      + 'no groups and are always listed.',
    parameters: {
      type: 'object',
      properties: {
        group: {
          type: 'string',
          description: 'Optional guild-server node group id. Only nodes that belong to this group are returned; direct plugin peers are not filtered.',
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
      const items = []
      let localError
      let directory
      try {
        directory = workspaces.currentDirectory(exec.agent)
        for (const workspace of workspaces.list()) {
          items.push({
            id: String(workspace.id),
            title: String(workspace.title ?? ''),
            path: String(workspace.path ?? ''),
            current: await sameDirectory(workspace.path, directory),
          })
        }
      } catch (error) {
        // A headless/remote-only publisher may compose no local workspace
        // registry. Peer discovery must still work; a local publish will fail
        // later with the registry's own message.
        if (peers === undefined || peers.configured().length === 0) throw error
        localError = String(error?.message ?? error)
      }
      if (peers === undefined || peers.configured().length === 0) {
        return localError === undefined ? { workspaces: items } : { workspaces: items, localError }
      }
      const group = typeof args?.group === 'string' && args.group.trim() !== '' ? args.group.trim() : undefined
      const discovered = await peers.discover({ group })
      return {
        workspaces: [...items, ...discovered.workspaces],
        peers: discovered.peers,
        ...(localError === undefined ? {} : { localError }),
      }
    },
  }
}
