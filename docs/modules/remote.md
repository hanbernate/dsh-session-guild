# remote 模块

`lib/remote/` 实现 direct plugin↔plugin 实现。commissionClient 调用对端 receiver 的路由完成发现、发布、状态、追加、恢复与取消；接收端提供鉴权路由、幂等账本和 SSE 推送。文件字节走 blob 上传/下载，鉴权、TLS、超时与错误类型等共用能力在 `lib/shared/`。


本目录的工具实现由 `lib/contracts/builtins.js` 注册为内置实现（kind `remote`），通过 `lib/contracts/` 的统一契约被入口工具分派。

## 文件

| 文件 | 用途 |
|---|---|
| `lib/remote/routes.js` | direct 四路由契约（`GET /workspaces`、`POST /commissions`、`GET /commissions/{id}`、`POST /commissions/status`）以及 append / resume / cancel；raw 响应与 legacy protocol 校验也在这里。 |
| `lib/remote/ledger.js` | 直连接收端的 `commissionId → sessionId` 幂等账本（唯一持久化）：只存 id、workspace、权限与请求哈希，7 天 TTL，不存委托正文或凭据。 |
| `lib/remote/receiver.js` | 直连接收端 receiver 路由（鉴权 → 权限 → 操作，SSE）；也向 guild-server 链路暴露 `acceptServerEvent`。 |
| `lib/remote/tools/list-workspaces.js` | 通过 `GET /workspaces` 发现：对端只暴露 id/title，不暴露路径；失败的 peer 变成带错误的 `peers` 行，不影响其他实现。 |
| `lib/remote/tools/publish.js` | 对端创建 commissionSession；本端发送自包含请求，把委托记进本会话日志并登记回报接收端。 |
| `lib/remote/tools/list-commissions.js` | 报告 link 状态与最近一次 status 观测；不建立连接、不改变委托状态。 |
| `lib/remote/tools/collect.js` | 读一次 `GET /commissions/{id}?sessionId=`，用 `applyRemoteStatus` 应用，让断链期间完成的报告与推送的行为一致。 |
| `lib/remote/tools/append.js` | 通过 receiver 路由追加；`in_progress` 只 steering，`completed` 重开下一轮并登记回报接收端。 |
| `lib/remote/tools/resume.js` | 让对端 unarchive 并用原会话唤醒 commissionSession；对端回答是否恢复、是否投递唤醒消息，失败变成 per-commission note。 |
| `lib/remote/tools/report.js` | agent 端（`remote.role === "agent"`）把回报写进本会话并经进程内事件总线发布，由 commissionClient 链路或后续对账读取；不向本地 client 投递。 |
| `lib/remote/tools/transfer.js` | 出站文件上传：在引用文件的请求之前把字节上传到对端命名空间；本机按自己的 `receiver.maxFile*` 限额预检。 |
