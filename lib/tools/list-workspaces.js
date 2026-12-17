/**
 * `guild_list_workspaces`: discovery. This is the only Guild tool registered
 * before the Session services are mounted, and the only one that stays
 * registered when a profile composes no `sessionController`.
 *
 * Discovery is delegated to every implementation that provides
 * `listWorkspaces`. A workspace row references its implementation and,
 * optionally, a node; it never repeats their descriptive fields. An unavailable
 * implementation or node is omitted from the result and never hides another
 * implementation's rows.
 * @module dsh-session-guild/lib/tools/list-workspaces
 */


/**
 * Model-facing copy. Static text lives here so the schema below stays
 * structural; runtime-dependent text stays a computed field.
 */
const PARAMETER_DESCRIPTION = {
  tool: '列出本 Harness 中已注册的工作区，以及已安装 implementation 所提供的工作区（例如远端 DSH 节点和 guild-server 节点）。'
    + '每一行都用 `implementation` 引用 implementations 中的条目，远端行还用 `node` 引用 nodes 中的条目，不重复这些条目的字段。'
    + '将对应行的 implementation 作为 guild_publish_commission 的 `implementation` 传入；远端 workspace 的 `workspace` 写成 `<node>/<id>`（形如 "winbox/w-video"）。'
    + '不可用的 implementation 或节点会被省略，而不会导致整个列表失败。'
    + '只要委托可能属于当前工作区之外的工作区，就先调用它。'
    + '`group` 按组成员关系筛选 guild-server 节点；直连节点没有组，始终会列出。',
  group: '可选的 guild-server 节点组 id。只返回属于该组的节点；直连的插件节点不受筛选。',
}

/**
 * @param {{ implementations: object, workspaces: ReturnType<import('../runtime/workspaces.js').createWorkspaces> }} runtime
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
                node: { type: 'string' },
              },
              required: ['id', 'title', 'current'],
              additionalProperties: false,
            },
          },
          nodes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                url: { type: 'string' },
                groups: { type: 'array', items: { type: 'string' } },
                implementation: { type: 'string' },
              },
              required: ['id', 'name', 'url'],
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
              },
              required: ['implementation', 'kind'],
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
        text: (() => {
          const nodes = new Map((Array.isArray(value.nodes) ? value.nodes : []).map(node => [node.id, node]))
          return (value.localError === undefined ? '' : `本机工作区不可用：${value.localError}\n\n`)
          + (value.workspaces.length === 0
            ? '没有已注册的工作区。'
            : value.workspaces.map(item => {
              const locator = item.node !== undefined
                ? `[${nodes.get(item.node)?.name ?? item.node}]`
                : item.implementation === undefined || item.implementation === 'local'
                  ? '[本机]'
                  : `[${item.implementation}]`
              const location = item.path === undefined ? '' : ` → ${item.path}`
              const ref = item.node === undefined ? '' : ` (${item.node}/${item.id})`
              return `${item.current ? '* ' : '- '}${locator} ${item.title}${location}${ref}`
            }).join('\n'))
          + (Array.isArray(value.nodes) && value.nodes.length > 0
            ? `\n\n远端节点：\n${value.nodes.map(node => {
              const label = `${node.name} (${node.id}) ${node.url}`
                + `${node.implementation === undefined ? '' : ` [${node.implementation}]`}`
              return `- ${label}${Array.isArray(node.groups) && node.groups.length > 0 ? `，组：${node.groups.join('、')}` : ''}`
            }).join('\n')}`
            : '')
        })(),
      }],
    },
    async execute(args, exec) {
      const entries = implementations.entriesFor('listWorkspaces')
      const results = await Promise.all(entries.map(async entry => {
        try {
          return { entry, result: await entry.listWorkspaces({ args, exec }) }
        } catch {
          return { entry, unavailable: true }
        }
      }))

      const workspaces = []
      const nodes = []
      const implementationRows = []
      let localError
      for (const { entry, result, unavailable } of results) {
        if (unavailable === true) continue
        const body = result !== null && typeof result === 'object' ? result : {}
        if (typeof body.error === 'string' && body.error !== '') continue
        const rows = Array.isArray(body.workspaces)
          ? body.workspaces.map(row => ({
              id: String(row.id),
              title: String(row.title ?? ''),
              ...(typeof row.path === 'string' ? { path: row.path } : {}),
              current: row.current === true,
              implementation: entry.label,
              ...(typeof row.node === 'string' && row.node !== '' ? { node: row.node } : {}),
            }))
          : []
        workspaces.push(...rows)
        if (Array.isArray(body.nodes)) {
          nodes.push(...body.nodes.map(row => {
            const groups = Array.isArray(row.groups)
              ? row.groups.filter(group => typeof group === 'string' && group !== '')
              : []
            return {
              id: String(row.id),
              name: String(row.name ?? ''),
              url: String(row.url ?? ''),
              ...(groups.length === 0 ? {} : { groups }),
              implementation: entry.label,
            }
          }))
        }
        if (typeof body.localError === 'string' && localError === undefined) {
          localError = body.localError
        }
        implementationRows.push({
          implementation: entry.label,
          kind: entry.kind,
        })
      }

      if (workspaces.length === 0 && nodes.length === 0 && localError !== undefined) {
        throw new Error(localError)
      }
      return {
        workspaces,
        ...(nodes.length === 0 ? {} : { nodes }),
        implementations: implementationRows,
        ...(localError === undefined ? {} : { localError }),
      }
    },
  }
}
