# p2p 模块

`lib/p2p/` 实现 direct plugin↔plugin 实现。commissionClient 调用节点 receiver 的路由完成发现、发布、状态、追加、恢复与取消；接收端提供鉴权路由、幂等账本和 SSE 推送。工具步骤由 `lib/p2p/p2pTool.js` 的 `p2pTool` 聚合命名空间汇总；文件载荷只有一个位置引用，内置的 blob 协议负责把字节放到接收方/发送方存储并由接收方拉取，鉴权、TLS、超时与错误类型等共用能力在 `lib/shared/`。


本目录的工具实现由 `lib/contracts/builtins.js` 注册为内置实现（kind `p2p`），通过 `lib/contracts/` 的统一契约被入口工具分派。

## 文件

| 文件 | 用途 |
|---|---|
| `lib/p2p/p2pTool.js` | 导出 `p2pTool` 聚合命名空间：`p2pTool.append` / `.collect` / `.listCommissions` / `.listWorkspaces` / `.publish` / `.report` / `.resume` / `.transfer`，分别映射到各工具命名空间的成员。 |
| `lib/p2p/peers.js` | 导出 `peers` 命名空间（`peers.createPeers`）：p2p implementation 自己维护的直连节点集（只读 `remote[]`）；查找、鉴权、工作区目标解析、状态/对账与取消。实例挂在该 implementation 上，不出现在 `runtime.peers`。 |
| `lib/p2p/extra.js` | 导出 `p2pExtra` 命名空间（`p2pExtra.compose`）：构造 p2p 实现自己的 `record.extra`（`remote`、`group`、`access`、可选 `runtime`），未定义字段不写入。 |
| `lib/p2p/routes.js` | 导出 `routes` 命名空间：direct 四路由契约（`routes.listWorkspaces` / `routes.publish` / `routes.status` / `routes.reconcile`）以及 append / resume / cancel（`routes.append` / `routes.resume` / `routes.cancel`）；状态读取不带 session 查询参数，append / resume / cancel 的请求体只用 `commissionId`，批量对账的 items 只带 `commissionId`；raw 响应与 legacy protocol 校验也在这里。 |
| `lib/p2p/blob-transfer.js` | 导出 `blobTransfer` 命名空间（`blobTransfer.uploadBlob` / `.downloadBlobToFile`）：直连 receiver 的 `/blobs` 原始字节上传与下载，空 body 签名、SHA-256 校验与流式落盘；只服务直连 blob 协议。 |
| `lib/p2p/ledger.js` | 直接导出 `P2PCommissionLedger` 类，并导出 `ledger` 命名空间（`ledger.defaultLedgerFile`）。直连接收端的 `commissionId → commissionSessionId` 幂等账本（唯一持久化）：只存 id、workspace、权限与请求哈希，7 天 TTL，不存委托正文或凭据。 |
| `lib/p2p/receiver.js` | 导出 `receiver` 命名空间（`receiver.createRemoteControl` / `receiver.mountRemoteControl`）：直连接收端 receiver 路由（鉴权 → 权限 → 操作，SSE）；按 `commissionId` 在幂等账本里解析 commissionSession（旧调用方传入的会话 id 仅作兼容回退）；也向 guild-server 链路暴露 `acceptServerEvent`。 |
| `lib/p2p/tools/list-workspaces.js` | 导出 `listWorkspaces` 命名空间（`listWorkspaces.listP2PWorkspaces`）：通过 `GET /workspaces` 发现，节点只暴露 id/title，不暴露路径；失败的节点从 `nodes` 中省略，不影响其他实现。 |
| `lib/p2p/tools/publish.js` | 导出 `publish` 命名空间（`publish.publishP2PCommission`）：节点创建 commissionSession；本端发送自包含请求，把委托记进本会话日志并登记回报接收端。 |
| `lib/p2p/tools/list-commissions.js` | 导出 `listCommissions` 命名空间（`listCommissions.observeP2PCommission`）：报告 link 状态与最近一次 status 观测；不建立连接、不改变委托状态。 |
| `lib/p2p/tools/collect.js` | 导出 `collect` 命名空间（`collect.refreshP2PCommission`）：读一次 `GET /commissions/{id}`（不带 session 查询参数），用 `applyStatus.applyRemoteStatus` 应用，让断链期间完成的报告与推送的行为一致。 |
| `lib/p2p/tools/append.js` | 导出 `append` 命名空间（`append.appendP2PCommission`）：通过 receiver 路由追加；`in_progress` 只 steering，`completed` 重开下一轮并登记回报接收端。 |
| `lib/p2p/tools/resume.js` | 导出 `resume` 命名空间（`resume.resumeP2PCommission`）：让节点 unarchive 并用原会话唤醒 commissionSession；节点回答是否恢复、是否投递唤醒消息，失败提示进入 `commission.notes`，不打断整批。 |
| `lib/p2p/tools/report.js` | 导出 `report` 命名空间（`report.reportP2PCommission`）：agent 端（`extra.remote.role === "agent"`）把回报写进本会话并经进程内事件总线发布，由 commissionClient 链路或后续对账读取；不向本地 client 投递。completed 回报把处理方生成的正文写进实现扩展 `extra.report = { round, result }`，随 SSE 事件与 status 响应透传。 |
| `lib/p2p/tools/transfer.js` | 导出 `transfer` 命名空间（`transfer.exportP2PFiles`）：出站文件导出，调用 `receiver-blob` 协议在引用文件的请求之前写入节点命名空间，并返回带 protocol/extra 的文件位置引用；本机按自己的 `receiver.maxFile*` 限额预检。 |
