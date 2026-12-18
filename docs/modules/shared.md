# shared 模块

`lib/shared/` 只存放被多个一级 `lib/` 目录共同 import 的跨目录基础模块，不实现任何工具本身，也不负责插件实例的组装。宿主契约探测、路径、模型选择辅助、结构化记录块、ACL、文件引用与协议流、信号、commissionClient 的 HTTP/SSE 传输、结果投影与报告渲染、传输级重试都在这里；入口工具层与三个实现目录只调用它。插件实例的组装与运行时辅助（配置、工作区、权限、cache、后台任务桥、SSE 链路、鉴权与策略、blob、事件总线、随包 skill provider）在 `lib/runtime/`，见 [runtime.md](runtime.md)。

`lib/shared/` 不反向依赖 `p2p/`、`guild-server/`、`local/`、`contracts/` 或 `runtime/`。节点注册表由 `p2p/`（`peers`）与 `guild-server/`（`nodes`）各自实现，挂在 implementation 上；runtime 不持有它们。

## 文件

| 文件 | 用途 |
|---|---|
| `lib/shared/compat.js` | 导出 `compat` 命名空间：DSH 0.3.0-rc.1+ 宿主契约（`compat.catalogPresetOptions`、`compat.directoryOf`、`compat.sessionState`、`compat.unarchiveSession`、`compat.archiveSession`、`compat.serviceOf` 与 `compat.ARCHIVE_EVENTS` / `compat.ARCHIVED_EVENT` / `compat.STOP_EVENT`）。只作为内部模块供 index、local/p2p/guild-server 与 runtime 使用，`package.json` 的 `exports` 不暴露 `./compat.js` 子路径；按 profile 实际挂载的服务降级返回，不读取版本号。 |
| `lib/shared/paths.js` | 导出 `paths` 命名空间：`paths.canonical`（realpath，失败时退回词法绝对路径）、`paths.sameDirectory`、`paths.directoryOf`（优先 `workingDirectory.get`，退回会话头 cwd）。 |
| `lib/shared/models.js` | 导出 `models` 命名空间：`models.requestedSelection`（`provider`/`model` 必须成对、`reasoningEffort` 需要两者）、`models.checkCatalog`、`models.createModels`（返回 `availability` / `apply`；`availability` 优先 `sessionController.modelCatalog()`，没有则 `llm.resolveCallConfig`；`apply` 优先 `agents.get(sessionId).model.select`，只影响该会话；否则退回 `sessionController.selectModel` 并在 notes 说明部署默认模型被改写；都不可用则投递前失败）。 |
| `lib/shared/sessions.js` | 导出 `sessions` 命名空间：`sessions.commissionSessionTitle`（按 `titleMaxBytes` 组装标题：放不下时先截 `（来自 工作区）`，不够就整个去掉，标题本身最后才截）与 `sessions.createSessions`（返回 `liveSession`、`waitForSession`（40 次 × 10ms）、`sessionTitleOf`、`renameSession`）。 |
| `lib/shared/records.js` | 导出 `records` 命名空间：`records.RECORD_KIND` 声明记录类型；`records.recordOf({ kind, ...fields })` 按 `kind` 分派生成 `guild.commission` / `guild.report` 记录，两种记录都原样保留实现自有的 `extra`，工具不校验；`records.recordBlock` 序列化为内容块；`records.messagesOf` / `records.machineRecord` / `records.rpcIdOf` 提供结构化读取，不使用正则。`records` 不识别任何实现字段。 |
| `lib/shared/access.js` | 导出 `access` 命名空间：Commission ACL 的 `group` 与 owner/group/other 三位八进制模式归一化（`access.normalizeAccess`、`access.accessWithoutGroup`、`access.normalizeGroup`，默认 `750`）。 |
| `lib/shared/files.js` | 导出 `files`、`fileRefs`、`fileSchema`、`fileFlow` 四个命名空间：`files` 负责文件源解析（attachments / fs / fileUploads）、限额、读取与 staging 的底层字节流（`files.resolveSources`、`files.fileLimitsOf`、`files.openSource`、`files.stageSources` 等）；`fileRefs` 负责文件引用与位置的规范化（`fileRefs.normalizeFileRef`、`fileRefs.normalizeLocation` 等）：`{ name, bytes?, sha256?, location: { protocol, extra? } }`，`extra` 原样保留、不校验；`fileSchema` 是共享的文件引用/位置 JSON schema（`fileSchema.fileRefSchema` / `fileSchema.fileLocationSchema` / `fileSchema.fileRefsSchema`），`location` 只校验 `protocol`，`extra` 留空由协议实现定义；`fileFlow` 通过文件协议注册表导出本地源、拉取位置并使字节流进入 staging（`fileFlow.exportFileWithProtocol` / `fileFlow.exportFilesWithProtocol` / `fileFlow.pullFileSource` / `fileFlow.stageFileRefs`），只读取协议返回的通用字段，协议特有数据留在 `location.extra`。 |
| `lib/shared/signals.js` | 导出 `signals` 命名空间，两个信号工厂：`signals.commitSignal()` 返回全新、永不中止的 AbortSignal，给已产生副作用的投递/回报/观测；`signals.turnSignal(exec)` 返回调用方 turn 的 `exec.signal`，给审批、追加、继续与请求前上传。 |
| `lib/shared/client.js` | 导出 `client` 命名空间：commissionClient HTTP + SSE + raw blob 传输（`client.requestJson`、`client.connectEvents`、`client.uploadBlob`、`client.downloadBlobToFile`、`client.isTerminalRemoteError`；`node:http` / `node:https`，无信封知识）。 |
| `lib/shared/apply.js` | 导出 `apply` 命名空间：把节点状态写进 cache / 结算 job（`apply.applyRemoteStatus`、`apply.remoteReportResult`）。 |
| `lib/shared/remote-extra.js` | 导出 `remoteExtra` 命名空间：内置远端实现（p2p / guild-server）在自己的 `extra` 中保存 `remote` 拓扑、`group` / `access` 与最近观测 `runtime` 的约定；只供内置远程实现及其 runtime 辅助模块使用，核心 `commissionView` / `records` / `cache` / 工具不 import。 |
| `lib/shared/keys.js` | 导出 `keys` 命名空间：ed25519/rsa 密钥、签名、验签、nonce（`keys.loadOrCreateIdentity`、`keys.signRequest`、`keys.verifyRequest`、`keys.createNonceCache` 等；`node:crypto`；RSA 用 PSS/SHA-256）。 |
| `lib/shared/protocol.js` | 直接导出 `RemoteNodeError` 错误类型，并导出 `protocol` 命名空间：错误码、跨平台 workspace 匹配、artifact 规范化（`protocol.normalizeFiles` 复用文件引用的规范化结果）；`protocol.isTerminalRemoteError` 等成员保持原导出名。 |
| `lib/shared/commission-view.js` | 导出 `commissionView` 命名空间：公开 `Commission` 的唯一投影与 schema（`commissionView.commissionView`、`commissionView.commissionSchema`）：固定 `commissionId`/`implementation`/`title`/`workspace`/`status`/`round` 等核心字段，可选 `sandboxPermission`/`files`/`jobId`/`delivery`/`archived`/`running`/`notes`，实现自有数据只在原样透传、不校验的 `extra` 中。`commissionSessionId` 等内部字段不进入公开投影。 |
| `lib/shared/publish-render.js` | 导出 `publishRender` 命名空间（`publishRender.publishCommissionBlock`）：从内部 publish/append 结果构造持久化的 `guild.commission` 记录块，只写公共字段和实现透传的 `extra`；不按内置 kind 推断 `delivery` 或实现字段。由各实现调用并作为 `pendingBlock` 返回，工具的 `projectContent` 再附加在工具结果 JSON 之后。 |
| `lib/shared/report-common.js` | 导出 `reportCommon` 命名空间（`reportCommon.inspectArtifacts` / `reportCommon.settlementNote` / `reportCommon.artifactsText`）：报告产物探测、结算 note、产物文本。 |
| `lib/shared/retry.js` | 导出 `retry` 命名空间（`retry.withRetry` 等）：guild-server 文件路由的传输级重试，只重试 5xx / timeout / unreachable，4xx 是决定、不重试；最终错误照常交给调用方。 |
