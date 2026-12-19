# 架构

插件要求 DSH 0.3.0-rc.1+，依赖 DSH 的 `permission-presets` 服务；依赖引入遵循与 DSH 官方一致的政策（见下节），代码按职责拆分，每个文件都可以单独 review。本页说明模块划分、
调用关系，以及委托状态放在哪里；各一级目录内部的代码文件清单见对应的模块文档。

## 依赖政策

与 DSH 官方 `AGENTS.md` 的依赖规则一致（Agent Note《Prefer maintained dependencies over hand-rolling》）：
不预设“零依赖”，引入外部依赖是正常的简化，不是政策例外。当维护良好的第三方包，或引擎基线内的 Node 内置能力，
能真正删掉我们自己维护的实现、专属测试与文档时，优先引入。判断标准：

- **净删除**：替换的是真实存在的自有代码、测试与契约面，而不只是把复杂度挪进一层 wrapper。
- **健康度**：活跃维护、广泛使用、传递依赖规模合理；不拿自有代码换一个无人维护的包。
- **边界匹配**：包的语义覆盖我们的实际契约；仍要自己包一层的残留语义，计入成本。

协议语义、鉴权、状态机与错误映射仍由插件自己实现，外部包只接走它真正擅长的解析/传输原语。
当前版本运行时没有 npm 依赖，这是实现现状，不是政策约束；后续替换按同一标准评审。

## 模块总览

| 模块 | 目录 | 职责 | 模块文档 |
|---|---|---|---|
| `shared` | `lib/shared/` | 被多个一级目录共同 import 的跨目录基础能力：宿主契约（只由实现使用）、路径、模型选择辅助、结构化记录块、ACL 与文件引用、信号、commissionClient 传输、结果投影/报告渲染与传输级重试 | [modules/shared.md](modules/shared.md) |
| `runtime` | `lib/runtime/` | 插件实例的运行时组装层：配置、工作区、权限、内存 cache 与后台任务桥、共用 inbox（状态应用/批量对账/transport 注册表）、鉴权实现与权限策略、随包 skill provider；由 `index.js` 组装，传入实现与工具。节点集不在这里，由各自实现维护 | [modules/runtime.md](modules/runtime.md) |
| `contracts` | `lib/contracts/` | 实现注册表与 `sessionGuild` 服务、契约执行上下文、文件协议注册表与四个内置协议、三个内置实现的适配注册；工具入口通过它分派，不直接引用实现 | [contracts.md](contracts.md) |
| `tools` | `lib/tools/` | 7 个工具的入口定义、参数校验与渲染；只有 `guild_publish_commission` 带动态生成的 `implementation`（默认 `local`），其余按记录的 `implementation` 分派；工具集注册/注销与挂载、随包 skill 挂载 | [modules/tools.md](modules/tools.md) |
| `local` | `lib/local/` | 本机工作区委托的工具实现与生命周期（会话归档级联）：创建普通会话、权限/模型、文件、回报任务与归档恢复 | [modules/local.md](modules/local.md) |
| `p2p` | `lib/p2p/` | 直连插件↔插件实现的基础设施与工具实现：receiver 路由、幂等账本、状态轮询、出站传输、自己的节点集与工具实现 | [modules/p2p.md](modules/p2p.md) |
| `guild-server` | `lib/guild-server/` | Guild Server 实现：v1 客户端、出站文件上传、自己的节点集与工具实现；信封与 Guild Server 生成的 `commissionId` 只在这一层 | [modules/guild-server.md](modules/guild-server.md) |

`index.js` 为每个插件实例创建一个 `runtime`。`createRuntime` 用 `ctx.get(...)` 取出所需的宿主服务，
并把具体的服务值（`workspaceRegistry`、`sessionController`、`jobs`、`attachments`、`fileUploads`、`fs` 等）
传给 runtime 组件与工具；各组件不接收 `host` 或 `ctx` 作为创建参数。`runtime` 的组成见
[modules/runtime.md](modules/runtime.md)。旧实现为 HMR 跨实例结算而做的根上下文
（`Symbol.for('cordis.root')`）共享已移除：插件实例之间不共享状态，重载会重建 runtime
与内存态。工具接收 runtime 并调用辅助方法；工具之间不互相 import。每个一级目录的
文件清单、职责与边界见上表的模块文档。除类与 DSH 根入口 `name` / `inject` / `apply`
外，各模块导出与文件同名的命名空间对象，调用方按命名空间成员访问（例如 `keys.signRequest`、
`config.normalizeConfig`、`client.requestJson`）。每个模块只导出自身职责内的能力，不把另一个
模块的导出重新挂到自己的命名空间下；需要共享 helper 时直接 import 其源模块。

## 根入口与仓库资产

| 文件 | 用途 |
|---|---|
| `index.js` | 导出 `name`、`inject`、`apply`。内部定义 `createRuntime`：通过 `ctx.get(...)` 解析宿主服务、组装辅助模块；调用 `runtimeConfig.normalizeConfig`、`skills.mountGuildSkills`，并把全部 7 个 Guild 工具交给 `register.mountCommissionTools` 在 `apply` 中挂载。 |
| `test/*.test.mjs` | 宿主契约、挂载与注册、cache 重建、追加轮次、模型、ACL、文件、鉴权/加密、远端链路、guild-server 文件、后台任务、技能与标题。 |
| `.script/*.mjs` | 开发辅助脚本：端到端假宿主冒烟（`smoke`）、包名/patch/插件名一致性（`name-check`）、工具 token 成本测算（`token-cost`）。 |
| `docs/*.md` | 中文文档：概览、工具、生命周期、架构、兼容性、限制；模块细节在 `docs/modules/`。 |
| `locale/en.json`、`locale/zh.json` | 插件管理器标题、描述、详情页路径。 |
| `cordis.patch.yml` | bundle 插入的插件行（`id: session-guild`）。 |
| `package.json` | 包元数据、`dsh.bundle.patch`、`engines.dsh`、`files`（含 `lib`、`skills`、`docs`、`scripts` 与文档）。 |
| `icon.svg` | 插件图标。 |

## 调用关系

```
apply(ctx, config)
  ├─ runtimeConfig.normalizeConfig
  ├─ createRuntime（index 内部）
  │    ├─ ctx.get(...) 解析宿主服务
  │    ├─ runtimeWorkspaces.createWorkspaces
  │    ├─ runtimeSessions.createSessions
  │    ├─ runtimePermissions.createPermissions
  │    ├─ runtimeModels.createModels
  │    ├─ runtimeCache.createCommissionCache
  │    ├─ p2pBlobs.createBlobStore（仅直连 p2p 入站；无 TTL / 无清理）
  │    ├─ new P2PCommissionLedger / new SignedRequestAuth /
  │    │  runtimePolicy.createPermissionPolicy（receiver 开启时）
  │    ├─ runtimeFileProtocols.createFileProtocolRegistry
  │    ├─ fileBuiltins.registerBuiltinFileProtocols
  │    ├─ runtimeReceiver.createRemoteControl
  │    ├─ runtimeCommissionJobs.createCommissionJobs
  │    ├─ runtimeInbox.createPeerInbox
  │    └─ compat.sessionState（observeCommissionSession）
  ├─ skills.mountGuildSkills（随包 skill 注册到 ctx.skills）
  ├─ registry.createImplementationRegistry（contextFactory: implementationContext.createImplementationContext）
  ├─ builtins.registerBuiltinImplementations（localTool / p2pTool / guildServerTool；p2p 挂 peers、guild-server 挂 nodes）
  ├─ registry.createImplementationService → ctx.provide('sessionGuild', 实现注册服务)
  ├─ register.createRegistration
  ├─ register.mountCommissionTools
  │    ├─ registration.register()（7 个工具，含 guild_list_workspaces）
  │    ├─ on('permission-presets/catalog-changed', 重注册)
  │    ├─ implementations.onChange → 重注册（implementation 枚举随实现变化）
  │    └─ lifecycle.mountLocalLifecycle（local：订阅归档事件 → lifecycle.cascadeArchive）
  ├─ ctx.effect(() => inbox.start(); dispose => inbox.close())
  └─ receiver.enabled 时 runtimeReceiver.mountRemoteControl
```

## 状态模型

插件**不持久化委托状态**；使用 Guild Server 实现时，委托状态由 Guild Server
持久化，插件这一侧仍然不写。委托事实全部来自 Session 派生的模型可见消息，进程内只保留
一个可重建的 cache；磁盘上只有两个受控的本地持久化文件：接收端的幂等账本与直连 p2p 的
委托级 blob 存储（后者内容寻址、按 `commissionId` 归属、无 TTL、无插件清理；不是委托状态，
local 与 Guild Server 不创建）：

| 事实 | 来源 |
|---|---|
| 委托元数据 | client 会话中 `guild_publish_commission` / `guild_append` 结果的第二个文本块（`{"kind":"guild.commission",…}`，publish 的块由 `projectContent` 追加、不在 `output.schema` 中）：commission id、`implementation`、commissionSession、工作区、路径、权限、`round`、`jobId`/`delivery`、`extra`（实现自己的数据：local 的 `selection`，远端实现的 `remote` 拓扑、`group`/`access` 等）；`commission` / `label` 来自同一消息里 assistant 的 tool-call 参数（`label` 取 `title`；缺 `title` 时取 `commission` 首行前 40 字符） |
| 轮次 | `guild.commission` 块的 `round`（publish 为 1，append 重开时递增）；`guild.report` 块带同一 `round`，重建时按消息顺序折叠 |
| 完成 | 进程内 `guild_report` 直接 patch cache；重启后由 commissionSession 工具结果里的 `guild.report` 块（含 `summary`）重建，或由冷读历史页恢复。`prompt` 投递的旧委托仍以 client 会话中的 `report:<commissionId>` 用户消息为证据 |
| 汇报载体 | 当前轮 `guild.commission` 块里的 `jobId` / `delivery`；`guild-commission` 后台任务归属于 client 会话（每轮一个），其释放/重启会取消任务（回报随后走 `guild_collect` 补读） |
| commissionAgent 侧身份 | agent 会话中投递消息里的 `guild.commission` 块 |
| 跨机身份 | 内置远端实现把 `remote: { role, node, nodeName, url?, commissionId }` 放在 `commission.extra` 中；commissionClient `role: "client"`，agent 端 `role: "agent"`；核心不解释这些字段 |
| 跨机报告 | `guild.report` 块的可选 `outcome`（`declined`）与 `artifacts`；远端报告写接收端 cache，Guild Server 经 SSE 推送，p2p 由调用端轮询状态取回 |
| 文件引用 | `guild.commission` / `guild.report` 块的可选 `files`：`name`、可选 `bytes`/`sha256` 与**一个** `location: { protocol, extra? }`；字节不进入 Session 日志。接收方按注册的文件协议拉取：直连 p2p 的 `receiver-blob`／`peer-blob` 字节位于节点上的委托级 `$DSH_HOME/session-guild/blobs/<commissionId>/<sha256>`；Guild Server 字节由服务端缓存持有，节点只流式拉到临时目录并 stage；需要落盘的临时文件使用 `receiver.tempDir`（默认系统临时目录），清理由系统或外部脚本负责。`extra` 由协议实现定义，工具不校验 |
| 跨机幂等 | 直连接收端 `$DSH_HOME/session-guild/remote-commissions.json`（0600）：`commissionId`、`commissionSessionId`、请求哈希、workspace/权限；不含委托正文与凭据。guild-server 的幂等键是 origin + 请求内容哈希，账本在 Guild Server；guild-server wire 上没有 commissionSession id，两端各自维护 `commissionId → 会话`；直连 wire 也只用 `commissionId` 定位委托 |
| guild-server 委托状态 | 由 Guild Server 持久化：`commissionId`、`Commission.group` / `Commission.access`、目标节点、轮次与状态；插件不复制，本节点只从 Session log、`POST /commissions` 状态查询与 `commission.reported` 推送观察 |
| cache | 纯内存；插件启动时为空，第一次访问某个 Session 时从它的 `deriveMessages()` 重建 |

`lib/runtime/cache.js` 的 `cache.ensureClient` / `cache.ensureAgent` 负责重建；`guild_list_commissions`、
`guild_collect`、`guild_append`、`guild_resume`、`guild_report` 都会先确保对应缓存。

### 为什么不持久化委托状态

DSH 的 Session log 本身已经是可回放的持久事实。插件再维护一份
`storageDomain` 只会带来重复状态、迁移和版本兼容问题。现在：

- 委托元数据放在 `guild_publish_commission` / `guild_append` 结果的模型可见内容里（结构化 block）；
- 完成证据是 report 用户消息的 `report:<commissionId>`（或 `:r<n>`）请求身份与 `guild.report` 块；
- commissionAgent 侧只需要投递消息里的 `guild.commission` 块；
- 重启后 cache 从 `Session.deriveMessages()`（DSH 已为下一次请求算好的 surface 投影）
  按需重建：不扫事件日志、不使用已弃用的同步历史读 API、不做文本正则。

Guild Server 实现不改变这条规则，但持久化的位置不同：委托状态（`commissionId`、
`Commission.group` / `Commission.access`、目标节点、轮次与状态）由 **Guild Server 持久化**，回报由它
记录并推送 `commission.reported`，`POST /commissions` 的状态查询也读这份状态。插件不复制这份状态，
本节点仍然只有 Session log 里的结构化块与可重建的 cache。Guild Server 是独立服务，它的
存储不在本插件的状态模型里；直连节点之间没有这个中心，两端同样只靠各自的
Session log。

两个例外都是“传输事实”，不是“委托状态”：

- 直连接收端的跨机幂等账本：commissionClient 在响应丢失后可能重试同一个 `commissionId`，没有账本就会
  在接收端创建第二个会话。它只保存 id、workspace、权限与请求哈希，不保存委托正文或
  凭据，7 天 TTL，写入失败只告警。
- 直连 p2p 的 blob 存储：上传与发布、报告与拉取是两次请求，字节必须落一次盘。它只在
  直连 p2p 入站节点创建，按 `commissionId` 归属、内容寻址、受
  `receiver.maxBlobBytesPerCommission` 约束；持久保存，不随节点或 TTL 过期，也不由插件清理。
  local 与 Guild Server 不需要它（Guild Server 的文件缓存留在服务端）。

代价是：

- 只能看到当前 surface：被 compaction 遮蔽的旧委托不会重建（模型同样看不到）；
- 不再保留“委托时间”，列表只按消息顺序排列；
- 改名前的 `dsh-workspace-guild@0.0.2` 及更早版本写下的 `presentationMeta` 不再被读取，那些旧委托无法重建。

### 为什么不写自定义 Session 事件

外部插件追加一个未标记的新事件类型，会让该会话在下次启动时拒绝加载。插件只使用
已有的 `tool/result`、`user/message` 事件，不新增事件类型。

## 信号

| 写入 | 信号 | 原因 |
|---|---|---|
| 投递任务 | `commitSignal()`（全新、永不中止） | commissionClient turn 停止不能让已创建的会话收不到任务 |
| 投递摘要 | `commitSignal()` | commissionSession turn 正在被拆除时，摘要也必须送达 |
| 追加指令 | `turnSignal(exec)` | 用户停止时，未投递的追加指令应被取消；abort 会回滚重开的轮次 |
| 继续操作 | `turnSignal(exec)` | 同追加指令 |
| 请求前上传 | `turnSignal(exec)` | 字节先于引用它的请求上传；请求尚未发出，Stop 可以直接放弃 |
| 观测读取 | `commitSignal()` | 读取不应被调用方 turn 取消 |

两个工厂都在 `lib/shared/signals.js` 的 `signals` 命名空间，命名即语义：`signals.commitSignal()`
永不中止，给已产生副作用、必须完成的写入；`signals.turnSignal(exec)` 跟随调用方的 turn，
用户在 Stop 时中止，给尚未产生副作用、可以放弃的操作。`signals.turnSignal(exec)` 直接返回
`exec.signal`，不改变宿主的取消语义。

## 测试

- `test/compat.test.mjs` 固定宿主契约辅助函数的归一化与降级返回值。
- `test/mount.test.mjs` 验证挂载：7 个工具注册、`implementation` 路由与校验、发布、归档恢复、两个归档事件的级联。
- `test/rebuild.test.mjs` 固定 cache 从 `deriveMessages()` 的结构化重建：消息顺序、
  report 身份、fork 跳过、compaction 兜底、无派生视图的降级。
- `test/models.test.mjs` 覆盖模型选择；`test/rounds.test.mjs` 覆盖追加轮次与冷重建折叠。
- `.script/smoke.mjs` 是端到端假宿主冒烟，覆盖注册、解析、审批门禁、模型选择、
  cache 重建、回报、追加轮次、继续、级联。

测试只 import `../index.js`，所以模块拆分对它们不可见；在文件之间移动代码时，
行为必须保持不变。

相关文档：[modules/tools.md](modules/tools.md)、[lifecycle.md](lifecycle.md)、
[compatibility.md](compatibility.md)。
