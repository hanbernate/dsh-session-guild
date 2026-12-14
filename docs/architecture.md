# 架构

插件依赖 DSH 的 `permission-presets` 服务；依赖引入遵循与 DSH 官方一致的政策（见下节），代码按职责拆分，每个文件都可以单独 review。本页说明各代码文件的
用途、调用关系，以及委托状态放在哪里。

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

```
index.js                     入口：name/inject/apply、host 门面与 runtime 组装
lib/compat.js                宿主代际适配器（按能力探测选择）
lib/config.js                配置默认值与归一化
lib/paths.js                 realpath/cwd 辅助
lib/workspaces.js            工作区发现与目标匹配
lib/permissions.js           权限目录、解析、写入与审批
lib/models.js                本地发布的模型选择：预检、只作用于该会话、降级路径（远端 publish 不使用）
lib/sessions.js              会话查找与标题
lib/cache.js                 内存 cache、从派生消息重建
lib/quest-jobs.js            后台任务桥：登记/结算 guild-quest 任务
lib/records.js               结构化记录块（guild.quest / guild.report），含文件元数据
lib/access.js                Quest ACL：group 与 owner/group/other × rwx 归一化（默认 750）
lib/files.js                 文件源解析、限额、读取与 staging（attachments / fs / fileUploads）
lib/signals.js               不可取消信号工厂
lib/register.js              工具集、注册/注销、适配器挂载、事件订阅
lib/tools/list-workspaces.js guild_list_workspaces
lib/tools/publish-quest.js  guild_publish_quest
lib/tools/list-quests.js    guild_list_quests
lib/tools/collect.js        guild_collect
lib/tools/append.js         guild_append
lib/tools/resume.js         guild_resume
lib/tools/report.js         guild_report
lib/remote/contracts.js     鉴权/权限契约（AuthProvider / PermissionPolicy / 决定类型）
lib/remote/auth.js          SignedRequestAuth（私钥签名出站；按信任对端公钥验签入站，ed25519/rsa 各按密钥类型分派）；未来 DSH 0.2.3 的 AuthProvider 插槽
lib/remote/keys.js          ed25519/rsa 密钥、签名、验签、nonce（node:crypto；RSA 用 PSS/SHA-256）
lib/remote/policy.js        RemoteCatalogPolicy：远端目录与默认权限；暴露范围之外的事交给 skill
lib/remote/protocol.js      协议版本、错误、常量时间比较、跨平台 workspace 匹配
lib/remote/client.js        发起端 HTTP + SSE 传输（node:http/https）
lib/remote/peers.js         目标注册表（remote + guildServer 合并）、发现合并、目标解析、按 kind 分派
lib/remote/link.js          单个 peer 的 SSE 链路与重连状态
lib/remote/inbox.js         链路管理、事件应用、重连对账、collect 刷新
lib/remote/apply.js         把 peer 状态写进 cache / 结算 job
lib/remote/publish.js       发起端远端发布编排
lib/remote/server.js        接收端 receiver 路由（鉴权 → 权限 → 操作，SSE）
lib/remote/direct.js        直连目标四路由（/workspaces、/quests、/quests/{id}、/quests/status）
lib/remote/guild-server.js  guild server 目标契约（/availableNodes、/quests/publish、jsonbom /quests；统一信封）
lib/remote/ledger.js        直连接收端的 questId → sessionId 幂等账本（guild-server 的幂等由 Hub 负责）
lib/remote/blobs.js         内容寻址的文件 blob 存储（按 peer 命名空间，TTL 清理）
lib/remote/bus.js           报告事件总线（guild_report → SSE 订阅者）
```

`index.js` 为每个插件实例创建一个 `runtime`，不直接访问 Cordis 服务。工具接收
runtime 并调用辅助方法；工具之间不互相 import。

## 代码文件用途

### 入口与适配

| 文件 | 用途 |
|---|---|
| `index.js` | 导出 `name`、`inject`、`apply`。内部定义 `createHost` 与 `createRuntime`：懒加载宿主服务、组装辅助模块；归一化配置，注册 `guild_list_workspaces`，等待 Session 服务后交给 `lib/register.js` 挂载。 |
| `lib/compat.js` | 定义四代适配器（latest/v2/v1/v0）、`detectCapabilities`、`selectAdapter`，以及权限目录、cwd、运行态、归档恢复、归档事件、`when` 的全部代际差异。调用方只使用选中的适配器接口。 |

### 共享辅助模块

| 文件 | 用途 |
|---|---|
| `lib/config.js` | `DEFAULTS` 与 `normalizeConfig`。校验 `titleMaxBytes` 为正整数，非法值回落默认值；委托文本与回报摘要不设长度上限。 |
| `lib/paths.js` | `canonical`（realpath，失败时退回词法绝对路径）、`sameDirectory`、`directoryOf`（优先 `workingDirectory.get`，退回会话头 cwd）。 |
| `lib/workspaces.js` | `list`、`archivedIds`、`descriptors`、`currentDirectory`、`currentWorkspace`、`matchWorkspace`。匹配顺序：id → 标题 → basename → symlink 感知的绝对路径。 |
| `lib/permissions.js` | 依赖 `ctx.permissionPresets`：`presetCatalog`、`resolvePermission`（显式参数 → 配置默认 → 继承）、`applyPermission`（只写一次）、`confirmQuest`（`requireApproval` 与 `never` 策略）、`defaultPermissionText`（把配置默认权限交给模型看的措辞，工具定义只引用不自己拼）。 |
| `lib/models.js` | `requestedSelection`（`provider`/`model` 必须成对、`reasoning_effort` 需要两者）、`checkCatalog` / `availability`（`sessionController.modelCatalog()`，没有则 `llm.resolveCallConfig`）、`apply`（优先 `agents.get(sessionId).model.select`，只影响该会话；否则退回 `sessionController.selectModel` 并在 notes 说明部署默认模型被改写；都不可用则投递前失败）、`selectionLabel`。 |
| `lib/sessions.js` | `liveSession`、`waitForSession`（40 次 × 10ms）、`sessionTitleOf`、`renameSession`、`questSessionTitle`（按 `titleMaxBytes` 组装标题：放不下时先截 `(from 工作区)`，不够就整个去掉，标题本身最后才截）。 |
| `lib/cache.js` | 纯内存 cache：`add`/`patch`/`replace`/`byClient`/`byContractor`；`ensureClient` / `ensureContractor` 从 `Session.deriveMessages()` 里的结构化 `guild.quest` / `guild.report` 块**按消息顺序折叠轮次**：quest 块置 `in_progress`，report 置同一轮 `completed`，更高轮次重开；同轮不降级，旧轮 report 不结算新轮。`replace` 只用于追加投递失败的回滚。不读事件日志、不做文本正则、不写任何持久化存储。 |
| `lib/quest-jobs.js` | 后台任务桥：`start` 以委托方会话为 owner 登记 `guild-quest` 任务并返回 job id（每轮一个，标签在轮次 > 1 时带 `(round n)`）；`deliver` / `fail` 结算 producer 的 deferred，并按 `round` 拒绝结算别的轮次；`cancel` 把委托置为 `cancelled` 并尽力终止受托会话当前 turn。结算句柄（receiver）存放在**应用根上下文**的 symbol 槽里、按 quest id 索引：HMR 热重载换掉插件实例后，新实例仍能结算旧实例登记的任务（host 级 jobs registry 活着、且没有 settle-by-id API，`kill` 只会记 `killed` 并跑 cancel 副作用）。形态与 `JobOutcome.result` 对齐：回报是"值"，由 `job_output` 一次性交出。 |
| `lib/records.js` | `questRecord` / `reportRecord` / `recordBlock` 生成结构化记录块；`messagesOf` / `machineRecord` / `rpcIdOf` 提供结构化读取，不使用正则。 |
| `lib/signals.js` | `commitSignal()`：给投递、回报、观测用的全新、永不中止的 AbortSignal。 |

### 工具注册与挂载

| 文件 | 用途 |
|---|---|
| `lib/register.js` | 创建六个 Session 工具的 set：`guild_publish_quest` 没有 `when`，始终可见；`guild_list_quests`/`guild_collect`/`guild_append`/`guild_resume` 在会话发布过委托后出现，`guild_report` 在会话收到委托后出现；两者都只追加不删除。`createRegistration` 在 0.2.2+ 上带 `{ when }` 注册，老宿主上普通注册；`unregister` 释放上一轮定义。`mountQuestTools` 选择并 pin 适配器、注册工具、订阅 `permission-presets/catalog-changed` 与归档事件。 |

### 工具实现

| 文件 | 用途 |
|---|---|
| `lib/tools/list-workspaces.js` | `guild_list_workspaces`：列出工作区并标出当前工作区；唯一在 apply 时注册的工具。 |
| `lib/tools/publish-quest.js` | `guild_publish_quest`：解析目标、权限与模型参数、可选审批、创建会话、写入权限、选模型（投递前预检）、重命名、登记回报任务、写入内存 cache、不可取消地投递需求原文（不追加回报纪律）；`cascadeArchive` 随该工具归档委托人的受托会话。 |
| `lib/tools/list-quests.js` | `guild_list_quests`：按委托先后（消息顺序）列出本会话的记录（输出 `quests`），合并 live 观测；live 受托会话会先补一次 cache 重建，让重启后的 completed 可见。 |
| `lib/tools/collect.js` | `guild_collect`：不等待地读回报。摘要来源：内存 cache → live 受托会话派生消息 → 冷读 `sessionController.events` 历史页里的 `guild.report` 块。记录 `completed` 但回报任务仍 `running` 时（句柄丢失的僵尸任务）追加一条点名任务与 `job_kill` 清理动作的 `note`。 |
| `lib/tools/append.js` | `guild_append`：`in_progress` 只 steering；`completed` 先登记新一轮任务、把记录改回 `in_progress`（带 `round` / 新 `jobId`）、再投递带 `guild.quest` 块的追加消息；`cancelled`/`failed` 拒绝；已归档时拒绝并给出可执行路径（`guild_resume` 带 `questIds` 恢复后重试）。 |
| `lib/tools/resume.js` | `guild_resume`：省略 `questIds` 时只恢复 `in_progress` 记录（与旧版一致）；显式点名 `questIds` 时也接受 `completed` 记录——归档受托会话先 unarchive，再唤醒（`completed` 的唤醒消息注明等待下一轮追加、不要主动回报），只追加 `resumedAt`/`resumeCount` 元数据，不改状态、不开轮次、不登记回报任务；运行中的跳过。 |
| `lib/tools/report.js` | `guild_report`：受托会话回报**本轮**摘要或拒绝（同一轮只能一次）；`job` 投递结算当前轮的后台任务（不产生用户消息），找不到结算句柄时只记录并带 `note`；`prompt` 投递保持旧的消息路径并按轮次使用不同的请求身份；`outcome`/`artifacts` 支持完成/拒绝与产物路径。远端受托会话只写本机账本并发布事件，不向本地委托人投递。 |
| `lib/remote/*` | 跨机委托：`contracts/auth/policy` 把鉴权与权限从传输中剥离；`peers` 按条目 kind 把发现/发布/状态/对账分派给 `direct`（直连四路由，旧 `{ok, protocol}` 响应）或 `guild-server`（guild-api v1：统一 `{code, error, traceId, data}` 信封、服务端生成 questId、客户端只读信封），`client` 提供 HTTP+SSE 传输（`envelope` 选项按目标解信封）；`link/inbox` 维护每个 peer 的常驻 SSE、重连与对账；`server` 在接收端 `ctx.webServer` 上提供带鉴权的 receiver 路由（含 blob 上传/下载）；`ledger` 只保存直连幂等所需的 id/哈希（guild-server 的幂等账本在 Hub）；`blobs` 保存两次请求之间要传输的文件字节；`bus` 把 `guild_report` 推给订阅者。 |

### 测试、配置与文档

| 文件 | 用途 |
|---|---|
| `test/compat.test.mjs` | 适配器选择、能力探测、权限目录合成、cwd、运行态、unarchive、archive 签名。 |
| `test/generations.test.mjs` | 在四代宿主形状上挂载插件，验证注册数量、`when`、委托、回报、归档恢复、级联。 |
| `.script/smoke.mjs` | 端到端假宿主冒烟：可见性、工作区解析、审批门禁、cache 重建、回报、继续、级联。 |
| `docs/*.md` | 中文文档：概览、工具、生命周期、架构、兼容性、限制。 |
| `locale/en.json`、`locale/zh.json` | 插件管理器标题、描述、详情页路径。 |
| `cordis.patch.yml` | bundle 插入的插件行（`id: session-guild`）。 |
| `package.json` | 包元数据、`dsh.bundle.patch`、`engines.dsh`、`files`（含 `lib` 与全部文档）。 |
| `icon.svg` | 插件图标。 |

## 调用关系

```
apply(ctx, config)
  ├─ normalizeConfig
  ├─ createRuntime（index 内部）
  │    ├─ createHost
  │    ├─ createWorkspaces
  │    ├─ createSessions
  │    ├─ createPermissions
  │    ├─ createModels
  │    ├─ createQuestCache
  │    └─ observeContractor（内联）
  ├─ detectCapabilities(ctx).toolWhen
  ├─ createRegistration
  ├─ ctx.effect(() => register(guild_list_workspaces))
  └─ ctx.inject(['sessionController'], scope =>
       mountQuestTools
         ├─ selectAdapter + host.pin
         ├─ registration.register()
         ├─ on('permission-presets/catalog-changed', 重注册)
         └─ on(archiveEvents, cascadeArchive)
  ├─ ctx.effect(() => inbox.start(); dispose => inbox.close())
  └─ receiver.enabled 时 ctx.inject(['webServer'], mountRemoteControl)
```

## 状态模型

插件**不持久化委托状态**。委托事实全部来自 Session 派生的模型可见消息，进程内只保留
一个可重建的 cache；磁盘上只有两个受控的本地缓存：接收端的幂等账本与文件 blob 存储
（后者是内容寻址、按 peer 隔离、带 TTL 的缓存，不承载委托事实）：

| 事实 | 来源 |
|---|---|
| 委托元数据 | client 会话中 `guild_publish_quest` / `guild_append` 结果的第二个文本块（`{"kind":"guild.quest",…}`）：quest id、受托会话、工作区、路径、权限、ACL `group`/`access`、`round`、`jobId`/`delivery`，本地委托带模型时还有 `selection`；`quest` / `label` 来自同一消息里 assistant 的 tool-call 参数（`label` 取 `title`，旧调用取 `description`，都没有时取 `quest` 首行前 40 字符） |
| 轮次 | `guild.quest` 块的 `round`（publish 为 1，append 重开时递增）；`guild.report` 块带同一 `round`，重建时按消息顺序折叠 |
| 完成 | 进程内 `guild_report` 直接 patch cache；重启后由受托会话工具结果里的 `guild.report` 块（含 `summary`）重建，或由冷读历史页恢复。`prompt` 投递的旧委托仍以 client 会话中的 `report:<questId>` 用户消息为证据 |
| 汇报载体 | 当前轮 `guild.quest` 块里的 `jobId` / `delivery`；`guild-quest` 后台任务归属于 client 会话（每轮一个），其释放/重启会取消任务（回报随后走 `guild_collect` 补读） |
| 受托侧身份 | contractor 会话中投递消息里的 `guild.quest` 块 |
| 跨机身份 | `guild.quest` 块的可选 `remote: { role, peer, peerName, url?, questId }`；发起端 `role: "client"`，受托端 `role: "contractor"` |
| 跨机报告 | `guild.report` 块的可选 `outcome`（`declined`）与 `artifacts`；远端报告同时写接收端 cache 并经事件总线推送 |
| 文件元数据 | `guild.quest` / `guild.report` 块的可选 `files`（`name`/`bytes`/`sha256`），只含元数据不含字节；字节在传输期间落在 `$DSH_HOME/session-guild/blobs` |
| 跨机幂等 | 直连接收端 `$DSH_HOME/session-guild/remote-quests.json`（0600）：`questId`、`sessionId`、请求哈希、workspace/权限；不含委托正文与凭据。guild-server 的幂等键是 origin + 请求内容哈希，账本在 Hub |
| cache | 纯内存；插件启动时为空，第一次访问某个 Session 时从它的 `deriveMessages()` 重建 |

`lib/cache.js` 的 `ensureClient` / `ensureContractor` 负责重建；`guild_list_quests`、
`guild_collect`、`guild_append`、`guild_resume`、`guild_report` 和 `when` 谓词都会先确
保对应缓存。

### 为什么不持久化委托状态（幂等账本与 blob 缓存除外）

DSH 的 Session log 本身已经是可回放的持久事实。插件再维护一份
`storageDomain` 只会带来重复状态、迁移和版本兼容问题。现在：

- 委托元数据放在 `guild_publish_quest` / `guild_append` 结果的模型可见内容里（结构化 block）；
- 完成证据是 report 用户消息的 `report:<questId>`（或 `:r<n>`）请求身份与 `guild.report` 块；
- 受托侧只需要投递消息里的 `guild.quest` 块；
- 重启后 cache 从 `Session.deriveMessages()`（DSH 已为下一次请求算好的 surface 投影）
  按需重建：不扫事件日志、不使用已弃用的同步历史读 API、不做文本正则。

两个例外都是“传输事实”，不是“委托状态”：

- 直连接收端的跨机幂等账本：发起端在响应丢失后可能重试同一个 `questId`，没有账本就会
  在接收端创建第二个会话。它只保存 id、workspace、权限与请求哈希，不保存委托正文或
  凭据，7 天 TTL，写入失败只告警。
- 接收端的 blob 存储：上传与发布、报告与拉取是两次请求，字节必须落一次盘。它按
  `peerId` 命名空间隔离、内容寻址、受 `receiver.maxBlobBytesPerPeer` 与 `blobTtlMs`
  约束，启动后和每小时清理过期项，不是可查询的委托记录。

代价是：

- 只能看到当前 surface：被 compaction 遮蔽的旧委托不会重建（模型同样看不到）；
- 不再保留“委托时间”，列表只按消息顺序排列；
- 改名前的 `dsh-workspace-guild@0.0.2` 及更早版本写下的 `presentationMeta` 不再被读取，那些旧委托无法重建。

### 为什么不写自定义 Session 事件

外部插件追加一个未标记的新事件类型，会让该会话在下次启动时拒绝加载。插件只使用
已有的 `tool/result`、`user/message` 事件，不新增事件类型。

## 工具可见性

没有角色层。工具可见性由内存 cache 判断：

- `guild_list_workspaces` 和 `guild_publish_quest` 始终可见。
- 一个会话发布过委托后，`guild_list_quests`、`guild_append`、`guild_resume` 出现，
  并在之后的 step 一直可见。
- 一个会话收到委托后，`guild_report` 出现。投递的 `guild.quest` 块随需求进入消息，
  所以受托会话从第一步就能看到 `guild_report`。

`lib/register.js` 里的 `hasPublishedQuest` / `hasReceivedQuest` 会调用 cache 的
`hasPublished` / `hasReceived`；cache 为空时先重建当前 Session 的部分。0.2.2+ 用
`{ when }`；老宿主注册全部定义，`execute()` 内的归属检查仍然生效。

## 信号

| 写入 | 信号 | 原因 |
|---|---|---|
| 投递任务 | `commitSignal()`（全新、永不中止） | 委托人 turn 停止不能让已创建的会话收不到任务 |
| 投递摘要 | `commitSignal()` | 受托会话 turn 正在被拆除时，摘要也必须送达 |
| 追加指令 | `exec.signal` | 用户停止时，未投递的追加指令应被取消 |
| 继续操作 | `exec.signal` | 同追加指令 |
| 观测读取 | `commitSignal()` | 读取不应被调用方 turn 取消 |

`commitSignal()` 在 `index.js`（观测）、`lib/tools/publish-quest.js`（投递）、`lib/tools/report.js`（回报）
三处使用，所以保留为独立的 `lib/signals.js`。

## 挂载生命周期

1. `apply` 立即注册 `guild_list_workspaces`。
2. 探测 `tools.resolve` / `tools.executable`，决定是否支持按需可见。
3. `ctx.inject` 等待 `sessionController`；`workspaceRegistry` 不再是硬依赖（本机发布时再报错）。
4. `lib/register.js` 选择适配器并 pin，注册六个工具，订阅：
   - `permission-presets/catalog-changed` → 重新注册，刷新权限 enum；
   - 适配器的归档事件 → 级联归档。
5. 所有注册和订阅都在 `ctx.effect` 内，随插件释放。

## 测试

- `test/compat.test.mjs` 固定适配器选择与降级返回值。
- `test/generations.test.mjs` 在四种宿主形状上验证委托、回报、归档恢复、级联。
- `test/rebuild.test.mjs` 固定 cache 从 `deriveMessages()` 的结构化重建：消息顺序、
  report 身份、fork 跳过、compaction 兜底、无派生视图的降级。
- `test/models.test.mjs` 覆盖模型选择；`test/rounds.test.mjs` 覆盖追加轮次与冷重建折叠。
- `.script/smoke.mjs` 是端到端假宿主冒烟，覆盖可见性、解析、审批门禁、模型选择、
  cache 重建、回报、追加轮次、继续、级联。

测试只 import `../index.js`，所以模块拆分对它们不可见；在文件之间移动代码时，
行为必须保持不变。

相关文档：[tools.md](tools.md)、[lifecycle.md](lifecycle.md)、
[compatibility.md](compatibility.md)。
