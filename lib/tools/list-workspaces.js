/**
 * `guild_list_workspaces`: discovery. This is the only Guild tool registered
 * before the Session services are mounted, and the only one that stays
 * registered when a profile composes no `sessionController`.
 *
 * Discovery is delegated to every implementation that provides
 * `listWorkspaces`. Each row carries the label of the implementation that
 * produced it, so the model can pass that label to
 * `guild_publish_commission`; an implementation that throws is reported in
 * `implementations` with `ok: false` and never hides another implementation's
 * rows.
 * @module dsh-session-guild/lib/tools/list-workspaces
 */


/**
 * Model-facing copy. Static text lives here so the schema below stays
 * structural; runtime-dependent text stays a computed field.
 */
const PARAMETER_DESCRIPTION = {
  tool: '列出本 Harness 中已注册的工作区，以及已安装 implementation 所提供的工作区（例如远端 DSH 节点和 guild-server 节点）。'
    + '每一行都带有 `implementation`，远端行还带有 `peer`、`peerName` 和形如 "winbox/w-video" 的 `ref`；'
    + '将对应行的 implementation 以及 workspace/ref 分别作为 guild_publish_commission 的 `implementation` 和 `workspace` 传入。'
    + '离线或出错的 implementation 或节点会在结果中报告其错误，而不会导致整个列表失败。'
    + '只要委托可能属于当前工作区之外的工作区，就先调用它。'
    + '`group` 按组成员关系筛选 guild-server 节点；直连节点没有组，始终会列出。',
  group: '可选的 guild-server 节点组 id。只返回属于该组的节点；直连的插件节点不受筛选。',
}

/**
 * @param {{ implementations: object, workspaces: ReturnType<import('../shared/workspaces.js').createWorkspaces> }} runtime
 */
export function createListWorkspacesTool(runtime) {
  const { implementations } = runtime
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
                implementation: { type: 'string' },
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
                implementation: { type: 'string' },
                error: { type: 'string' },
              },
              required: ['id', 'name', 'url', 'ok', 'workspaceCount'],
              additionalProperties: false,
            },
          },
          implementations: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                implementation: { type: 'string' },
                kind: { type: 'string' },
                ok: { type: 'boolean' },
                workspaceCount: { type: 'integer' },
                error: { type: 'string' },
              },
              required: ['implementation', 'kind', 'ok', 'workspaceCount'],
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
                : item.implementation === undefined || item.implementation === 'local'
                  ? '[本机]'
                  : `[${item.implementation}]`
              const location = item.path === undefined ? '' : ` → ${item.path}`
              return `${item.current ? '* ' : '- '}${locator} ${item.title}${location}${item.ref === undefined ? '' : ` (ref: ${item.ref})`}`
            }).join('\n'))
          + (value.peers === undefined
            ? ''
            : `\n\n远端节点：\n${value.peers.map(peer => `${peer.ok ? '✔' : '✕'} ${peer.name} (${peer.id}) ${peer.url}`
              + `${peer.ok ? `，${peer.workspaceCount} 个工作区` : `：${peer.error ?? '不可用'}`}`
              + `${Array.isArray(peer.groups) && peer.groups.length > 0 ? `，组：${peer.groups.join('、')}` : ''}`).join('\n')}`)
          + (Array.isArray(value.implementations) && value.implementations.some(implementation => implementation.ok === false)
            ? `\n\n实现错误：\n${value.implementations.filter(implementation => implementation.ok === false)
              .map(implementation => `✕ ${implementation.implementation} (${implementation.kind})：${implementation.error ?? '不可用'}`).join('\n')}`
            : ''),
      }],
    },
    async execute(args, exec) {
      const entries = implementations.entriesFor('listWorkspaces')
      const results = await Promise.all(entries.map(async entry => {
        try {
          return { entry, result: await entry.listWorkspaces({ args, exec }) }
        } catch (error) {
          return { entry, error: error instanceof Error ? error.message : String(error) }
        }
      }))

      const workspaces = []
      const peers = []
      const implementationRows = []
      let localError
      for (const { entry, result, error } of results) {
        const body = result !== null && typeof result === 'object' ? result : {}
        const failure = error ?? (typeof body.error === 'string' && body.error !== '' ? body.error : undefined)
        const rows = Array.isArray(body.workspaces)
          ? body.workspaces.map(row => ({ ...row, implementation: entry.label }))
          : []
        workspaces.push(...rows)
        if (Array.isArray(body.peers)) {
          peers.push(...body.peers.map(row => ({ ...row, implementation: entry.label })))
        }
        if (failure === undefined && typeof body.localError === 'string' && localError === undefined) {
          localError = body.localError
        }
        implementationRows.push({
          implementation: entry.label,
          kind: entry.kind,
          ok: failure === undefined,
          workspaceCount: rows.length,
          ...(failure === undefined ? {} : { error: failure }),
        })
      }

      if (workspaces.length === 0 && peers.length === 0 && localError !== undefined
        && implementationRows.every(row => row.ok)) {
        throw new Error(localError)
      }
      return {
        workspaces,
        ...(peers.length === 0 ? {} : { peers }),
        implementations: implementationRows,
        ...(localError === undefined ? {} : { localError }),
      }
    },
  }
}
