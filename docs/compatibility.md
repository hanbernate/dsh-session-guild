# 兼容性

插件支持有可用 `sessionController` 的 DSH rc 线。适配器按**运行时能力探测**
选择，从不读取版本字符串，因此只挂载了部分服务的 profile 也会得到真实降级。

> 本页的 `capabilities` 是 `lib/shared/compat.js` 对本机 DSH 宿主服务的探测结果（例如
> `sessionController`、`permissionPresets`、`tools.when`），**不是远端 wire 字段**。
> 远端协议只带 `description` 字符串，没有 `capabilities` 对象。

## 适配器

| 适配器 | DSH 范围 | 关键能力 | 行为 |
|---|---|---|---|
| `latest` | 0.2.2-rc.1+（rc.5 已复核） | `sessionController.state`、`tools.when`、`workspace/session-archived`、`unarchiveSession` | 完整：按需可见、受托会话运行态、归档恢复、双归档事件级联 |
| `v3` | 0.3.0-rc.1+ | `state`、双归档事件、`unarchiveSession`；**无 `tools.when`**（宿主已删除 `resolve`/`executable`） | 七个 Session 相关工具常驻，其余同 `latest` |
| `v2` | 0.1.7-rc.1 – 0.2.1 | 无 `state`、无 `tools.when`；0.2.1 起有 `workingDirectory.get`；有 `unarchiveSession`；只有 `workspace/session-stop` | 七个 Session 相关工具常驻，`running` 恒为 false，完整生命周期，从 stop 级联 |
| `v1` | 0.1.2-rc.1 – 0.1.5 | 无 `permissionPresets.catalog`、无 `workingDirectory.get`、无 `unarchiveSession`、无归档事件 | 权限目录由 `names`/`optionOf` 合成；cwd 用会话头；继续操作原地唤醒；不级联 |
| `v0` | < 0.1.2 | 没有 `sessionController` | 只注册 `guild_list_workspaces` 并告警；不假装能委托 |

`ADAPTERS` 的顺序是 latest → v3 → v2 → v1 → v0。第一个
`accepts(capabilities)` 返回 true 的适配器生效；只读回退永远匹配。

> **0.3.0-rc.1 起**：Cordis 4.0.0-rc.12 只暴露 `ctx[Context.root]`，读取普通属性 `ctx.root`
> 会抛 `cannot get property "root" without inject`。`lib/shared/quest-jobs.js` 的根解析已改为符号优先 +
> 旧属性回退，因此条目可正常激活（见 [`COMPATIBILITY.md`](../COMPATIBILITY.md#030rc1)）。
> 该版本删除了 `tools.resolve/executable` 与 `{ when }`，`latest` 不再成立，由 `v3` 接管：
> 工具常驻，`state`、归档恢复与双归档事件级联保留。

## 选择与挂载

- `detectCapabilities(ctx)` 探测 `sessionController.create/prompt/state/
  modelCatalog/selectModel`、`permissionPresets.catalog/optionOf`、
  `workingDirectory.get`、`workspaceRegistry.unarchiveSession`，以及
  `tools.resolve/executable`（`ToolRegistrationOptions.when` 的运行时信号）。
  Agent 级的 `agents.get(sessionId).model.select` 按会话单独探测（见
  `lib/shared/models.js`），不进入适配器选择。
- `guild_list_workspaces` 在所有宿主上都于 apply 时注册。
- `permissionPresets` 是插件级 `inject` 的硬依赖；另外六个工具再等待
  `ctx.inject(['sessionController'])` 后注册。`workspaceRegistry` 不再是硬依赖：
  headless/远端发起端可以没有本机 registry，远端发布照常，本机发布会给出明确错误。
  此时才读取能力，避免服务晚挂载时把插件钉死在只读回退上。
- 按需可见是 `tools` 服务自身的能力，所以在 apply 时单独探测，而不是跟
  Session 服务一起延迟。

## 跨机委托

- **接收端**需要 `ctx.webServer`（`@deepseek-ai/dsh-host-webserver`）来注册
  `/guild-remote/v1` receiver 路由，**或**配置 `receiver.listen` 让插件自己开一个 HTTP(S)
  监听器。桌面版宿主有自己的 web server，但它绑在 loopback，必须走 `receiver.listen`；
  headless/纯 `file://` 两者都没有，接收端禁用。
- **发起端**需要 `sessionController` 来挂载六个 Session 工具；没有它时只注册
  `guild_list_workspaces`。shipped `headless` profile 默认不挂载 `sessionController`，
  因此不能作为发起端（本页的 E2E 因此用 web 实例作发起端，并用临时 driver 代替模型）。
- **本机 `workspaceRegistry`** 不是远端发布的硬依赖：`guild_list_workspaces` 会返回
  `localError` 并照常列 peer；`guild_publish_quest` 的 `peer/workspace` 目标不读本机
  registry。本机目标仍需要它。
- **`jobs`** 只是发起端的通知载体：远端发布时缺失会降级为 collect-only，不回滚已经
  被对端接收的委托。
- **鉴权/权限**：控制路由只接受 Ed25519 请求签名（`X-Guild-Node` + `X-Guild-Auth`），
  由 `SignedRequestAuth` 与 `RemoteCatalogPolicy` 处理，与 DSH 浏览器 owner Cookie 无关。
  DSH 0.2.3 的远程鉴权实现接入时新增一个 `AuthProvider` 即可，见
  [docs/remote.md](remote.md)。

## 能力首次出现版本

| 能力 | 首次出现 |
|---|---|
| `dsh.bundle` profile 组合 | 0.0.1-rc.5 |
| `sessionController.create/prompt` | 0.1.2-rc.1 |
| `permissionPresets.catalog()` | 0.1.7-rc.1 |
| `workspaceRegistry.unarchiveSession()` | 0.1.7-rc.1 |
| `workspace/session-stop` | 0.1.7-rc.1 |
| `approval.request(displayReason)` | 0.1.7-rc.2 |
| `workingDirectory.get()` | 0.2.1-rc.1 |
| `sessionController.state()` | 0.2.2-rc.1 |
| `tools.register(definition, { when })` | 0.2.2-rc.1 |
| `workspace/session-archived` | 0.2.2-rc.1 |
| `ctx.attachments.readFileStream()` / `ctx.fileUploads.uploadStream()` | 0.1.5-rc.1 |
| 跨机 blob 路由（本插件） | 0.0.3 |

`SessionCreateRequest.workspaceId` 从 0.1.2-rc.1 起就存在且生效。

## 预期降级

- **0.2.1 及更早：** 没有实时状态，`guild_list_quests` / `guild_append` 里的
  `running` 恒为 `false`。
- **0.2.1 及更早：** 七个 Session 相关工具在每个会话都出现；每个 `execute()` 内的归属检查仍会拒绝误用。
- **0.1.2 – 0.1.5：** 权限目录由 `names` / `optionOf` / `resolve` 合成；
  连 `names` 都没有时，用三个内置 preset 通过 `resolve` 探测。
- **0.1.2 – 0.1.5：** cwd 来自持久的会话头。
- **headless/无 `webServer`：** 只能发现，不能作为接收端；无 `sessionController` 时
  连发现之外的六个工具都不注册。
- **0.1.5：** `guild_resume` 返回 `restored: false`、`delivered: true`，
  唤醒原会话但让它留在归档列表里。`guild_append` 会解释同样的降级，而不是
  承诺能恢复。
- **0.1.2 – 0.1.5：** 没有归档事件，归档委托人会话不会级联。
- **模型选择按能力降级（0.0.2 起）：** 优先 Agent 级
  `agents.get(sessionId).model.select`，只影响该会话；没有它时退回
  `sessionController.selectModel`，该调用会把新模型同时保存为部署默认模型，
  结果 `notes` 里会写明；两者都没有时，带模型的发布在投递前失败，不会静默跑
  默认模型。可用性预检优先用 `sessionController.modelCatalog()`，没有时用
  `llm.resolveCallConfig()`；两者都没有则记 `note` 后继续（无法预检）。
  这些能力是运行时探测的，未纳入下表的版本首次出现统计（实测矩阵基于 0.0.1）。
- **< 0.1.2：** 只注册工作区发现；插件会告警。

## 已知宿主问题

- **0.1.2-rc.1** 在创建会话时挂载 `standard` preset 失败
  （`Cannot read properties of undefined (reading 'parent')`）。插件能加载并
  列出工作区，但委托无法完成。这不是插件 bug。
- **0.0.1-rc.5** 在本机启动即失败
  （`user patch-layer watching requires the Cordis HMR service`），且没有
  `sessionController`；不在支持范围。
- **0.1.0 / 0.1.1** 没有 `sessionController`，只能发现工作区。

因为 0.1.2-rc.1 的问题，`package.json` 的 `engines.dsh` 定为
`>=0.1.5-rc.1`，即第一个能真正完成委托的版本。

完整实测矩阵、证据路径和复现命令见
[COMPATIBILITY.md](../COMPATIBILITY.md)。

用户可见的后果见 [limitations.md](limitations.md)。
