# guild-server 模块

`lib/guild-server/` 实现 Guild Server。Guild Server 从不反向调用本节点，所以这一侧只说 `guild-server` 契约：`POST /availableNodes` 发现、`POST /workspaces` 发布本节点可路由工作区、`POST /commissions/publish` 发布、`POST /commissions` 追加/状态、接收方 `POST /commissions/{commissionId}/report` 回报。统一信封与 Guild Server 生成的 `commissionId` 只在这一层。


本目录的工具实现由 `lib/contracts/builtins.js` 注册为内置实现（kind `server`），通过 `lib/contracts/` 的统一契约被入口工具分派。

## 文件

| 文件 | 用途 |
|---|---|
| `lib/guild-server/client.js` | guild-api v1 客户端：统一信封、availableNodes/publish/commissions/append/resume/report/blob（无 download/cancel）。 |
| `lib/guild-server/upload.js` | 出站文件上传：把已解析的文件源变成 publish/append 载荷携带的元数据（上传本身在 `client.js`）。 |
| `lib/guild-server/tools/list-workspaces.js` | 通过 `POST /availableNodes` 发现：每个 `guildServer[]` 实现问一次，失败实现变成显式错误的 `peers` 行；可达节点返回其工作区与 group 列表。 |
| `lib/guild-server/tools/publish.js` | 发布：server 解析有效 group、commissionSession 与 commissionId 并转发；本端不发送 protocol 字段、不自造 commission id、不带 `guild` 块。 |
| `lib/guild-server/tools/list-commissions.js` | 报告 link/status pass 记录的 archived/running 事实；不改变委托状态，刷新交给 `guild_collect`。 |
| `lib/guild-server/tools/collect.js` | 用 `POST /commissions` 状态路由读一次并 `applyRemoteStatus`；not-found 与暂不可达都变成 note。 |
| `lib/guild-server/tools/append.js` | 轮次语义与 direct 相同；消息与文件走 guild-server append 路由。 |
| `lib/guild-server/tools/resume.js` | 只请求 server 恢复并唤醒 commissionSession；本机没有 commissionSession 可操作。 |
| `lib/guild-server/tools/report.js` | 接收方上行：`POST /commissions/{commissionId}/report` 携带轮次、状态、摘要、产物位置与可选文件描述；字节不放在 JSON 里。 |
