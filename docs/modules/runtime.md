# runtime 模块

`lib/runtime/` 是插件实例的运行时组装层：`index.js` 为每个插件实例创建 `runtime`（`createRuntime`）并组装这些辅助模块，再把该对象作为 `runtime` 传入各实现与工具。每个运行时模块导出与文件同名的命名空间对象（类保持直接导出），调用方以 `config.normalizeConfig` 这样的命名空间成员形式使用。这里收敛与插件实例、宿主服务和进程内状态相关的辅助能力；跨多个一级目录共用的底层原语仍在 `lib/shared/`，见 [shared.md](shared.md)。节点注册表不在这里：p2p 维护 `peers`（`remote[]`），guild-server 维护 `nodes`（`guildServer[]`），各自挂在 implementation 上，runtime 通过 `implementations` 间接访问。

## 文件

| 文件 | 用途 |
|---|---|
| `lib/runtime/config.js` | 导出 `config` 命名空间（`config.AUTH_ALGORITHMS` / `config.DEFAULTS` / `config.DEFAULT_CONTROL_PORT` / `config.normalizeConfig` / `config.sanitizeNodeId`）。校验 `titleMaxBytes` 为正整数，非法值回落默认值；委托文本与回报摘要不设长度上限。 |
| `lib/runtime/workspaces.js` | 导出 `workspaces` 命名空间（`workspaces.createWorkspaces` 返回 `list` / `archivedIds` / `descriptors` / `currentDirectory` / `currentWorkspace` / `findWorkspace` / `matchWorkspace`）。匹配顺序：id → 标题 → basename → symlink 感知的绝对路径。 |
| `lib/runtime/permissions.js` | 导出 `permissions` 命名空间（`permissions.createPermissions` 返回 `presetCatalog` / `resolvePermission` / `applyPermission` / `confirmPublishCommission` / `defaultPermissionText`）。依赖 `ctx.permissionPresets`：`resolvePermission`（显式参数 → 配置默认 → 继承）、`applyPermission`（只写一次）、`confirmPublishCommission`（`requireApproval` 与 `never` 策略）、`defaultPermissionText`（把配置默认权限交给模型看的措辞，工具定义只引用不自己拼）。 |
| `lib/runtime/cache.js` | 导出 `cache` 命名空间（`cache.createCommissionCache`）。纯内存 cache：底层按 `commissionId` 读写（`get`/`add`/`patch`/`replace`/`all`），上面有 `clientCache` / `agentCache` 两个方向索引，分别由 `byClient` / `byAgent` 读取；`ensureClient` / `ensureAgent` 从 `Session.deriveMessages()` 里的结构化 `guild.commission` / `guild.report` 块**按消息顺序折叠轮次**：commission 块置 `in_progress`，report 置同一轮 `completed`，更高轮次重开；同轮不降级，旧轮 report 不结算新轮。`replace` 只用于追加投递失败的回滚。重建时原样保留块里的实现数据 `extra`（commission 块更新、report 块存在时覆盖），不解释其内容。不读事件日志、不做文本正则、不写任何持久化存储。 |
| `lib/runtime/commission-jobs.js` | 导出 `commissionJobs` 命名空间（`commissionJobs.COMMISSION_JOB_KIND` / `commissionJobs.createCommissionJobs`）。后台任务桥：`start` 以 commissionClient 会话为 owner 登记 `guild-commission` 任务并返回 job id（每轮一个，标签在轮次 > 1 时带 `（第 n 轮）`）；`deliver` / `fail` 结算 producer 的 deferred，并按 `round` 拒绝结算别的轮次；`cancel` 把委托置为 `cancelled` 并尽力终止 commissionSession 当前 turn。结算句柄（receiver）存放在**实例本地**的 `Map` 里、按 commission id 索引：没有应用根上下文或跨实例共享槽位；HMR 热重载（或替换宿主 `jobs` 服务）会换掉插件实例，旧实例登记的句柄随之丢失，旧任务无法再被结算——回报仍记录委托，`guild_collect` 会点名仍处 `running` 的僵尸任务，`job_kill` 可释放名额（host 级 jobs registry 活着、且没有 settle-by-id API，`kill` 只会记 `killed` 并跑 cancel 副作用）。形态与 `JobOutcome.result` 对齐：回报是"值"，由 `job_output` 一次性交出。 |
| `lib/runtime/link.js` | 导出 `link` 命名空间（`link.createPeerLink`）：单个节点的 SSE 链路与重连状态。 |
| `lib/runtime/inbox.js` | 导出 `inbox` 命名空间（`inbox.createPeerInbox`）：链路管理、事件应用、重连对账。节点由 `lib/contracts/nodes.js` 从各 implementation 自己维护的 peer set 汇总，status/reconcile 也由所属 implementation 提供。 |
| `lib/runtime/auth.js` | 直接导出 `SignedRequestAuth` 类，并导出 `auth` 命名空间（`auth.nodeIdOf` / `auth.outbound`）。`SignedRequestAuth` 是唯一认证实现，按信任节点公钥验签入站，ed25519/rsa 各按密钥类型分派；`auth.outbound(identity)` 提供各实现出站请求共用的签名身份句柄。 |
| `lib/runtime/contracts.js` | 直接导出 `PermissionPolicy` 类，并导出 `contracts` 命名空间（`contracts.GUILD_ACTIONS` / `contracts.deny` / `contracts.allow`）；其余为共享 JSDoc 类型（`GuildPrincipal` / `PermissionRequest` / `PermissionDecision`）。 |
| `lib/runtime/policy.js` | 直接导出 `RemoteCatalogPolicy` 类，并导出 `policy` 命名空间（`policy.createPermissionPolicy`）：远端目录与默认权限；暴露范围之外的事交给 skill。 |
| `lib/runtime/blobs.js` | 导出 `blobs` 命名空间（`blobs.defaultBlobDir` / `blobs.isDigest` / `blobs.createBlobStore`）：内容寻址的文件 blob 存储（按节点命名空间，TTL 清理）。 |
| `lib/runtime/bus.js` | 导出 `bus` 命名空间（`bus.createEventBus`）：报告事件总线（`guild_report` → SSE 订阅者）。 |
| `lib/runtime/skills.js` | 导出 `skills` 命名空间（`skills.mountGuildSkills` / `skills.BUNDLED_SKILL_NAMES` 等）：随包内置三个 skill（`guild-workflow` / `guild-remote` / `guild-receive`）的 provider，`skills.mountGuildSkills` 注册到 `ctx.skills`，禁用时移除；profile 没有 skill registry 时只告警。 |
