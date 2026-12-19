---
name: guild-server
description: 配置并诊断 Guild Server 远端 guild 链路——guildServer[]、receiver 接收推送、服务端公钥登记、默认 /guild-remote/v1 路径、工作区上报/发现、服务端文件缓存与断线对账。
whenToUse: 首次接入 Guild Server、配置 guildServer[] 或 receiver 接收推送、验证服务和节点链路，或排查认证/路径/离线/文件过期问题。
---

# Guild Server：接入、配置与排错

本页只覆盖 **Guild Server 形态**：节点主动连接 Guild Server（配置写在 `guildServer[]`），
server 生成 `commissionId`、保存委托状态，并通过节点打开的 `/events` SSE 推送任务与报告。
直连 p2p 形态（`remote[]` + `receiver`）见 `guild-p2p` skill；两者可以同时配置，但每条委托
只走一个 `implementation`。工具流转见 `guild-workflow` skill。

委托最终仍落到目标机器上的普通 DSH 会话；权限、工作区、模型和 sandbox 由接收端本机策略决定。

## 配置

```yaml
- id: session-guild
  config:
    auth: ed25519
    receiver:                   # 作为被推送委托的接收端时需要
      enabled: true
      nodeId: winbox
      nodeName: 渲染机
      privateKeyFile: ~/.dsh/session-guild/node-key.pem
      listen: true              # 桌面版必须显式开自有监听
      allowedWorkspaces:
        - id: w-video
          description: 视频渲染工作区
      # path: /guild/v1                 # 只影响 p2p 端点；guildServer 不用
      # paths: { identity: /custom/id } # 同上
    guildServer:
      - id: hub                 # 本机给 server 起的配置名
        name: 社区公会
        url: http://guild.example.com
        path: /guild-remote/v1  # Guild Server API 前缀；默认 /guild-remote/v1
        # 不允许 publicKey / publicKeyFile：server 从不反向调用本节点
```

- `guildServer[]` 只写 `url`（必填）和其他出站网络参数；**不能写 `publicKey` / `publicKeyFile`**。
- server 用**本节点的公钥**（在 server 侧登记）验证本节点发出的签名请求；本节点不需要 server
  公钥，也不调用 server 的 `/identity` 或 `/health`。
- 顶层 `auth` 是**本节点**签名算法：`ed25519`（默认）或 `rsa`；私钥在
  `$DSH_HOME/session-guild/node-key.pem`（0600），公钥来自同目录 `node-key.pub` 或启动日志。
- 请求带 `X-Guild-Node`、`X-Guild-Auth`（`<METHOD>.<path+query>.<bodyhash>.<timestamp>`）、
  `X-Guild-Nonce`（每次请求新生成的高熵 base64url 随机串）和 `X-Guild-Signature`
  （对 `<X-Guild-Node>.<X-Guild-Auth>.<X-Guild-Nonce>` 的签名）；校验 method/path、bodyhash、±5 分钟时间戳与 nonce 合法性，
  验签后按节点记录已用 nonce，时间窗内拒绝重放；缺失或格式非法的 nonce 会被拒绝。
  签名不加密正文，跨不可信网络请加 TLS/VPN。
- 本节点作为**被推送方**时仍需要 `receiver.enabled: true`；只作为发布方调用 server 时，`receiver`
  可以不启用。`receiver.enabled: true` 在只接 Guild Server 推送时**不要求** `remote[]` 里有公钥。
- `receiver.listen`：省略时复用 `ctx.webServer`；桌面宿主自带 web server 只监听 loopback，必须
  显式配置 `listen`（`true` 或 `{ host, port, tls? }`）。headless / 纯 `file://` 宿主没有可用
  监听器，不能当接收端。
- `allowedWorkspaces` 是本机**暴露范围**（决定 server 能看到哪些工作区），条目可为 workspace id
  字符串或 `{ id, description }`；`description` 写在条目下。是否接收由 `guild-receive` skill 的
  「节点 × 工作区」判断。暴露的工作区只有名称与描述，没有路径。
- 上报给 server 的工作区与 `guild_list_workspaces` 的远端行带 `description`（未配置为空串）；
  本地行不带 description（本机可看 README）。

## Guild Server 端点与行为

- 发现：`POST /availableNodes` 返回可达节点与工作区（`id`、`title`、`description`）。
  `guild_list_workspaces` 去掉 server 的节点前缀得到兼容的 `id`，用配置的 `guildServer`
  节点名显示，并把完整路由键保留为 `routingId`。调用方写 `<配置节点 id>/<workspaceId>`，
  同一 server 背后有多个内部节点且同名工作区时写 `<配置节点 id>/<routingId>`
  （如 `S/N1/main`）；未限定且多命中会报错并列出全部候选，不会静默取第一个。
  插件发往 server 时再还原 server 路由键（如 `N1/main`）。
- 发布：`POST /commissions/publish`；响应是统一信封 `{ code, error, traceId, data }`，
  `commissionId` 由 **Guild Server 生成**。请求不带 `protocol` 字段；幂等键是
  origin + 请求内容哈希，同内容重放返回第一次结果并置 `duplicate: true`。
- 接收方每轮 SSE `ready`（含重连）先 `POST /workspaces` 全量上报本机暴露工作区（省略路径，
  带 `id`/`title`/`description`；空数组表示不暴露），再做一次 `POST /commissions` 对账。
- 接收方通过 `GET /events` 接收 `commission.assigned` / `commission.appended` /
  `commission.resumed`；发起方在同一流上收 `commission.reported`。事件里没有发起方的
  `sessionId`，`commissionId` 是唯一标识；插件本地用台账映射 `commissionId → 会话`。
- 报告：接收方通过 `POST /commissions/{commissionId}/report` 上行；发起方收到
  `commission.reported` 后再取报告文件。
- 文件：`guild_report` / `guild_publish_commission` 的附件先 `POST /blobs` 上传到 **Guild Server
  的服务端缓存**；接收方按 `GET /commissions/{commissionId}/blobs/{digest}` 拉取到
  `receiver.tempDir`（默认系统临时目录）再 stage，不在本地建 blob store。服务端缓存负责保留期，
  过期返回 `410 blob-expired`；临时文件由系统或外部脚本清理，插件不回收。
- Guild Server 没有协议 `identity` / `health`，也没有 cancel 端点；与 p2p 一致，`job_kill` 只释放本机回报任务并标记本地记录，不会取消 server 侧或其他节点的 turn。
- 断线期间委托保持 `in_progress` 并附说明，恢复后由推送或对账补齐，**不会自动判失败**。
- 文件限额只读各自本机 `receiver.maxFileBytes` / `maxFilesPerSet` / `maxFileSetBytes`；
  发送端预检、接收端按自己的配置再校验，不做能力探测。

## 验证

1. 先在 server 侧登记本节点公钥，并配置本机 `guildServer[]` 的 `url` / `path`。
2. `guild_list_workspaces` 应能看到 `guildServer[]` 配置的节点及其工作区（每行带 `node`
   引用、`description`，多内部节点时还带 `routingId`）。
3. 用 `guild_publish_commission` 写 `workspace: "<配置节点 id>/<routingId>"`（单节点也可写
   `"<配置节点 id>/<workspaceId>"`）；确认返回的
   `commissionId` 与本地记录一致，收到报告通知后用 `job_output` 读取，必要时 `guild_collect` 补读。
4. 从 server 侧向本节点推一条委托：本节点应在本地创建普通 commissionSession；若日志有
   `commission.assigned` 但没有会话，检查 `receiver.enabled`、`listen` 与 server 侧工作区/节点配置。

## 排错

| 现象 | 多半是 | 处理 |
|---|---|---|
| 401 / 签名被拒 | server 侧未登记本节点公钥，或本节点 `auth`/时钟偏差/私钥权限不对 | 在 server 登记本节点当前公钥；检查 NTP 与 `node-key.pem` |
| 401 缺少/非法 `X-Guild-Nonce` 或重放被拒 | 请求未生成 nonce、中间层删改头，或同一请求被重复发送 | 检查调用方与代理；每次请求（含重试）重新生成 nonce |
| 404 route | `guildServer[].path` 与 server 部署前缀不一致，或 server 版本不支持该端点 | 核对 server API 前缀（默认 `/guild-remote/v1`）与端点版本 |
| `ECONNREFUSED` / 超时 | server 地址不可达、端口/防火墙问题，或 server 未运行 | 本节点只需出站连通；检查 url、端口、TLS 配置 |
| `guild_list_workspaces` 看不到节点 | `POST /availableNodes` 失败，或 server 过滤了节点/group | 检查配置与 server 侧节点状态；可用 `group` 过滤 |
| 委托被 `declined` | 目标节点 `guild-receive` 的范围判断或默认权限不足，或 server 返回节点不可用 | 核对目标节点暴露范围与接收规则 |
| 没有报告通知 | 到 server 的 `/events` 长连接被中间层拦截或断开 | 检查出站 SSE、代理超时；离线保持 `in_progress`，重连后对账 |
| 附件 `410 blob-expired` / 缺失 | 服务端缓存保留期已过，或下载端点返回 404 | 按 server 保留策略重试或缩短延迟；核对 `GET /commissions/{id}/blobs/{digest}` |
| 本地 blob 目录出现文件 | 这是 p2p 节点的委托级存储，不应由 Guild Server 形态创建 | 确认 `remote[]` 未配置或该委托走的是 `guild-server` implementation |

## 限制

- 同一时刻一次发布只选一个 implementation，没有广播、竞价或自动路由切换。
- 无端到端加密；签名只保证身份与完整性，跨不可信网络必须加 TLS/VPN。
- 节点密钥是 1 私钥 + n 公钥，不是 per-pair；私钥泄露需要轮换并更新 server 与所有节点。
- Guild Server 的委托状态与文件缓存由 server 持久化；插件不复制其状态，也不在本地建 blob cache。
- 文件默认只给远端路径与存在性/大小；显式 `files` 才交付字节，文件引用只带一个
  `location: { protocol, extra? }`，协议实现自行拉取和校验。
- Guild Server 没有协议 `/identity`、`/health`、cancel；`kill` 只影响本机回报任务。
