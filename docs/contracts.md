# 契约与实现

`guild_publish_commission` 的 `implementation`、后续工具的实现分派，都由一个进程内的实现注册表决定。`local`、`p2p`、`server` 是插件自带的三个实现，但它们与第三方实现走同一套注册、校验和调用路径；工具入口不再直接 import 某个实现。

本页面向想增加新实现的插件作者，以及维护实现分派的开发者。

## 注册方式

插件通过 Cordis 服务 `sessionGuild` 注册实现：

```js
// 第三方插件
export const name = 'acme-guild-implementation'
export const inject = ['sessionGuild']

export function apply(ctx) {
  ctx.effect(() => ctx.sessionGuild.registerImplementation({
    kind: 'acme',
    label: 'acme',
    description: 'Acme 构建集群',
    listWorkspaces,
    publish,
    observe,
    refresh,
    append,
    resume,
    report,
  }))
}
```

服务形态：

```js
ctx.sessionGuild = {
  apiVersion: 1,
  registerImplementation(descriptor), // 返回 disposer
  listImplementations(),              // [{ kind, label, description, capabilities }]
  registerFileProtocol(descriptor),   // 返回 disposer
  listFileProtocols(),                // [{ protocol, label, description, scope, capabilities }]
}
```

- 注册表属于单个 `session-guild` 插件实例；服务卸载时注册全部失效。第三方插件应在 `apply()` 中通过 `ctx.effect()` 持有返回的 disposer，不要保存服务对象，也不要使用全局注册表。
- `kind` 是稳定标识，会写进委托记录（`implementation`），也会随 Session 日志持久化；发布后不要改名。`label` 是模型在 `implementation` 参数里使用的值，可变但必须全局唯一。
- 内置保留 `local`、`p2p`、`server` 三个 kind，以及 `local`、`p2p`、`guild-server` 三个 label。第三方不能占用它们，也不能覆盖内置实现。
- 同一时间不允许两个实现使用相同的 kind 或 label；先撤销旧注册再注册新值。
- 至少提供一个下面的操作。`guild_publish_commission` 的 `implementation` 枚举只列出实现了 `publish` 的实现；`guild_list_workspaces` 只查询实现了 `listWorkspaces` 的实现。

`registerFileProtocol` / `listFileProtocols` 注册和查看文件位置协议，见下文“文件协议”。

## 操作契约

每个操作接收 `(request, { createContext })`。工具入口只传 `request`，不构造执行上下文；实现
需要插件提供的共享能力时，调用 `createContext()` 取得执行上下文（见下文），不需要时不调用。
缺少某项操作时，对应工具会给出“该实现不支持此操作”的错误，不会静默改走其他实现。

| 操作 | `request` | 对应工具步骤 |
|---|---|---|
| `listWorkspaces` | `{ args, exec }` | `guild_list_workspaces` 中该实现的发现 |
| `publish` | `{ args, exec }` | `guild_publish_commission` |
| `observe` | `{ record, exec }` | `guild_list_commissions` 的实时观测 |
| `refresh` | `{ record, exec }` | `guild_collect` 的状态补读 |
| `append` | `{ record, args, exec }` | `guild_append` |
| `resume` | `{ record, exec }` | `guild_resume` |
| `report` | `{ record, args, exec }` | agent 端的 `guild_report`；只有本节点会接收该实现的委托时才需要 |

`publish` 返回 `{ pendingBlock, result }`：

- `pendingBlock` 是各实现用 `lib/shared/publish-render.js` 的 `publishRender.publishCommissionBlock()` 生成的持久化
  `guild.commission` 内容块，至少包含 `commissionId`、`workspace`、`clientSessionId`、
  `workspacePath`、`sandboxPermission`、`delivery`、`round` 与 `implementation`，并可携带
  `commissionSessionId`、`files`、`jobId` 与 `extra` 等字段。实现自己的数据统一放在 `extra`
  （例如内置远端实现的 `remote` / `group` / `access`，local 的 `selection`），不写入公共字段。
  `implementation` 由实现自己从 `runtime.implementation` 或执行上下文 `context.kind` 写入；
  工具只把该块附加在结果 JSON 之后，不解析或重写它。
- `result` 是各实现已经用 `lib/shared/commission-view.js` 的 `commissionView.commissionView()` 投影好的结果：
  `{ commission }`。`commission` 是公开 `Commission` 快照；实现特有的 `extra` 由实现自行定义、存储和消费，
  工具与输出 schema 不校验其内部结构。core 检查 `result.commission.commissionId` 后直接返回该结果，
  不再替实现做字段投影。

`publish` 的远端实现需要 `routingReason` / `routingSource`（`routingSource` 默认 `model_inferred`，枚举
`user_selected | model_inferred`，没有 `rule`），路由信息由工具传入并保存在记录的 `extra.routing`（`{ reason, source }`）。

`append` 同样返回 `{ pendingBlock, result }`：用于构造 `pendingBlock` 的内部记录包含 `delivered`、
`running`、`commissionId`、`round`、`delivery`、`implementation`、`jobId?`、`note?`、`files?` 与
`extra`；`result` 是 `{ commission, delivered }`。实现不要返回自定义的渲染结果，实现特有说明放在结果的
`commission.notes` 或 `commission.extra` 里（内部 `pendingBlock` 可继续用 `note`）。
`commissionSessionId` 是内部句柄，不进入公开结果。

`report` 的返回值是 agent 侧的动作回执（`delivered`、`delivery`、`settled`、`to`、`commissionId`、
`round`、`outcome`，可选 `reportSeq`、`note`、`jobId`、`files`、`artifacts`、`suggestedWorkspace`、
`workspaceDescriptionUpdatedAt`），不是 `Commission` 包装，也不参与 commissionClient 的委托列表投影。
`outcome` 为 `ask | accepted | declined | completed`：`ask` 只设置待回答问题、`accepted` 只把接受状态从
`pending` 改为 `accepted`（每轮最多一次），两者都不结算 job；`declined`/`completed` 是终态，只有
`completed` 支持 `artifacts`/`files`，`declined` 可带 `suggestedWorkspace` 与 `workspaceDescriptionUpdatedAt`。
同一 `(commissionId, round, reportSeq)` 幂等，终态只结算一次。

`listWorkspaces` 返回 `{ workspaces, nodes?, localError?, error? }`；其中 `workspaces` 的每项至少有 `{ id, title, current }`，
可带 `description` 与 `descriptionUpdatedAt`（UTC ISO-8601；远端行透传，本机行在描述提供方提供时透传），`nodes` 只包含可用节点，不携带状态字段。内置 `local` 在没有本机 `workspaceRegistry` 时返回空 `workspaces`，不设置 `localError`。core 会合并成功实现的结果，只输出 `id`/`title`/`description?`/`descriptionUpdatedAt?`/`path?`/`current`/`implementation`/`node?`/`routingId?`，并为每行标上来源实现的 `implementation` 标签；`routingId` 是 guild-server 行的节点限定路由键（例如 `N1/main`），用于在同一 server 的多个内部节点之间消歧。抛错或返回 `error` 的实现不会出现在 `implementations` 中。

## 执行上下文

`context` 是插件提供的受支持 API，不是内部 `runtime`。操作第二参数里的 `createContext`
是注册表为当前实现绑定的工厂：实现调用它才创建上下文，且上下文的 `kind`/`label` 与记录归属
校验固定指向该实现，不能被用来冒充其他实现。测试或不依赖共享能力的实现无需调用它。

| 成员 | 说明 |
|---|---|
| `kind` / `label` | 当前实现的稳定标识与模型标签 |
| `workspaceRegistry` / `sessionController` / `approval` / `workingDirectory` / `jobs` / `attachments` / `fileUploads` / `fs` | `ctx.get(...)` 解析出的具体宿主服务值（未挂载时为 `undefined`） |
| `workspaces` / `sessions` / `permissions` / `models` | 共享的工作区、会话、权限、模型辅助能力 |
| `commissions` | 委托记录操作：`get` / `all` / `byClient` / `byAgent` / `ensureClient` / `ensureAgent` / `add` / `patch` / `replace` |
| `commissionJobs` | 后台回报任务桥 |
| `signals` | `commit`（永不中止）与 `turn`（跟随调用方 turn） |
| `files` | 文件源解析与 staging 辅助：`resolveSources({ attachments, fs, session, files, limits, label? })`、`stageSources({ fileUploads, attachments, fs, sessionId, sources, signal? })`、`fileLimitsOf`、`filesSummary`、`fallbackFileLines({ attachments, sources, reason })`；`exportFile(protocol, source, options?)` 通过注册的文件协议把本地源导出一个文件位置引用。不提供 `openSource`：打开源字节只属于文件协议上下文（见“文件协议”） |
| `records` | 结构化记录构造与读取：`RECORD_KIND`（`guild.commission` / `guild.report`）、`commissionLabel`、`recordOf`（按 `kind` 分派构造，原样保留 `extra`）、`recordBlock`、`machineRecord` |
| `observeCommissionSession` | 本机 commissionSession 的归档/运行观测 |
| `logger` | 插件日志 |

`commissions.add`、`commissions.patch`、`commissions.replace` 会把当前实现的 `kind` 写进记录；实现不能借这些入口修改成其他实现的记录，也不能直接访问内部 cache。`context` 不提供节点配置、私钥或另一个实现的状态；需要鉴权/发现时由实现自己的插件配置和传输层负责。

## 文件协议

文件引用是 `{ name, bytes?, sha256?, location }`，其中**只有一个**位置：
`location: { protocol, extra? }`。没有 `locations` 数组：一个文件的多备份、重试、过期与路由由协议实现
自己处理（可放在 `extra` 或实现内部）。`extra` 是协议实现的私有数据；工具层、文件引用规范化与协议
注册表都不检查、不改写它。

第三方插件通过 `sessionGuild.registerFileProtocol(descriptor)` 注册协议：

```js
ctx.sessionGuild.registerFileProtocol({
  protocol: 'sftp',
  label: 'sftp',
  description: '从 SFTP 节点拉取文件',
  scope: 'remote', // 默认；'local' 只允许同节点上下文读取
  export: async ({ file, source, signal, target }, { createContext }) => {
    const ctx = createContext()
    const bytes = ... // ctx.files.openSource({ attachments: ctx.attachments, fs: ctx.fs, source }) 打开源字节
    return { extra: { host: 'node-a', path: `/export/${file.name}` }, bytes, sha256 }
  },
  pull: async ({ file, location, signal }, { createContext }) => {
    const ctx = createContext()
    // 从 location.extra 取自己的地址、凭据和备份，下载到一个本地临时文件
    return { path: '<本机临时文件绝对路径>' }
  },
})
```

描述符字段：`protocol`（稳定小写 id）、`label`、`description`、`scope`（客户端可设为 `local` 或
`remote`；默认 `remote`）、`export` 和/或 `pull`。内置协议 id
`local`、`receiver-blob`、`peer-blob`、`guild-server` 及其 label 保留，第三方不能覆盖。

- `export` 接收 `{ file, source, signal?, target? }`。返回对象只读取 `extra`、`bytes`、`sha256`：
  `extra` 进入 `location.extra`，其它协议特有返回字段应放进 `extra`，工具不校验。
  文件协议上下文仍可用 `context.files.openSource({ attachments: context.attachments, fs: context.fs, source })` 读取字节。
- `pull` 接收 `{ file, location, signal?, limits?, sameNode?, principalId?, peerId?, commissionId?, namespace? }`。
  返回 `{ source }` 或 `{ path, extra? }`。`path` 必须是接收方本机可读的临时/现有文件；
  临时文件应放在系统临时目录或 `receiver.tempDir` 配置的专用目录，由系统或外部脚本统一清理，
  插件核心不调用清理回调；能直接返回 `source` 流时优先流式 stage。
  `sameNode` 为真时才能使用 `scope: 'local'` 的协议。协议实现自行决定是否校验摘要、使用哪个备份、
  怎样下载或如何配置凭据；`extra` 中的特殊返回只回给调用方，不变成工具字段。
- `createContext()` 只提供受支持的具体宿主服务（`workspaceRegistry`、`sessionController`、`approval`、`workingDirectory`、`jobs`、`attachments`、`fileUploads`、`fs`）与文件辅助能力（`files` 含仅协议上下文提供的 `openSource`、`signals`、`logger` 等），
  不提供其它实现的内部状态、私钥或节点配置。协议实现自己的配置文件、凭据与服务由它自己的插件负责。

内置实现中：`local` 的位置 `extra` 是 `{ path }` 或 `{ attachment }`（仅同节点）；
`receiver-blob`、`peer-blob`、`guild-server` 的 `extra` 都是 `{ digest }`，分别表示字节位于
接收方的委托级 blob 存储（直接发布/追加时由发送方先放入）、发送方节点的委托级 blob 存储、
或 Guild Server 的文件缓存。直连 blob 存储在 `lib/p2p/blobs.js`，只在直连 p2p 入站节点创建，
按 `commissionId` 归属且不设 TTL；Guild Server 的缓存由服务端持有，节点只拉到临时目录再 stage。
接收方都通过注册表按 `protocol` 主动拉取；字节不随工具请求、SSE 或 Session 日志传输。

工具输出 schema 只有结构约束：`location` 要求 `protocol`，`extra` 不声明类型、属性或
`additionalProperties`，因此协议实现可以扩展自己的返回而不会让工具校验失败。

## 记录与生命周期

`guild.commission` 块增加 `implementation`，缓存与 Session 重建都保留该字段。新记录在 client 侧由 core 在分派时写入，在 agent 端由接收实现登记记录时写入。内置 `local`、`p2p`、`server` 的发布、接收和追加路径都会写这个字段。

记录必须带 `implementation`。缺失该字段的记录不参与分派；旧版本节点/记录需要按当前版本重新发布或升级。记录同时可带一个实现自有的 `extra`；cache、`records`、`commissionView` 和工具都不解释其内部结构，工具只通过实现的 `observe` / `refresh` 获取提示。

内置远端实现把供 `job_output` 展示的报告正文放在 `extra.report = { round, result }` 里：直连由委托处理方（接收方 agent）生成并随 status/事件透传，Guild Server 由 server 直接返回；发起方共享的 `applyStatus` 只按 round 取用该文本，再追加本地的附件投递结果。

实现卸载后：

- 已存在的委托仍留在 Session 日志和 cache 中；
- `guild_collect` / `guild_list_commissions` 保留记录，并以 `notes` 说明实现不可用；
- `guild_append` / `guild_resume` / `guild_report` 在产生副作用前失败；
- 重新安装实现后，同一 `kind` 的委托重新可用，不会回退到其他实现。

跨节点委托需要 agent 端也安装同一实现，或由该实现把收到的委托转换成内置实现。否则 agent 端的 `guild_report` 找不到对应的实现。

## 内置实现

| kind | label | 模块 | 能力 |
|---|---|---|---|
| `local` | `local` | `lib/local` | 本机工作区发布与生命周期 |
| `p2p` | `p2p` | `lib/p2p` | 直连插件↔插件节点 |
| `server` | `guild-server` | `lib/guild-server` | Guild Server |

内置实现由 `lib/contracts/builtins.js` 的 `builtins.registerBuiltinImplementations` 注册，通过 `localTool` / `p2pTool` / `guildServerTool` 聚合命名空间调用各实现目录的工具步骤，仍可通过闭包使用插件内部的配置、身份与 receiver 基础设施；注册表只负责工具侧的实现分派，工具入口不再按目录 import 三个实现。p2p 与 guild-server 各自维护自己的节点集（`lib/p2p/peers.js` 读 `remote[]`，`lib/guild-server/nodes.js` 读 `guildServer[]`），p2p 挂在 implementation 的 `peers` 上、guild-server 挂在 `nodes` 上；runtime 不直接持有节点集，链路和文件协议通过 `lib/contracts/nodes.js` 从 implementations 间接取所属实现的那一份，远端状态应用策略同样通过 `nodes.statusPolicyOf(node)` 从所属实现取得（p2p 在 `lib/p2p/status.js`，guild-server 在 `lib/guild-server/status.js`）。`local` 只用本地工作区解析，不感知 p2p/server 节点，也不能发布到它们。第三方实现只能使用上面的 `context`，拿不到这些内部对象。

## 第一阶段不做的

- 不支持实现自定义 `guild_publish_commission` 参数或自定义工具名；实现特有配置放在实现自己的插件 Config 中。
- 不支持实现自定义工具输出 schema 或渲染函数；实现按公共输出形状返回已投影结果，特有说明使用 `commission.notes` 或 `commission.extra`。
- 注册表不管理实现自己的接收路由、SSE 链路或凭据；这些由实现的插件生命周期负责。
