# shared 模块

`lib/shared/` 只存放被多个一级 `lib/` 目录共同 import 的跨目录基础模块，不实现任何工具本身，也不负责插件实例的组装。宿主契约探测、路径、模型选择辅助、结构化记录块、ACL、文件引用与协议流、信号、commissionClient 的 HTTP/SSE 传输、结果投影与报告渲染、传输级重试都在这里；入口工具层与三个实现目录只调用它。插件实例的组装与运行时辅助（配置、工作区、权限、cache、后台任务桥、节点注册表与 SSE 链路、鉴权与策略、blob、事件总线、随包 skill provider）在 `lib/runtime/`，见 [runtime.md](runtime.md)。

`lib/shared/` 不反向依赖 `p2p/`、`guild-server/`、`local/`、`contracts/` 或 `runtime/`；需要把实现操作组装进运行时的部分（例如节点注册表）放在 `lib/runtime/`。

## 文件

| 文件 | 用途 |
|---|---|
| `lib/shared/compat.js` | DSH 0.3.0-rc.1+ 的宿主契约：`catalogPresetOptions`、`directoryOf`、`sessionState`、`unarchiveSession`、`archiveSession` 与两个归档事件常量。只由具体实现（local/p2p/guild-server）使用，工具层不读取；按 profile 实际挂载的服务降级返回，不读取版本号。 |
| `lib/shared/paths.js` | `canonical`（realpath，失败时退回词法绝对路径）、`sameDirectory`、`directoryOf`（优先 `workingDirectory.get`，退回会话头 cwd）。 |
| `lib/shared/models.js` | `requestedSelection`（`provider`/`model` 必须成对、`reasoningEffort` 需要两者）、`checkCatalog` / `availability`（`sessionController.modelCatalog()`，没有则 `llm.resolveCallConfig`）、`apply`（优先 `agents.get(sessionId).model.select`，只影响该会话；否则退回 `sessionController.selectModel` 并在 notes 说明部署默认模型被改写；都不可用则投递前失败）。 |
| `lib/shared/sessions.js` | `liveSession`、`waitForSession`（40 次 × 10ms）、`sessionTitleOf`、`renameSession`、`commissionSessionTitle`（按 `titleMaxBytes` 组装标题：放不下时先截 `（来自 工作区）`，不够就整个去掉，标题本身最后才截）。 |
| `lib/shared/records.js` | `RECORD_KIND` 声明记录类型；`recordOf({ kind, ...fields })` 按 `kind` 分派生成 `guild.commission` / `guild.report` 记录，commission 记录原样保留实现透传的 `extra`，工具不校验；`recordBlock` 序列化为内容块；`messagesOf` / `machineRecord` / `rpcIdOf` 提供结构化读取，不使用正则。 |
| `lib/shared/access.js` | Commission ACL：`group` 与 owner/group/other × rwx 归一化（默认 750）。 |
| `lib/shared/files.js` | 文件源解析（attachments / fs / fileUploads）、限额、读取与 staging 的底层字节流。 |
| `lib/shared/file-refs.js` | 文件引用与位置的规范化：`{ name, bytes?, sha256?, location: { protocol, extra? } }`；`extra` 原样保留、不校验。 |
| `lib/shared/file-schema.js` | 共享的文件引用/位置 JSON schema：`location` 只校验 `protocol`，`extra` 留空由协议实现定义。 |
| `lib/shared/file-flow.js` | 通过文件协议注册表导出本地源、拉取位置并使字节流进入 staging；只读取协议返回的通用字段，协议特有数据留在 `location.extra`。 |
| `lib/shared/signals.js` | 两个信号工厂：`commitSignal()` 返回全新、永不中止的 AbortSignal，给已产生副作用的投递/回报/观测；`turnSignal(exec)` 返回调用方 turn 的 `exec.signal`，给审批、追加、继续与请求前上传。 |
| `lib/shared/client.js` | commissionClient HTTP + SSE + raw blob 传输（`node:http` / `node:https`，无信封知识）。 |
| `lib/shared/apply.js` | 把节点状态写进 cache / 结算 job。 |
| `lib/shared/keys.js` | ed25519/rsa 密钥、签名、验签、nonce（`node:crypto`；RSA 用 PSS/SHA-256）。 |
| `lib/shared/protocol.js` | 错误类型、错误码、跨平台 workspace 匹配、artifact 规范化；`normalizeFiles` 复用文件引用的规范化结果。 |
| `lib/shared/commission-view.js` | 公开 `Commission` 的唯一投影与 schema：固定 `commissionId`/`title`/`workspace`/`status`/`round` 等核心字段，可选 `selection`/`group`/`access`/`sandboxPermission`/`files`/`jobId`/`delivery`/`archived`/`running`/`notes`，实现特有数据只在原样透传、不校验的 `extra` 中。`commissionSessionId` 等内部字段不进入公开投影。 |
| `lib/shared/publish-render.js` | 从内部 publish/append 结果构造持久化的 `guild.commission` 记录块，并保留实现透传的 `extra`；由各实现调用并作为 `pendingBlock` 返回，工具的 `projectContent` 再附加在工具结果 JSON 之后。 |
| `lib/shared/report-common.js` | 报告产物探测、结算 note、产物文本。 |
| `lib/shared/retry.js` | guild-server 文件路由的传输级重试：只重试 5xx / timeout / unreachable，4xx 是决定、不重试；最终错误照常交给调用方。 |
