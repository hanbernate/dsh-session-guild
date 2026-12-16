# 契约与实现

`guild_publish_commission` 的 `implementation`、后续工具的实现分派，都由一个进程内的实现注册表决定。`local`、`remote`、`server` 是插件自带的三个实现，但它们与第三方实现走同一套注册、校验和调用路径；工具入口不再直接 import 某个实现。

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
}
```

- 注册表属于单个 `session-guild` 插件实例；服务卸载时注册全部失效。第三方插件应在 `apply()` 中通过 `ctx.effect()` 持有返回的 disposer，不要保存服务对象，也不要使用全局注册表。
- `kind` 是稳定标识，会写进委托记录（`implementation`），也会随 Session 日志持久化；发布后不要改名。`label` 是模型在 `implementation` 参数里使用的值，可变但必须全局唯一。
- 内置保留 `local`、`remote`、`server` 三个 kind，以及 `local`、`remote`、`guild-server` 三个 label。第三方不能占用它们，也不能覆盖内置实现。
- 同一时间不允许两个实现使用相同的 kind 或 label；先撤销旧注册再注册新值。
- 至少提供一个下面的操作。`guild_publish_commission` 的 `implementation` 枚举只列出实现了 `publish` 的实现；`guild_list_workspaces` 只查询实现了 `listWorkspaces` 的实现。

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

- `pendingBlock` 是各实现用 `lib/shared/publish-render.js` 的 `publishCommissionBlock()` 生成的持久化
  `guild.commission` 内容块，至少包含 `commissionId`、`workspace`、`notes`、`implementation`，并可携带
  `sessionId`、`path`、`clientSessionId`、`round`、`peer`/`peerName`、`sandboxPermission`、
  `selection`、`files`、`group`/`access`、`jobId` 等字段。`implementation` 由实现自己从
  `runtime.implementation` 或执行上下文 `context.kind` 写入；工具只把该块附加在结果 JSON 之后，
  不解析或重写它。
- `result` 是各实现已经投影好的 commissionClient 可见结果：`commissionId`、
  `commissionSessionId?`、`workspace`、`extra?`、`files?`、`jobId?`、`notes`。`extra` 的结构由各
  implementation 自行定义和消费，工具与输出 schema 不做强校验（内置实现当前返回 `sandboxPermission?`、
  `group?`/`access?`、`selection?`）。core 检查 `result.commissionId` 后直接把它作为工具输出返回，
  不再替实现做字段投影。

`append` 同样返回 `{ pendingBlock, result }`：用于构造 `pendingBlock` 的内部记录包含 `delivered`、
`running`、`commissionId`、`round`、`delivery`、`implementation`、`jobId?`、`note?`、`files?` 加上述
实现特有字段；`result` 是已经按
`guild_append` 输出形状投影好的结果（`delivered`、`running`、`commissionId`、
`commissionSessionId?`、`workspace`、`round`、`delivery?`、`jobId?`、`note?`、`extra?`、`files?`）。
实现不要返回自定义的渲染结果，实现特有说明放在 `notes`/`note` 里。

`listWorkspaces` 返回 `{ workspaces, nodes?, localError?, error? }`；其中 `workspaces` 的每项至少有 `{ id, title, current }`，`nodes` 只包含可用节点，不携带状态字段。core 会合并成功实现的结果，只输出 `id`/`title`/`path?`/`current`/`implementation`/`node?`，并为每行标上来源实现的 `implementation` 标签；抛错或返回 `error` 的实现不会出现在 `implementations` 中。

## 执行上下文

`context` 是插件提供的受支持 API，不是内部 `runtime`。操作第二参数里的 `createContext`
是注册表为当前实现绑定的工厂：实现调用它才创建上下文，且上下文的 `kind`/`label` 与记录归属
校验固定指向该实现，不能被用来冒充其他实现。测试或不依赖共享能力的实现无需调用它。

| 成员 | 说明 |
|---|---|
| `kind` / `label` | 当前实现的稳定标识与模型标签 |
| `host` | 宿主服务软查询（与内置实现使用同一套宿主契约） |
| `workspaces` / `sessions` / `permissions` / `models` | 共享的工作区、会话、权限、模型辅助能力 |
| `commissions` | 委托记录操作：`get` / `all` / `byClient` / `byCommissionSession` / `ensureClient` / `ensureCommissionSession` / `add` / `patch` / `replace` |
| `commissionJobs` | 后台回报任务桥 |
| `signals` | `commit`（永不中止）与 `turn`（跟随调用方 turn） |
| `files` | 文件源解析与 staging 辅助：`resolveSources`、`stageSources`、`fileLimitsOf`、`filesSummary`、`fallbackFileLines` |
| `records` | 结构化记录构造与读取：`commissionLabel`、`commissionRecord`、`recordBlock`、`reportRecord`、`machineRecord`、`remoteRecord` |
| `observeCommissionSession` | 本机 commissionSession 的归档/运行观测 |
| `logger` | 插件日志 |

`commissions.add`、`commissions.patch`、`commissions.replace` 会把当前实现的 `kind` 写进记录；实现不能借这些入口修改成其他实现的记录，也不能直接访问内部 cache。`context` 不提供 peer 配置、私钥或另一个实现的状态；需要鉴权/发现时由实现自己的插件配置和传输层负责。

## 记录与生命周期

`guild.commission` 块增加 `implementation`，缓存与 Session 重建都保留该字段。新记录在 client 侧由 core 在分派时写入，在 agent 端由接收实现登记记录时写入。内置 `local`、`remote`、`server` 的发布、接收和追加路径都会写这个字段。

记录必须带 `implementation`。缺失该字段的记录不参与分派，也不从 `remote` 等旧字段推断实现；旧版本节点/记录需要按当前版本重新发布或升级。

实现卸载后：

- 已存在的委托仍留在 Session 日志和 cache 中；
- `guild_collect` / `guild_list_commissions` 保留记录，并以 `note` 说明实现不可用；
- `guild_append` / `guild_resume` / `guild_report` 在产生副作用前失败；
- 重新安装实现后，同一 `kind` 的委托重新可用，不会回退到其他实现。

跨节点委托需要 agent 端也安装同一实现，或由该实现把收到的委托转换成内置实现。否则 agent 端的 `guild_report` 找不到对应的实现。

## 内置实现

| kind | label | 模块 | 能力 |
|---|---|---|---|
| `local` | `local` | `lib/local` | 本机工作区发布与生命周期 |
| `remote` | `remote` | `lib/remote` | 直连插件↔插件对端 |
| `server` | `guild-server` | `lib/guild-server` | Guild Server |

内置实现由 `lib/contracts/builtins.js` 注册，仍可通过闭包使用插件内部的 peer 配置、身份与 receiver 基础设施；注册表只负责工具侧的实现分派，工具入口不再按目录 import 三个实现。第三方实现只能使用上面的 `context`，拿不到这些内部对象。

## 第一阶段不做的

- 不支持实现自定义 `guild_publish_commission` 参数或自定义工具名；实现特有配置放在实现自己的插件 Config 中。
- 不支持实现自定义工具输出 schema 或渲染函数；实现按公共输出形状返回已投影结果，特有说明使用 `notes`/`note`。
- 注册表不管理实现自己的接收路由、SSE 链路或凭据；这些由实现的插件生命周期负责。
