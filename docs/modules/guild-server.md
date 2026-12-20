# guild-server 模块

`lib/guild-server/` 实现 Guild Server。Guild Server 从不反向调用本节点，所以这一侧只说 `guild-server` 契约：`POST /availableNodes` 发现、`POST /workspaces` 发布本节点可路由工作区、`POST /commissions/publish` 发布、`POST /commissions` 追加/状态、接收方 `POST /commissions/{commissionId}/report` 回报。工具步骤由 `lib/guild-server/guildServerTool.js` 的 `guildServerTool` 聚合命名空间汇总；统一信封与 Guild Server 生成的 `commissionId` 只在这一层。


本目录的工具实现由 `lib/contracts/builtins.js` 注册为内置实现（kind `server`），通过 `lib/contracts/` 的统一契约被入口工具分派。

## 文件

| 文件 | 用途 |
|---|---|
| `lib/guild-server/guildServerTool.js` | 导出 `guildServerTool` 聚合命名空间：`guildServerTool.append` / `.collect` / `.listCommissions` / `.listWorkspaces` / `.publish` / `.report` / `.resume`，分别映射到各工具命名空间的成员。 |
| `lib/guild-server/nodes.js` | 导出 `nodes` 命名空间（`nodes.createNodes`）：guild-server implementation 自己维护的节点集（只读 `guildServer[]`）；查找、鉴权、工作区目标解析、批量对账与工作区上报。实例挂在 implementation 的 `nodes` 上，不出现在 `runtime.peers`。 |
| `lib/guild-server/status.js` | 导出 `guildServerStatus` 命名空间：通过 `statusPolicy.define` 实现共享状态策略接口的 guild-server 版本，由 `nodes.statusPolicy` 提供给共享的 `applyRemoteStatus`；在 `pendingFiles` / `pendingFilesRound` 记住报告里的文件位置，可重试的传输错误保持 in_progress 并留待下次对账，永久失败结算完成后清理这些字段；拉取请求携带该节点命名空间。 |
| `lib/guild-server/extra.js` | 导出 `guildServerExtra` 命名空间（`guildServerExtra.compose`）：构造 guild-server 实现自己的 `record.extra`（`remote`、`group`、`access`、可选 `runtime`），未定义字段不写入。 |
| `lib/guild-server/link.js` | 导出 `link` 命名空间（`link.createPeerLink` / `link.createLinkSet`）：Guild Server 的 SSE 链路、断线重连、`ready` 后的工作区上报与对账、链路状态管理；p2p 不使用。 |
| `lib/guild-server/events.js` | 导出 `events` 命名空间（`events.createEventSink`）：Guild Server SSE 事件分发——下行 `commission.assigned` / `appended` / `resumed` / `blob.uploaded` 交给 `acceptServerEvent`，`commission.reported` 交给共用 inbox 的 `applyReported`；事件按顺序串行应用。 |
| `lib/guild-server/client.js` | 导出 `guildServerClient` 命名空间：guild-api v1 客户端（`guildServerClient.listWorkspaces` / `publish` / `registerWorkspaces` / `reconcile` / `append` / `resume` / `report` / `uploadBlob` / `downloadBlob` / `connectEvents`）；统一信封、availableNodes/publish/commissions/append/resume/report/blob（无 download/cancel）。`downloadBlob` 把服务端缓存流式写到调用方指定的临时目标并校验摘要/长度，不在本机创建 blob 缓存。 |
| `lib/guild-server/upload.js` | 导出 `upload` 命名空间（`upload.uploadSources`）：出站文件导出，通过 `guild-server` 协议把已解析的文件源上传到 Guild Server 的 blob 缓存，并返回 publish/append 载荷携带的位置引用（`location.extra.digest`）。 |
| `lib/guild-server/tools/list-workspaces.js` | 导出 `listWorkspaces` 命名空间（`listWorkspaces.listServerWorkspaces`）：通过 `POST /availableNodes` 发现，每个 `guildServer[]` 实现问一次，失败实现从 `nodes` 中省略；可达节点返回其工作区（含可选 `descriptionUpdatedAt`）与 group 列表。workspace 行的 `id` 仍是去掉 server 内节点前缀的 workspace id，同时带 `routingId`（例如 `N1/main`），让同一 server 背后多个内部节点的同名工作区可区分；选定目标写 `<配置节点 id>/<routingId>`，未限定且多命中时解析报错并列出候选。 |
| `lib/guild-server/tools/publish.js` | 导出 `publish` 命名空间（`publish.publishServerCommission`）：发布，server 解析有效 group、commissionSession 与 commissionId 并转发；本端不发送 protocol 字段、不自造 commission id、不带 `guild` 块；请求里的 `sandboxPermission` 只是需求提示，不保存为已授予值。 |
| `lib/guild-server/tools/list-commissions.js` | 导出 `listCommissions` 命名空间（`listCommissions.observeServerCommission`）：报告 link/status pass 记录的 archived/running 事实；不改变委托状态，刷新交给 `guild_collect`。 |
| `lib/guild-server/tools/collect.js` | 导出 `collect` 命名空间（`collect.refreshServerCommission`）：用 `POST /commissions` 批量查询接口只传当前 commissionId 并 `applyStatus.applyRemoteStatus`；not-found 与暂不可达都变成 `commission.notes`。 |
| `lib/guild-server/tools/append.js` | 导出 `append` 命名空间（`append.appendServerCommission`）：轮次语义与 direct 相同，消息与文件走 guild-server append 路由，请求体不带 `commissionSessionId`，结果返回 `{ commission, delivered }`。 |
| `lib/guild-server/tools/resume.js` | 导出 `resume` 命名空间（`resume.resumeServerCommission`）：只请求 server 恢复并唤醒 commissionSession；本机没有 commissionSession 可操作。 |
| `lib/guild-server/tools/report.js` | 导出 `report` 命名空间（`report.reportServerCommission`）：接收方上行 `POST /commissions/{commissionId}/report` 携带 `round`、`reportSeq`、`status`（`ask`/`accepted`/`declined`/`completed`）、摘要；`completed` 可带产物位置与 `guild-server` 文件位置引用，`declined` 可带 `suggestedWorkspace`/`workspaceDescriptionUpdatedAt`。`ask`/`accepted` 不结算、不支持 artifacts/files；远端流程先 `accepted` 才能 `completed`。字节先上传到服务端缓存、不放在 JSON 里，由发起方拉取到临时文件再 stage。发起方展示的报告正文由 Guild Server 直接返回在实现扩展 `extra.report = { round, result }` 中，插件不重新拼装。 |
