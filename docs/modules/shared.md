# shared 模块

`lib/shared/` 存放所有实现共用的基础能力，不实现任何工具本身。宿主能力探测、配置与路径、工作区/会话/权限/模型、内存 cache 与后台任务桥、结构化记录块、文件与 blob、鉴权与协议契约、节点注册表、SSE 链路、渲染与重试都在这里；入口工具层与三个实现目录只调用它。

边界上有一个例外：`lib/shared/peers.js` 从 `../p2p/routes.js` 与 `../guild-server/client.js` 取得实现操作（`directTarget` / `guildServerTarget`）来组装注册表，所以 `lib/shared/` 并非严格位于传输层之下。

## 文件

| 文件 | 用途 |
|---|---|
| `lib/shared/compat.js` | DSH 0.3.0-rc.1+ 的宿主契约：`catalogPresetOptions`、`directoryOf`、`sessionState`、`unarchiveSession`、`archiveSession` 与两个归档事件常量。只由具体实现（local/p2p/guild-server）使用，工具层不读取；按 profile 实际挂载的服务降级返回，不读取版本号。 |
| `lib/shared/config.js` | `DEFAULTS` 与 `normalizeConfig`。校验 `titleMaxBytes` 为正整数，非法值回落默认值；委托文本与回报摘要不设长度上限。 |
| `lib/shared/paths.js` | `canonical`（realpath，失败时退回词法绝对路径）、`sameDirectory`、`directoryOf`（优先 `workingDirectory.get`，退回会话头 cwd）。 |
| `lib/shared/workspaces.js` | `list`、`archivedIds`、`descriptors`、`currentDirectory`、`currentWorkspace`、`matchWorkspace`。匹配顺序：id → 标题 → basename → symlink 感知的绝对路径。 |
| `lib/shared/permissions.js` | 依赖 `ctx.permissionPresets`：`presetCatalog`、`resolvePermission`（显式参数 → 配置默认 → 继承）、`applyPermission`（只写一次）、`confirmQuest`（`requireApproval` 与 `never` 策略）、`defaultPermissionText`（把配置默认权限交给模型看的措辞，工具定义只引用不自己拼）。 |
| `lib/shared/models.js` | `requestedSelection`（`provider`/`model` 必须成对、`reasoningEffort` 需要两者）、`checkCatalog` / `availability`（`sessionController.modelCatalog()`，没有则 `llm.resolveCallConfig`）、`apply`（优先 `agents.get(sessionId).model.select`，只影响该会话；否则退回 `sessionController.selectModel` 并在 notes 说明部署默认模型被改写；都不可用则投递前失败）、`selectionLabel`。 |
| `lib/shared/sessions.js` | `liveSession`、`waitForSession`（40 次 × 10ms）、`sessionTitleOf`、`renameSession`、`commissionSessionTitle`（按 `titleMaxBytes` 组装标题：放不下时先截 `（来自 工作区）`，不够就整个去掉，标题本身最后才截）。 |
| `lib/shared/cache.js` | 纯内存 cache：`add`/`patch`/`replace`/`byClient`/`byCommissionSession`；`ensureClient` / `ensureCommissionSession` 从 `Session.deriveMessages()` 里的结构化 `guild.commission` / `guild.report` 块**按消息顺序折叠轮次**：commission 块置 `in_progress`，report 置同一轮 `completed`，更高轮次重开；同轮不降级，旧轮 report 不结算新轮。`replace` 只用于追加投递失败的回滚。不读事件日志、不做文本正则、不写任何持久化存储。 |
| `lib/shared/commission-jobs.js` | 后台任务桥：`start` 以 commissionClient 会话为 owner 登记 `guild-commission` 任务并返回 job id（每轮一个，标签在轮次 > 1 时带 `（第 n 轮）`）；`deliver` / `fail` 结算 producer 的 deferred，并按 `round` 拒绝结算别的轮次；`cancel` 把委托置为 `cancelled` 并尽力终止 commissionSession 当前 turn。结算句柄（receiver）存放在**实例本地**的 `Map` 里、按 commission id 索引：没有应用根上下文或跨实例共享槽位；HMR 热重载（或替换宿主 `jobs` 服务）会换掉插件实例，旧实例登记的句柄随之丢失，旧任务无法再被结算——回报仍记录委托，`guild_collect` 会点名仍处 `running` 的僵尸任务，`job_kill` 可释放名额（host 级 jobs registry 活着、且没有 settle-by-id API，`kill` 只会记 `killed` 并跑 cancel 副作用）。形态与 `JobOutcome.result` 对齐：回报是"值"，由 `job_output` 一次性交出。 |
| `lib/shared/records.js` | `commissionRecord` / `reportRecord` / `recordBlock` 生成结构化记录块；`messagesOf` / `machineRecord` / `rpcIdOf` 提供结构化读取，不使用正则。 |
| `lib/shared/access.js` | Commission ACL：`group` 与 owner/group/other × rwx 归一化（默认 750）。 |
| `lib/shared/files.js` | 文件源解析（attachments / fs / fileUploads）、限额、读取与 staging 的底层字节流。 |
| `lib/shared/file-refs.js` | 文件引用与位置的规范化：`{ name, bytes?, sha256?, location: { protocol, extra? } }`；`extra` 原样保留、不校验。 |
| `lib/shared/file-flow.js` | 通过文件协议注册表导出本地源、拉取位置并使字节流进入 staging；只读取协议返回的通用字段，协议特有数据留在 `location.extra`。 |
| `lib/shared/signals.js` | 两个信号工厂：`commitSignal()` 返回全新、永不中止的 AbortSignal，给已产生副作用的投递/回报/观测；`turnSignal(exec)` 返回调用方 turn 的 `exec.signal`，给审批、追加、继续与请求前上传。 |
| `lib/shared/client.js` | commissionClient HTTP + SSE + raw blob 传输（`node:http` / `node:https`，无信封知识）。 |
| `lib/shared/peers.js` | 内置节点配置表（remote + guildServer 合并）、内置实现的解析（按 kind 限定解析）；从两个实现目录取直连/guild-server 操作实现。工具层的实现注册与分派已移到 `lib/contracts/`；本文件不再是实现扩展点。 |
| `lib/shared/link.js` | 单个节点的 SSE 链路与重连状态。 |
| `lib/shared/inbox.js` | 链路管理、事件应用、重连对账；status/reconcile 由 index 注入。 |
| `lib/shared/apply.js` | 把节点状态写进 cache / 结算 job。 |
| `lib/shared/auth.js` | `SignedRequestAuth`（私钥签名出站；按信任节点公钥验签入站，ed25519/rsa 各按密钥类型分派）。 |
| `lib/shared/keys.js` | ed25519/rsa 密钥、签名、验签、nonce（`node:crypto`；RSA 用 PSS/SHA-256）。 |
| `lib/shared/contracts.js` | 鉴权/权限契约（`AuthProvider` / `PermissionPolicy` / 决定类型）。 |
| `lib/shared/policy.js` | `RemoteCatalogPolicy`：远端目录与默认权限；暴露范围之外的事交给 skill。 |
| `lib/shared/protocol.js` | 错误类型、错误码、跨平台 workspace 匹配、artifact 规范化；`normalizeFiles` 复用文件引用的规范化结果。 |
| `lib/shared/blobs.js` | 内容寻址的文件 blob 存储（按节点命名空间，TTL 清理）。 |
| `lib/shared/bus.js` | 报告事件总线（`guild_report` → SSE 订阅者）。 |
| `lib/shared/client-view.js` | commissionClient 可见投影辅助：`publicFiles`（返回文件引用：名字、可选大小/摘要与一个 `location`）、`extraFields`（`sandboxPermission`/`group`/`access`/`selection` 收进 `extra`，调用方决定是否带上 `sandboxPermission`——guild-server 只上报请求提示，会传 `sandboxPermission: false`）。各实现的 publish/append `clientResult` 自行调用并产出已投影结果。 |
| `lib/shared/publish-render.js` | 从内部 publish/append 结果构造持久化的 `guild.commission` 记录块；由各实现调用并作为 `pendingBlock` 返回，工具的 `projectContent` 再附加在工具结果 JSON 之后。 |
| `lib/shared/report-common.js` | 报告产物探测、结算 note、产物文本。 |
| `lib/shared/retry.js` | guild-server 文件路由的传输级重试：只重试 5xx / timeout / unreachable，4xx 是决定、不重试；最终错误照常交给调用方。 |
| `lib/shared/skills.js` | 随包内置三个 skill（`guild-workflow` / `guild-remote` / `guild-receive`）的 provider：`apply()` 注册到 `ctx.skills`，禁用时移除；profile 没有 skill registry 时只告警。 |
