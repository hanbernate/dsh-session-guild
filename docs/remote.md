# 跨机委托（Remote Guild）

本页说明如何让一台 DSH 把委托发布到**另一台机器上的 DSH**，以及未来的独立“公会服务”
如何复用同一套协议。核心原则只有一句：

> 远端新建的仍然是**普通 DSH 会话**，出现在那台机器的侧栏里，人可以打开、插话、改权限；
> 插件只负责把需求送过去、把报告收回来，不另起一套会话体系。

## 1. 两种部署形态

```
形态 A：对等节点（本期）

  发起端 DSH ── 出站 HTTP + SSE ──▶ 远端 DSH
  本地会话                         普通受托会话（远端侧栏可见）
       ▲                                  │
       └────── quest.reported / 对账 ──────┘

形态 B：公会服务（未来）

  发起端 DSH ──▶ 公会服务（节点注册 / 中继 / 离线队列 / 价格与评价）◀── 多个 DSH 节点
```

两种形态共用同一组内部接口：

```js
GuildEndpoint {
  describe()                 // nodeId、nodeName、协议版本、能力
  listWorkspaces()
  publish(quest)
  status(questRef)
  events()                   // 常驻推送流
  append(questRef, message)
  resume(questRef)
  cancel(questRef)
}
```

- 本期实现 `DirectEndpoint`：打在对端 `ctx.webServer` 上的一条控制路由；桌面版对端则用插件自己的 `control.listen` 监听器（见 2.4）。
- 未来实现 `ServiceEndpoint`：节点主动外连服务并注册；服务负责中继、发现、离线暂存。
  工具层不感知两者差异。
- 鉴权与权限判定已经从传输里剥离（见第 4 节），因此接入 DSH 0.2.3 的远程鉴权时只需
  新增一个 `AuthProvider`，不改工具、HTTP 路由和记录模型。

## 2. 配置

### 2.1 发起端：`peers`

```yaml
- id: session-guild
  config:
    defaultPermissionPreset: read-only
    peers:
      - id: winbox                       # 必填；用于 workspace ref 前缀
        name: 渲染机                      # 显示名
        url: http://192.168.1.20:3080    # 远端 Web 根地址（http/https）
        token: !!js process.env.GUILD_TOKEN_WINBOX
        timeoutMs: 15000                 # 单次请求超时
        connectTimeoutMs: 10000          # SSE 建连超时
        idleTimeoutMs: 60000             # SSE 无数据多久重连
        reconnectMinMs: 1000             # 重连退避下限
        reconnectMaxMs: 30000            # 重连退避上限
        autoConnect: true                # 启动时即建立事件流
        caFile: /etc/dsh/peer-ca.pem     # 可选：自签证书
        insecure: false                  # 仅调试；true 会关闭 TLS 校验并告警
```

可以有**任意多个** peer；一次发布只选一个目标。远端地址不带结尾 `/`，`path` 默认
`/guild-remote/v1`。

### 2.2 接收端：`control`

```yaml
- id: session-guild
  config:
    defaultPermissionPreset: read-only
    control:
      enabled: true
      token: !!js process.env.GUILD_TOKEN_WINBOX   # 共享 token；与发起端 peer.token 一致
      # 或按 peer 发 token（可归属、可单独吊销）：
      # peers:
      #   - id: linux-box
      #     name: 开发机
      #     token: !!js process.env.GUILD_TOKEN_LINUX
      nodeId: winbox                   # 默认 os.hostname()
      nodeName: 渲染机
      path: /guild-remote/v1
      # 桌面版/需要独立端口时：插件自己开一个 LAN 端口
      # listen: true                 # 自动选非 loopback IPv4，端口 3080
      # listen: { port: 3099 }       # 自动 host，指定端口
      # listen:                       # 两者都指定
      #   host: 192.168.1.20
      #   port: 3080
      #   tls: { certFile: C:/dsh/cert.pem, keyFile: C:/dsh/key.pem }
      allowedPermissions: [read-only, workspace-write]  # 可选权限上限
      allowedWorkspaces: [w-video]                       # 可选工作区白名单
      maxBodyBytes: 1048576
      maxArtifacts: 50
      ledgerTtlMs: 604800000           # 幂等账本保留 7 天
      # ledgerFile: /var/lib/dsh/remote-quests.json
```

### 2.3 只配一边

发起端 A 只配 `peers: [B]`、B 只配 `control.token`，A→B 就能工作：

- B 只校验 token，不需要知道 A 的地址；
- A 在 publish 请求里自报 `initiator.nodeId/nodeName`，B 用它做展示与审计；
- 报告走 **A 主动打开的 SSE 连接**回到 A，所以 B 永远不需要连回 A。

反向 B→A 需要 B 再配 A（`peers: [A]`）。这是有意的：不做 TOFU、不做隐式互信、不做
`guild_pair` 工具。配对/信任就是配置；第一次 publish 即验证联通性。

### 2.3.1 两个地址别混淆

| 配置 | 含义 | 示例 |
|---|---|---|
| `control.listen.host` / `port` | **本机监听地址**：别人连你时用的 IP/端口 | `192.168.1.20:3080` |
| `peers[].url` | **你要连的远端地址**：对方的监听地址 | `http://192.168.1.10:3080` |

桌面端先发委托时，`peers[].url` 写 Hub 的 `control.listen` 地址；Hub 回程委托时，
`peers[].url` 写桌面端的 `control.listen` 地址。两边各自只写“对方”的 IP/端口。

### 2.4 桌面版：`control.listen`

桌面版宿主**有** `ctx.webServer`，但它被 Electron 绑在 `127.0.0.1:0`（随机端口），只服务自己的窗口，
外部不可达。桌面版要作为接收端时，配置一个插件自己的监听器：

```yaml
- id: session-guild
  config:
    control:
      enabled: true
      token: !!js process.env.GUILD_TOKEN_WINBOX
      nodeId: winbox
      nodeName: 渲染机
      listen: true           # 或 { host: 192.168.1.20, port: 3080 }
                             # 省略 host 时自动选非 loopback IPv4；
                             # 省略 port 时用 DSH 默认 3080
```

选择规则（代码里显式判断）：

- 配了 `control.listen`（`true`、`{}` 或对象）→ **新开**一个插件专属 HTTP(S) 监听器，
  不注册到宿主的 `webServer`；
- 没配 `control.listen` → 复用 `ctx.webServer`（`dsh web` 的常规情况）；
- 两者都没有 → 记录“control 不可用”并禁用接收端。

`listen.host` 为什么存在：它决定监听**哪块网卡**。不写时插件自动选第一个非
loopback IPv4（优先 192.168/10/172.16-31），启动日志会打印最终地址；多网卡/多 VPN
时用 `host` 明确指定。`listen.port` 不写时用 **DSH 默认端口 3080**；如果 3080 被本机
别的进程占用，设一个别的端口。

监听器的生命周期与桌面 app 一致：app 启动时开始监听，app 退出/插件卸载时关闭。端口、防火墙、
自启动见第 11 节。桌面 app 仍然照常提供它自己的 GUI；这个监听器只暴露 guild 控制路由，不暴露 GUI API。

### 2.5 配对：桌面端先发一条委托

两边都配好监听和 peer 后，用桌面端先发一条委托来验证/建立配对：

```
桌面端（winbox）                                   Hub（我们）
control.listen: true                              control.listen: true
peers: [{ id: hub, url: http://<我们>:3080, token }]   peers: [{ id: winbox, url: http://<桌面>:3080, token }]

  桌面端 agent 调 guild_publish_quest
  workspace: "hub/<workspaceId>"  ───────────────▶  Hub 收到，建普通会话
                                                    （我们这边侧栏可见）
  ◀──── 我们再用 guild_publish_quest ───────────────
        workspace: "winbox/<workspaceId>"
```

- 这是一条**普通委托**，不是 `guild_pair` 工具；配对就是“两边配置 + 第一封委托验证联通”。
- 桌面端先发，证明桌面→Hub 通；Hub 再发一封回去，证明 Hub→桌面通。两边都收到过对方的
  委托，配对完成。
- Hub 需要知道桌面端的 `url`（`http://<桌面IP>:<端口>`）和 token；如果还没配，先把桌面端
  的 `control.listen` 地址和 token 加进 Hub 的 `peers`，再发回程委托。
- 两边端口默认都是 3080，但地址不同（各自 LAN IP），不冲突；如果同一台机器跑两个实例，
  用不同端口。

如果希望“桌面端第一封委托自动把桌面端 endpoint 注册进 Hub 的 peers”，需要额外做一个
配对请求/审批（携带 endpoint 与配对 token，Hub 本地确认后才信任）。当前版本没有自动
注册；这属于安全敏感的扩展，等你确认要不要做。

### 2.6 热加载

DSH 的 `dsh.profile.patchReload: "live"` 会在 `cordis.patch.yml` 变更后重载插件行，
新配置随下一次工具调用生效，无需重启进程。profile 未开 live reload 时重启生效。

## 3. 会话、标题与权限

远端收到 publish 后：

1. 校验协议版本、`questId`、workspace、权限上限与 body 大小；
2. 用 `sessionController.create({ workspaceId })` 创建**普通会话**；
3. 写入发起端请求的权限（经接收端目录与上限核定）；
4. 重命名为 `📜 <title> (from <来源>)`；
5. 把需求、回报纪律、远端执行规则和 `guild.quest` 块投递进去；
6. 把 `questId → sessionId` 写入幂等账本后返回。

会话立刻出现在远端的侧栏里，人可以直接打开、插话或修改权限。插件不会在远端另建
隐藏会话，也不会复制一套消息总线。

### 权限边界

| 场景 | 结果 |
|---|---|
| 发起端显式 `permission` | 远端在自己的 `permissionPresets.catalog()` 中校验；未知 → 400 |
| 发起端省略 `permission` | 用**远端**的 `defaultPermissionPreset`；远端配置为 `null` 时回落 `read-only` |
| 发起端会话权限 | **永不继承**；远端没有调用方会话可读，也不会读发起端的权限 |
| `allowedPermissions` | 远端硬上限；超出 → 403 |
| 远端 sandbox / approval | 仍然生效；发起端权限不能绕过接收端本机策略 |

### 接收规则用 skill 表达

远端受托会话被要求先加载 `guild-receive` skill（安装在该机器的 skills 目录）。skill
里写清楚：接哪些 workspace、哪些能力、权限上限、拒收条件、如何报价（未来）。例子：

```markdown
---
name: guild-receive
description: Acceptance rules for remote guild quests arriving on this machine.
---
- 只接 remote-e2e 工作区、且只需要本机现有工具就能完成的任务。
- 需要 GPU / 大模型 / 没有的工具时拒收。
- 接受后完成工作，调用 guild_report(outcome=completed, artifacts=[...])。
- 拒收时调用 guild_report(outcome=declined, summary=具体原因)。
```

**没有 `guild_accept_quest` / `guild_decline_quest`。** 接收侧和发起侧使用同一套工具；
“是否接收”由受托会话按 skill 判断，“拒绝”只是 `guild_report` 的另一种 outcome。

## 4. 鉴权与权限契约（独立于传输）

```
lib/remote/contracts.js   GuildPrincipal / PermissionRequest / PermissionDecision / AuthProvider / PermissionPolicy
lib/remote/auth.js        StaticTokenAuth（共享 token 或每 peer token）
lib/remote/policy.js      RemoteCatalogPolicy（远端目录 + 上限 + 默认权限）
```

控制路由只做三段：`authn → policy → operation`。

### AuthProvider

```js
{
  name,
  async authenticate(request) -> { principal } | { code, reason },
  async issue(principal, ttlMs) -> { credential, expiresAt },   // 可选
  async revoke(principalId)                                    // 可选
}
```

`StaticTokenAuth` 用 `Authorization: Bearer <token>`，常量时间比较：

- 配了 `control.peers[].token`：token 映射到具体 principal，可按 peer 归属与吊销；
- 只配 `control.token`：所有持有者共用一个 `shared` principal；发起端自报的 nodeId/name
  只用于展示，不作为身份凭证。

### PermissionPolicy

```js
{
  name,
  async evaluate({ principal, action, resource, requestedPermission }) -> PermissionDecision,
  async catalog() -> [{ value, name, sandbox }]
}
```

`RemoteCatalogPolicy` 负责：远端权限目录校验、默认权限、`allowedPermissions` 上限、
`allowedWorkspaces` 白名单。它与 HTTP、token 完全解耦，可单独测试。

### 接入 DSH 0.2.3 的远程鉴权

0.2.3 的远程资料到位后：

1. 新增 `DshRemoteAuth`（或服务签发的 `ServiceAuth`）实现 `AuthProvider`；
2. 它产出的 `GuildPrincipal` 继续交给同一个 `RemoteCatalogPolicy`（或服务的
   `ServicePermissionPolicy`）；
3. 配置切 `control.auth: dsh-remote` 即可，工具与协议不变。

在资料缺失期间，`control.auth` 只接受 `static`；配其他值会明确报“尚未实现”并禁用
控制路由，不会静默降级。

## 5. HTTP 协议（版本 1）

前缀默认 `/guild-remote/v1`，所有响应 `application/json`，错误形如：

```json
{ "ok": false, "code": "unauthorized", "error": "token rejected", "protocol": 1 }
```

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/health` | 节点身份、协议版本、能力 |
| GET | `/workspaces` | 接收端的工作区（受白名单过滤） |
| POST | `/quests` | 发布委托；幂等 |
| GET | `/quests/{questId}?sessionId=` | 查询状态/报告 |
| POST | `/quests/status` | 批量对账（`{quests:[{questId,sessionId,round}]}`） |
| GET | `/events` | SSE 推送：`ready`、`quest.reported` |
| POST | `/quests/{questId}/append` | 追加/开下一轮 |
| POST | `/quests/{questId}/resume` | 唤醒/取消归档 |
| POST | `/quests/{questId}/cancel` | 取消当前 turn |

发布请求：

```json
{
  "protocol": 1,
  "questId": "q-1a2b3c4d",
  "workspace": "w-video",
  "title": "渲染预告片",
  "quest": "……",
  "mode": "review",
  "permission": "workspace-write",
  "selection": { "provider": "opencode-go", "model": "deepseek-v4.1-flash" },
  "client": { "sessionId": "session-…", "title": "主会话" },
  "initiator": { "nodeId": "linux-box", "nodeName": "开发机" }
}
```

`questId` 由发起端生成，远端据此做幂等：相同内容重复提交返回原会话（`duplicate: true`），
内容不同返回 `409 conflict`。幂等账本位于 `$DSH_HOME/session-guild/remote-quests.json`
（0600），只存 id、workspace、权限、请求哈希，不存委托正文与 token。

错误码：`unreachable` / `timeout` / `unauthorized` / `not-found` / `conflict` / `request` /
`server` / `protocol` / `not-configured`。

## 6. 推送，而不是轮询

发起端为每个 peer 维护一条 SSE 长连接：

```
GET /guild-remote/v1/events
Authorization: Bearer …
Accept: text/event-stream

event: ready
data: {"protocol":1,"node":{"id":"winbox","name":"渲染机"}}

event: quest.reported
data: {"type":"quest.reported","questId":"q-…","round":1,"status":"completed","summary":"…","artifacts":[…]}
```

- 远端 `guild_report` 在**同一进程内**把事件发给该连接；正常路径没有轮询。
- 连接断开后退避重连；**每次 `ready` 做一次批量对账**（`POST /quests/status`），补上
  断线期间漏掉的事件，然后继续等推送。
- `guild_collect` 仍可随时强制一次单条对账，用于用户主动查询、重启恢复或链路异常。
- **离线不自动判失败**：断开期间委托保持 `in_progress`，记录只带一条“远端离线/重连中”
  的可见 note；远端恢复并完成后，推送或对账会把状态置为 `completed` 并结算回报任务。
  只有鉴权失败、协议不兼容、peer/workspace 配置错误才终态失败。
- `job_kill` 取消委托时会通过 `POST /cancel` 尽力停止远端当前 turn；远端不可达时本地
  仍完成取消，并在 note 里说明。

## 7. 报告与产物

`guild_report` 仍是同一个工具，接收侧没有专用版本。新增两个可选参数：

```json
{
  "summary": "渲染完成",
  "outcome": "completed",
  "artifacts": [
    { "path": "D:\\work\\out\\trailer.mp4", "description": "成片 1080p" },
    { "path": "D:\\work\\out\\cover.png", "description": "封面" }
  ]
}
```

- `outcome`：`completed`（默认）或 `declined`；拒绝时 `summary` 即原因。
- `artifacts`：在**产出机器**上 `stat`，记录 `exists/bytes/isDirectory`；路径不存在也
  不阻断回报，但会标 `exists:false`。
- 文件不跨机传输；发起端的 job 结果和 `guild_collect` 只拿到**远端路径 + 存在性/大小**，
  并明确标注“远端机器上的路径，文件未跨机传输”。
- 本地委托同样支持 `outcome` / `artifacts`，行为对称。

## 8. 工具对应：两端一致，没有接收侧专用工具

| 工具 | 两端一致 | 远端化方式 |
|---|---|---|
| `guild_list_workspaces` | 是 | 内部 `listWorkspaces`；本地 + peer 并列，远端项带 `peer`/`peerName`/`ref` |
| `guild_publish_quest` | 是 | 内部 `GuildEndpoint.publish`；`workspace` 可写 `peerId/workspaceId` |
| `guild_list_quests` | 是 | 本地记录 + 推送/对账更新；远端项显示 peer 与链路状态 |
| `guild_collect` | 是 | 推送已到位读缓存；断线/重启做一次对账 |
| `guild_append` | 是 | endpoint `append`；远端按同一套轮次语义开下一轮 |
| `guild_resume` | 是 | endpoint `resume`；远端负责取消归档/唤醒 |
| `guild_report` | 是 | 在受托机器执行；新增 `outcome`/`artifacts`，不新增工具 |

没有 `guild_accept_quest`、`guild_decline_quest`、`guild_pair`，也没有“接收侧工具集”。
接收判断是 skill；配对是配置；拒绝是 `guild_report` 的一种 outcome。

## 9. 安全说明

### 凭据存放

- 推荐 `token: !!js process.env.GUILD_TOKEN_…`，避免明文写进 profile。
- 若写进 `cordis.patch.yml`，确保文件权限 0600，并纳入密钥轮换。
- 每 peer 独立 token（`control.peers`）可单独吊销；共享 token 适合家庭/LAN。

### 传输加密

- 复用 `ctx.webServer` 时，给 web server 配 `tls`（`certFile`/`keyFile`）即 HTTPS；
  用 `control.listen` 时，把证书放在 `control.listen.tls`（同样 `certFile`/`keyFile`）。
  发起端 `url` 写 `https://`，自签证书用 `peer.caFile`。
- 未配 TLS 时是明文 HTTP：token、委托正文、报告都可被同网段嗅探。**只应在受信
  LAN/VPN 使用，或走 `ssh -L` / 反向代理 HTTPS。**
- `insecure: true` 仅用于调试，配置会记录一条告警。

### 远端被冒用发布

- 控制路由要求 Bearer token；未配置 token 时路由不注册（fail closed）。
- 共享 token 下无法区分持有者；需要审计/追责时用每 peer token 或未来的服务签发凭据。
- 幂等账本防止重复发布产生重复会话；内容不同的同 id 请求直接 409。
- 权限上限、workspace 白名单、远端 sandbox/approval 策略共同限制影响面。
- 控制路由不依赖浏览器登录 cookie；如果前面加了反向代理鉴权，需要放行
  `control.path` 前缀，或让反代直接校验 Bearer。

## 10. 网络条件与降级

| 场景 | 是否可用 | 说明 |
|---|---|---|
| 同一 LAN | ✅ | 远端 `--host` 绑内网地址，发起端直连 |
| 发起端在 NAT 后、远端可达 | ✅ | 发起端只做出站连接 |
| 远端在 NAT 后、无端口转发 | ❌ 直连 | 需要 Tailscale/WireGuard/`ssh -L` 或未来的公会中继 |
| 两边都在 NAT 后 | ❌ 直连 / ✅ 隧道 | 公会服务的中继是长期解法 |
| 公网 | ✅ | 必须 HTTPS + 强 token；建议反代加 IP 白名单 |

降级行为：

- 发现：单 peer 失败只标 `peers[].ok=false` 和明确错误，不影响本地/其他 peer。
- 发布：默认 15s 超时；失败直接抛错，不创建本地记录/任务。
- 中途失联：保持 `in_progress`，重连后对账；不自动失败。
- 鉴权/协议/配置错误：立即终态并给出可操作错误。

## 11. 生命周期、端口与自启动

- `dsh web` 形态：控制路由挂在它已有的 `ctx.webServer` 上，随进程启动/退出，**端口就是
  Web GUI 端口**。
- 桌面版形态：配 `control.listen` 后插件自己开固定端口；监听器随桌面 app 启动/退出。
  桌面 app 保持运行即可，不需要额外进程。
- 两者都没有（headless/纯 `file://`）：插件记录“control 不可用”并禁用接收端，不会假装可用。
- Windows 自启动（任选）：
  - `dsh web`：任务计划程序登录时运行 `dsh web --no-open --host <LAN IP> --port 3080`；
  - 桌面版：把桌面 app 加入启动项（或任务计划程序启动桌面 app），`control.listen` 随 app 启动；
  - NSSM 注册为服务只适用于 `dsh web`（桌面 app 是 GUI，不适合做服务）。
- Linux：systemd user unit，`ExecStart=/usr/local/bin/dsh web --no-open --port 3080`，
  `Restart=on-failure`。
- 健康检查：`GET {path}/health` + Bearer token。

## 12. 限制与未实现

- **文件不跨机传输**：报告只带远端路径与存在性/大小。
- **一次发布一个目标**：peer 可以很多，但广播/竞价/首个接受者属于未来的公会服务。
- **对等直连需要可达性**：双向 NAT 需要隧道或服务中继。
- **接收端需要 `ctx.webServer` 或 `control.listen`**：`dsh web` 可复用 web server；桌面版必须配 `control.listen`（其自带 web server 只在 loopback）；两者都没有的 headless/纯 `file://` 不能作为接收端。
- **发起端需要 `sessionController`**：只有发现工具在没有 Session 服务的宿主上可用；
  headless profile 默认不挂载该服务，不能作为发起端（见 E2E 记录）。
- **DSH 0.2.3 远程鉴权适配未实现**：当前只实现 `StaticTokenAuth`；`DshRemoteAuth`
  的插槽与契约已独立（`control.auth`）。
- **公会服务/价格/评价未实现**：插件只预留 `capabilities/requirements/reward` 的扩展
  位置；中继、撮合、托管、评价属于服务侧。
- **SSE 使用 Bearer 头**：浏览器原生 `EventSource` 不能带头，本插件的链路是 Node 端
  发起；未来 Web 客户端可改用服务端签发的短期查询凭据或 WebSocket。
- **共享 token 不提供 peer 级身份**：需要归属/吊销时用 `control.peers`。

## 13. 双实例端到端记录（2026-12-12）

### 环境

- DSH `0.2.2-rc.5`（`/home/liumenghan/deepseek-harness-test` 的独立 checkout）。
- 两个完全隔离的 `DSH_HOME`：
  - 远端 `win`：`web` profile，端口 **3181**，`control.enabled=true`，节点 `win/渲染机`；
  - 发起端：`web` profile，端口 **3182**，`peers: [win]`。
- 两端都使用临时工作目录，插件以 `link` 指向本仓库 `master`。
- 远端安装了一个临时 `guild-receive` skill：
  “只接 `remote-e2e` 工作区、只用本机现有工具、完成后用 `guild_report` 带 artifacts”。
- 远端模型：`opencode-go/deepseek-v4.1-flash`（本机现有 provider 凭据，未写入任何文件）。
- 发起端为了不依赖模型，用一个临时 driver 插件创建普通会话并直接调用真实的
  `guild_publish_quest` / `guild_collect` 工具；远端受托会话由**真实模型**执行。
  验证的是同一条工具/HTTP/会话/报告路径；driver 与临时 home 在记录完成后删除。

### 步骤与结果

1. 远端启动后探测控制路由：

   ```bash
   curl -H 'Authorization: Bearer <token>' http://127.0.0.1:3181/guild-remote/v1/health
   # {"ok":true,"protocol":1,"node":{"id":"win","name":"渲染机"},...}
   ```

2. 发起端 driver 创建会话 `session-779a6ad0-ccc2-412c-b528-24a7c9d324b6`，调用
   `guild_publish_quest`：

   ```json
   {
     "questId": "q-13cf2053",
     "sessionId": "session-05511fed-db31-4cf3-856a-a9a28ef94196",
     "workspace": "remote-e2e",
     "path": "…/remote-workdir",
     "permission": "workspace-write",
     "mode": "unattended",
     "status": "in_progress",
     "peer": "win",
     "peerName": "渲染机",
     "jobId": "guild-quest-c0b454e794924bc6"
   }
   ```

3. 远端新建会话的标题为：

   ```
   📜 远端E2E (from 另一台机器)
   ```

   它作为普通会话出现在远端的会话存储和侧栏中（`<DSH_HOME>/sessions/.../session-05511fed-...`）。

4. 远端模型加载 `guild-receive` skill，在工作区根目录写出 19 字节的
   `guild-e2e-report.txt`（内容 `guild remote e2e ok`），并调用 `guild_report`：

   ```json
   {
     "status": "completed",
     "round": 1,
     "outcome": "completed",
     "summary": "Accepted the quest under guild-receive rules … Created guild-e2e-report.txt … (19 bytes, verified byte-exactly) …",
     "artifacts": [{
       "path": "…/remote-workdir/guild-e2e-report.txt",
       "description": "Text file containing exactly \"guild remote e2e ok\"",
       "exists": true,
       "bytes": 19,
       "isDirectory": false
     }]
   }
   ```

5. 发起端 `guild_collect`（推送/对账后）返回：

   ```json
   {
     "questId": "q-13cf2053",
     "status": "completed",
     "peer": "win",
     "peerName": "渲染机",
     "round": 1,
     "outcome": "completed",
     "summary": "Accepted the quest under guild-receive rules …",
     "artifacts": [{ "path": "…/guild-e2e-report.txt", "exists": true, "bytes": 19 }]
   }
   ```

   从发布 `06:12:18Z` 到回收 `06:12:41Z`，全程无人工干预；委托状态从 `in_progress`
   变为 `completed`，产物路径与大小正确，文件没有跨机复制。

6. 远端状态接口独立复核：

   ```json
   {
     "ok": true,
     "protocol": 1,
     "questId": "q-13cf2053",
     "sessionId": "session-05511fed-db31-4cf3-856a-a9a28ef94196",
     "status": "completed",
     "round": 1,
     "title": "📜 远端E2E (from 另一台机器)",
     "archived": false,
     "running": false,
     "active": true
   }
   ```

本记录使用的是 `dsh web` 复用 `ctx.webServer` 的形态；桌面版 `control.listen` 的
“新开监听器、不注册到宿主 webServer”路径由 15 项跨机集成用例覆盖（`node --test`），
尚未在真实 Electron 桌面 app 上重跑。

结论：控制路由、鉴权、远端普通会话创建、标题、权限写入、模型执行、`guild_report`
（含 artifacts）、状态查询与发起端回收在真实双实例上全部跑通。临时 `DSH_HOME`、
driver 与隔离工作目录在记录完成后删除；本页保留的是结论与可复现步骤，不依赖临时路径。

该记录在 0.1.0 功能代码上完成；之后加固的“幂等账本先写、每 peer SSE 事件过滤、
快速回报竞态结算”由 88 项 `node --test` 覆盖（其中 15 项是跨机集成用例）。
