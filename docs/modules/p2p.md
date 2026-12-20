# p2p 模块

`lib/p2p/` 实现 direct plugin↔plugin 实现。commissionClient 调用节点 receiver 的路由完成发现、发布、状态、追加、恢复与取消；接收端提供鉴权路由、幂等账本和直连专用的委托级 blob 存储。p2p 不使用 SSE，调用端由 `lib/p2p/poller.js` 按 `pollIntervalMs` 轮询状态。工具步骤由 `lib/p2p/p2pTool.js` 的 `p2pTool` 聚合命名空间汇总；文件载荷只有一个位置引用，内置的 blob 协议负责把字节放到接收方/发送方存储并由接收方拉取，鉴权、TLS、超时与错误类型等共用能力在 `lib/shared/`。


本目录的工具实现由 `lib/contracts/builtins.js` 注册为内置实现（kind `p2p`），通过 `lib/contracts/` 的统一契约被入口工具分派。

## 文件

| 文件 | 用途 |
|---|---|
| `lib/p2p/p2pTool.js` | 导出 `p2pTool` 聚合命名空间：`p2pTool.append` / `.collect` / `.listCommissions` / `.listWorkspaces` / `.publish` / `.report` / `.resume` / `.transfer`，分别映射到各工具命名空间的成员。 |
| `lib/p2p/peers.js` | 导出 `peers` 命名空间（`peers.createPeers`）：p2p implementation 自己维护的直连节点集（只读 `remote[]`）；查找、鉴权、工作区目标解析与批量对账。实例挂在该 implementation 上，不出现在 `runtime.peers`。 |
| `lib/p2p/status.js` | 导出 `p2pStatus` 命名空间：通过 `statusPolicy.define` 实现共享状态策略接口的 p2p 版本，挂在 p2p 节点集的 `statusPolicy` 上，由共享节点目录经 `statusPolicyOf(node)` 提供给 `applyRemoteStatus`；p2p 不保留待拉取描述符，可重试错误原样抛出，永久错误由共享流程带 note 结算。 |
| `lib/p2p/poller.js` | 导出 `poller` 命名空间（`poller.createPoller`）：p2p 专属的状态轮询调度（`start` / `close` / `ensure` / `stateOf`），按 `pollIntervalMs` 触发 `inbox.reconcile`；没有 SSE。 |
| `lib/p2p/extra.js` | 导出 `p2pExtra` 命名空间（`p2pExtra.compose`）：构造 p2p 实现自己的 `record.extra`（`remote`、`group`、`access`、可选 `runtime`），未定义字段不写入。 |
| `lib/p2p/routes.js` | 导出 `routes` 命名空间：`routes.listWorkspaces` / `routes.publish` / `routes.reconcile` 以及 append / resume（`routes.append` / `routes.resume`）；批量查询 body 的 `commissionIds` 只带 id，append / resume 的请求体只用 `commissionId`；响应形状由这里返回。 |
| `lib/p2p/blobs.js` | 导出 `blobs` 命名空间（`blobs.defaultBlobDir` / `blobs.createBlobStore`）：直连 p2p 专用的内容寻址文件存储，按 `commissionId` 归属（`$DSH_HOME/session-guild/blobs/<commissionId>/<sha256>`）；持久保存，无 TTL、无 `prune`、无插件清理；local 与 guild-server 不使用它。 |
| `lib/p2p/endpoints.js` | 导出 `endpoints` 命名空间：直连 p2p 的默认端点路径（`/guild/v1` 前缀）、按端点覆盖与模板校验、`clientRoute` 填参、`match` 路径匹配与 `routeRegistrations`（静态端点 exact、带参数端点 prefix）。 |
| `lib/p2p/blob-transfer.js` | 导出 `blobTransfer` 命名空间（`blobTransfer.uploadBlob` / `.downloadBlobToFile`）：直连 receiver 的 `POST/GET /commissions/{commissionId}/blobs[/{digest}]` 原始字节上传与下载，空 body 签名、SHA-256 校验与流式落盘；只服务直连 blob 协议。下载目标由配置的临时目录（默认系统临时目录）提供，插件不回收临时文件。 |
| `lib/p2p/ledger.js` | 直接导出 `P2PCommissionLedger` 类，并导出 `ledger` 命名空间（`ledger.defaultLedgerFile`）。直连接收端的 `commissionId → commissionSessionId` 幂等账本（唯一持久化）：只存 id、workspace、权限与请求哈希，7 天 TTL，不存委托正文或凭据。 |
| `lib/p2p/receiver.js` | 导出 `receiver` 命名空间（`receiver.createRemoteControl` / `receiver.mountRemoteControl`）：直连接收端 receiver 路由（鉴权 → 权限 → 操作，无 SSE）；每个端点有独立 handler，`route()` 只做路径匹配、`identity`/`health` 公开边界、其余端点统一鉴权与 body 读取；按 `commissionId` 在幂等账本里解析 commissionSession（旧调用方传入的会话 id 仅作兼容回退）；也向 guild-server 链路暴露 `acceptServerEvent`。 |
| `lib/p2p/tools/list-workspaces.js` | 导出 `listWorkspaces` 命名空间（`listWorkspaces.listP2PWorkspaces`）：通过 `GET /workspaces` 发现，节点暴露 id/title/description/可选 `descriptionUpdatedAt`，不暴露路径；失败的节点从 `nodes` 中省略，不影响其他实现。 |
| `lib/p2p/tools/publish.js` | 导出 `publish` 命名空间（`publish.publishP2PCommission`）：节点创建 commissionSession；本端发送自包含请求，把委托记进本会话日志并登记回报接收端。 |
| `lib/p2p/tools/list-commissions.js` | 导出 `listCommissions` 命名空间（`listCommissions.observeP2PCommission`）：报告 poll 状态与最近一次 status 观测；不建立连接、不改变委托状态。 |
| `lib/p2p/tools/collect.js` | 导出 `collect` 命名空间（`collect.refreshP2PCommission`）：通过批量查询 `POST /commissions/status` 只传当前 commissionId，拿回该委托的全部内容并用 `applyStatus.applyRemoteStatus` 应用。 |
| `lib/p2p/tools/append.js` | 导出 `append` 命名空间（`append.appendP2PCommission`）：通过 receiver 路由追加；`in_progress` 只 steering，`completed` 重开下一轮并登记回报接收端。 |
| `lib/p2p/tools/resume.js` | 导出 `resume` 命名空间（`resume.resumeP2PCommission`）：让节点 unarchive 并用原会话唤醒 commissionSession；节点回答是否恢复、是否投递唤醒消息，失败提示进入 `commission.notes`，不打断整批。 |
| `lib/p2p/tools/report.js` | 导出 `report` 命名空间（`report.reportP2PCommission`）：agent 端（`extra.remote.role === "agent"`）把 `ask`/`accepted`/`declined`/`completed` 写进本会话，由 commissionClient 轮询状态或后续对账读取；不向本地 client 投递。远端流程先 `accepted` 才能 `completed`；`ask`/`accepted` 不结算，`reportSeq` 单调递增；`declined` 可带 `suggestedWorkspace`/`workspaceDescriptionUpdatedAt`。completed 回报把处理方生成的正文写进实现扩展 `extra.report = { round, result }`，随 status 响应透传。 |
| `lib/p2p/tools/transfer.js` | 导出 `transfer` 命名空间（`transfer.exportP2PFiles`）：出站文件导出，调用 `receiver-blob` 协议在引用文件的请求之前写入接收方该委托的 blob 存储，并返回带 protocol/extra 的文件位置引用；本机按自己的 `receiver.maxFile*` 限额预检。 |
