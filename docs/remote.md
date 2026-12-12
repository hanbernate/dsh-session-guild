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

### 2.0 认证方式：Ed25519（推荐）

`control.auth: ed25519` 用 **Ed25519 签名**，没有共享 token，也没有把 secret 放进委托：

- 每个节点一对 Ed25519 密钥。私钥只在本地：`$DSH_HOME/session-guild/node-key.pem`（0600）；
  公钥写在同目录的 `node-key.pub`，可以随便公开。
- 对端信任表里写**对方的公钥**：`peers[].publicKey`（或 `publicKeyFile`）、
  `control.peers[].publicKey`。
- 出站请求带：

  ```http
  X-Guild-Node: hub
  X-Guild-Key: <public key fingerprint>
  X-Guild-Timestamp: 1760000000
  X-Guild-Nonce: <16 字节随机 base64url>
  X-Guild-Signature: <Ed25519(canonical) base64url>
  ```

  签名内容：`v1`、method、path+query、timestamp、nonce、`sha256(raw body)`。
- 入站按 `X-Guild-Node` 找到 profile 里的公钥，校验 fingerprint、±5 分钟时间戳、nonce
  未使用，再验签；通过后 principal 就是该节点。
- 公钥只用于验签，不是秘密；私钥不出本机。**没有 token 需要传给对方**。
- 签名算法用 `node:crypto` 的 Ed25519（`generateKeyPairSync` / `sign` / `verify`），
  和 DSH 自己使用的 `node:crypto` 同源，不引入新依赖，也不手写算法。

Hub 配置：

```yaml
- id: session-guild
  config:
    control:
      enabled: true
      auth: ed25519
      nodeId: hub
      nodeName: 开发机
      privateKeyFile: /home/liumenghan/.dsh/session-guild/node-key.pem
      listen: true
      allowedPermissions: [read-only, workspace-write]
      # 第一封委托只需要入站信任；回程委托再在顶层 peers 加 url
      peers:
        - id: winbox
          name: 渲染机
          publicKey: <win 的 node-key.pub>
    peers:
      - id: winbox
        name: 渲染机
        url: http://<桌面IP>:3080
        publicKey: <win 的 node-key.pub>
```

桌面端配置：

```yaml
- id: session-guild
  config:
    control:
      enabled: true
      auth: ed25519
      nodeId: winbox
      nodeName: 渲染机
      privateKeyFile: C:/Users/<你>/.dsh/session-guild/node-key.pem
      listen: true
      allowedPermissions: [read-only, workspace-write]
    peers:
      - id: hub
        name: 开发机
        url: http://deepseek-harness.hanbernate.internal
        publicKey: <Hub 的 node-key.pub>
```

公钥获取：

- 插件首次启动会在日志打印 `session-guild: Ed25519 identity <fingerprint> ...`；
- 公钥文件就是 `$DSH_HOME/session-guild/node-key.pub`（一行 base64url）；
- 也可以 `GET /guild-remote/v1/identity`（公开）拿 `publicKey` + `fingerprint`。

公钥直接写进 profile，**没有动态信任库**；第一封委托的签名验证通过就证明联通，
回程委托再证明反向。静态 token 仍保留为 `auth: static` 回退（见 2.1）。

### 2.1 静态 token 回退（auth: static）

每个 DSH 节点只有一个**自己的身份 token**，加上它信任的每个对端的 token：

| 字段 | 是谁的 token | 作用 |
|---|---|---|
| `control.token` | **本机**的身份 token（≥16 字符） | 出站时放在 `Authorization: Bearer` 里；对端用它验证本机 |
| `peers[].token` | **对端**的身份 token | 入站时验证对端；本机出站**不会**把它发回给对端 |
| `control.peers[].token` | 只入站、不主动连的对端的身份 token | 同上，没有 `url` 的纯信任项 |

出站请求带两个头：

```
Authorization: Bearer <本机 control.token>
X-Guild-Node: <本机 control.nodeId>
```

入站时接收端按 `X-Guild-Node` 找到信任列表里的同 id 对端，再常量时间比较对端 token。
**没有共享 token**：本机的 `control.token` 永远不会被当作入站凭据接受；对端必须用它
自己的 token。`control.enabled` 要求本机 token 和至少一个可信对端 token 都存在。

> 这是 1+n 的节点身份模型：一个本机 token + n 个可信对端 token。同一个本机 token 会
> 给所有信任它的对端；如果泄露，要在所有对端同步轮换。需要“每对节点一个独立 token”
> 时再做 per-pair token，当前不提供。

Hub（我们）的配置：

```yaml
- id: session-guild
  config:
    control:
      enabled: true
      nodeId: hub
      nodeName: 开发机
      token: !!js process.env.GUILD_TOKEN_HUB       # 本机身份 token
      listen: true                                   # 可选：自开 LAN 监听器
    defaultPermissionPreset: read-only
    peers:
      - id: winbox                                   # 桌面端的 control.nodeId
        name: 渲染机
        url: http://192.168.1.20:3080                # 桌面端监听地址
        token: !!js process.env.GUILD_TOKEN_WINBOX   # 桌面端身份 token
        timeoutMs: 15000
        connectTimeoutMs: 10000
        idleTimeoutMs: 60000
        reconnectMinMs: 1000
        reconnectMaxMs: 30000
        autoConnect: true
```

桌面端的配置：

```yaml
- id: session-guild
  config:
    control:
      enabled: true
      nodeId: winbox
      nodeName: 渲染机
      token: !!js process.env.GUILD_TOKEN_WINBOX    # 本机身份 token
      listen: true                                   # 桌面版自开 LAN 端口
    defaultPermissionPreset: read-only
    peers:
      - id: hub                                     # Hub 的 control.nodeId
        name: 开发机
        url: http://192.168.1.10:3080                # Hub 监听地址
        token: !!js process.env.GUILD_TOKEN_HUB      # Hub 身份 token
```

只入站的对端（它调用你，你不主动连它）可以只写在 `control.peers`，不需要 `url`：

```yaml
control:
  peers:
    - id: linux-box
      name: 开发机
      token: !!js process.env.GUILD_TOKEN_HUB
```

`peers[].id` 和 `control.peers[].id` 必须等于对方的 `control.nodeId`。重复 id 但 token
不一致会报配置错误。

### 2.2 地址：本机监听 vs 远端地址

| 配置 | 含义 | 示例 |
|---|---|---|
| `control.listen.host` / `port` | **本机监听地址**：别人连你时用的 IP/端口 | `192.168.1.20:3080` |
| `peers[].url` | **你要连的远端地址**：对方的监听地址 | `http://192.168.1.10:3080` |

`control.listen` 省略时复用 `ctx.webServer`；配了就是插件自己开的监听器：

```yaml
control:
  listen: true                 # 自动选非 loopback IPv4，端口默认 3080
  # listen: { port: 3099 }     # 自动 host，指定端口
  # listen: { host: 192.168.1.20, port: 3080 }
  # listen: { host: 192.168.1.20, port: 3080, tls: { certFile: ..., keyFile: ... } }
```

- `host` 省略：自动选第一个非 loopback IPv4（优先 192.168/10/172.16–31），启动日志打印最终地址；
  多网卡/多 VPN 时显式指定。
- `port` 省略：用 DSH 默认 **3080**；如果被占用，换一个，对端 `peers[].url` 跟着改。
- `listen` 是**本机哪块网卡**；`peers[].url` 是**对方哪台机器**，两个别混。

### 2.3 只配一边（单向调用）

A→B，A 主动调用 B：

- A：`control.token` 是本机身份；`peers: [{ id: B, url: B 的监听地址, token: B 的身份 token }]`。
  A 出站时发送 **A 自己的 id + token**，不是 B 的 token。
- B：`control.token` 是本机身份；`control.enabled`；`control.peers: [{ id: A, token: A 的身份 token }]`
  或 `peers` 里带 A 的 token。B 校验 A 的 id+token；B 不需要 A 的地址（报告沿 A 打开的 SSE 回来）。
- B 不需要配置 A 的 `url`，A 也不需要 B 的 token 来出站；但 A 的 `peers` 里仍有 B 的 token，
  因为它是信任表的一部分（若 B 反向调用 A 时使用）。**1+n 的 n 是信任对端，不是“出站凭据”。**

反向 B→A 需要 B 配置 A 的 `url`，A 的 `control.peers` 里有 B 的 token 即可。

### 2.4 桌面版：`control.listen`

桌面版宿主**有** `ctx.webServer`，但它被 Electron 绑在 `127.0.0.1:0`（随机端口），只服务自己的窗口，
外部不可达。桌面版要作为接收端时，配置一个插件自己的监听器：

```yaml
- id: session-guild
  config:
    control:
      enabled: true
      auth: ed25519
      nodeId: winbox
      nodeName: 渲染机
      privateKeyFile: C:/Users/<你>/.dsh/session-guild/node-key.pem
      listen: true           # 或 { host: 192.168.1.20, port: 3080 }
    peers:
      - id: hub
        name: 开发机
        url: http://deepseek-harness.hanbernate.internal
        publicKey: <Hub 的 node-key.pub>
```

选择规则（代码里显式判断）：

- 配了 `control.listen`（`true`、`{}` 或对象）→ **新开**一个插件专属 HTTP(S) 监听器，
  不注册到宿主的 `webServer`；
- 没配 `control.listen` → 复用 `ctx.webServer`（`dsh web` 的常规情况）；
- 两者都没有 → 记录“control 不可用”并禁用接收端。

监听器的生命周期与桌面 app 一致：app 启动时开始监听，app 退出/插件卸载时关闭。桌面 app
仍然照常提供它自己的 GUI；这个监听器只暴露 guild 控制路由，不暴露 GUI API。

### 2.5 配对：桌面端先发一条委托

两边都配好监听和 peer 后，用桌面端先发一条委托来验证/建立配对：

```
桌面端（winbox）                                      Hub（我们）
control.auth: ed25519                                control.auth: ed25519
control.nodeId: winbox                               control.nodeId: hub
control.privateKeyFile: <win 私钥>                   control.privateKeyFile: <hub 私钥>
control.listen: true                                 control.listen: true
peers: [{ id: hub, url: http://<我们>,              peers: [{ id: winbox,
           publicKey: <hub 公钥> }]                              publicKey: <win 公钥> }]

桌面端 agent 调 guild_publish_quest
X-Guild-Node: winbox
X-Guild-Signature: <win 私钥签名>  ──────────────▶  Hub 用 win 公钥验签
workspace: "hub/<workspaceId>"                        Hub 建普通会话（我们侧栏可见）
                                                      Hub 回程：
                                                      X-Guild-Node: hub
                                                      X-Guild-Signature: <hub 私钥签名>
◀──────────────────────────────────────────────────  workspace: "winbox/<workspaceId>"
                                                      桌面端用 hub 公钥验签
```

- 这是普通委托，不是 `guild_pair` 工具；配对就是“两边 profile 写对方公钥 + 第一封委托验证联通”。
- 桌面端先发，证明桌面→Hub 通；Hub 再发一封回去，证明 Hub→桌面通。两边都收到过对方的
  委托，配对完成。
- Hub 需要知道桌面端的 `url` 和 **桌面端的公钥**；桌面端需要知道 Hub 的 `url` 和 **Hub 的公钥**。
  公钥可以随便传，私钥不出本机。
- 公钥直接写进 profile；没有动态信任库，也没有 token 需要传给对方。
- 两边端口默认都是 3080，但地址不同（各自 LAN IP），不冲突；同一台机器跑两个实例时用不同端口。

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
lib/remote/keys.js        Ed25519 密钥、签名、验签、nonce 缓存（node:crypto）
lib/remote/auth.js        Ed25519Auth（签名）与 StaticTokenAuth（token 回退）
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

`Ed25519Auth`（推荐）校验签名：

```
X-Guild-Node: <调用方 control.nodeId>
X-Guild-Key: <调用方公钥 fingerprint>
X-Guild-Timestamp: <Unix 秒>
X-Guild-Nonce: <16 字节 base64url>
X-Guild-Signature: <Ed25519(canonical) base64url>
```

- 接收端在 `control.peers[]` + 顶层 `peers[]`（只取带 `publicKey`/`publicKeyFile` 的项）
  里按 `X-Guild-Node` 找同 id 的公钥；
- 校验 fingerprint、时间戳 ±5 分钟、nonce 未使用，再用公钥验签；
- 通过后 principal 的 id/name 就是该对端；`questId` 账本的 `peerId` 用它做归属；
- 私钥只在调用方本机；公钥不是秘密，入站/出站都不需要共享 secret。

`StaticTokenAuth`（回退）校验：

```
X-Guild-Node: <调用方 control.nodeId>
Authorization: Bearer <调用方 control.token>
```

- 接收端按 `X-Guild-Node` 找同 id 的 token，常量时间比较；不匹配/找不到都 401；
- 本机的 `control.token` 只用于出站，从不在入站被接受。

两种模式都由 `control.auth` 选择；重复 id 但身份不一致会在配置加载时报错。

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

在资料缺失期间，`control.auth` 接受 `static` 和 `ed25519`；配其他值会明确报
“尚未实现”并禁用控制路由，不会静默降级。

## 5. HTTP 协议（版本 1）

前缀默认 `/guild-remote/v1`。`auth: ed25519` 时所有请求带：

```
X-Guild-Node: <本机 control.nodeId>
X-Guild-Key: <本机公钥 fingerprint>
X-Guild-Timestamp: <Unix 秒>
X-Guild-Nonce: <16 字节 base64url>
X-Guild-Signature: <Ed25519(canonical) base64url>
```

`auth: static` 时带 `X-Guild-Node` + `Authorization: Bearer <本机 control.token>`。
`GET /identity` 是公开端点，返回 `nodeId`、`publicKey`、`fingerprint`，不需要认证。

所有响应 `application/json`，错误形如：

```json
{ "ok": false, "code": "unauthorized", "error": "signature rejected", "protocol": 1 }
```

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/identity` | 公开的 nodeId、公钥、fingerprint |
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

- `auth: ed25519`：私钥在 `$DSH_HOME/session-guild/node-key.pem`（0600）；公钥
  `node-key.pub` 可公开。`peers[].publicKey` / `control.peers[].publicKey` 是**对端**公钥。
- 私钥只在本机，不进 profile、不进委托、不进日志；公钥可以随便写/传。
- 轮换：生成新 keypair，把新公钥更新到所有对端的 profile；旧私钥删除。`X-Guild-Key`
  fingerprint 让对端发现密钥不匹配。
- `auth: static` 回退：`control.token` 是本机 token，`peers[].token` 是对端 token；
  推荐 `!!js process.env.GUILD_TOKEN_…`，profile 权限 0600。
- 入站按 `X-Guild-Node` 找身份再验签/比对；只偷到公钥无法冒充。

### 重放与时钟

- 每个请求带 `X-Guild-Timestamp` + `X-Guild-Nonce`；接收端拒绝 ±5 分钟外的时间戳和
  已用过的 nonce（10 分钟 TTL 的 LRU）。
- 需要 NTP/时钟同步；偏差超过 5 分钟会 401，错误信息会指出 timestamp。
- 签名覆盖 method、path+query、timestamp、nonce、body hash；改路径/正文/时间都会失败。

### 传输加密

- 复用 `ctx.webServer` 时，给 web server 配 `tls`（`certFile`/`keyFile`）即 HTTPS；
  用 `control.listen` 时，把证书放在 `control.listen.tls`（同样 `certFile`/`keyFile`）。
  发起端 `url` 写 `https://`，自签证书用 `peer.caFile`。
- 签名只保证身份/完整性，**不加密**委托正文；未配 TLS 时正文/报告仍是明文。**只应在受信
  LAN/VPN 使用，或走 `ssh -L` / 反向代理 HTTPS。**
- `insecure: true` 仅用于调试，配置会记录一条告警。

### 远端被冒用发布

- 控制路由要求 Ed25519 签名（或 static token）；未配置可信身份时路由不注册（fail closed）。
- 入站 principal 就是对方的 `control.nodeId`；审计/归属按节点，不再有“共享持有者”。
- 幂等账本防止重复发布产生重复会话；内容不同的同 id 请求直接 409。
- 权限上限、workspace 白名单、远端 sandbox/approval 策略共同限制影响面。
- 控制路由不依赖浏览器登录 cookie；如果前面加了反向代理鉴权，需要放行
  `control.path` 前缀；签名/token 由插件校验，反代不需要理解它。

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
- **DSH 0.2.3 远程鉴权适配未实现**：当前实现 `Ed25519Auth` 与 `StaticTokenAuth`；
  `DshRemoteAuth` 的插槽与契约已独立（`control.auth`）。
- **公会服务/价格/评价未实现**：插件只预留 `capabilities/requirements/reward` 的扩展
  位置；中继、撮合、托管、评价属于服务侧。
- **SSE 使用签名/token 头**：浏览器原生 `EventSource` 不能带头，本插件的链路是 Node 端
  发起；未来 Web 客户端可改用服务端签发的短期查询凭据或 WebSocket。
- **节点密钥是 1 私钥 + n 公钥，不是 per-pair**：一个节点一个私钥，所有信任它的对端
  保存同一个公钥；私钥泄露时生成新 keypair 并更新所有对端。per-pair 密钥未实现。
- **时钟偏差 > 5 分钟会拒绝签名**：需要 NTP；错误会指出 timestamp。
- **没有端到端加密**：签名只保证身份/完整性，正文依赖 TLS/VPN；对 nginx 也隐藏正文的
  payload 加密未实现。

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

该双实例记录使用的是 0.1.0 早期的共享 token 鉴权。当前代码已改为 **Ed25519 签名**：
出站带 `X-Guild-Node` + 签名头，入站按对方 id 找 profile 里的公钥验签；私钥不出本机，
token 只作为 `auth: static` 回退。签名/验签、篡改、重放、时钟偏差、公钥配对、SSE 按 peer
过滤与快速回报竞态由 `node --test` 覆盖；真实桌面端的配对验证见第 14 节（2026-12-12 实测）。

## 14. 部署自检：`guild-doctor`

一条命令按段判断「本机 → 对端」断在哪里：

```bash
node scripts/guild-doctor.mjs                  # 第一个配置的 peer
node scripts/guild-doctor.mjs winbox           # 指定 peer id 或显示名
node scripts/guild-doctor.mjs winbox --json    # 机器可读（监控/CI）
node scripts/guild-doctor.mjs winbox --url http://192.168.0.16:3080   # 临时试别的地址/端口
```

脚本只读，不会创建密钥或改 profile；`js-yaml` 从 profile 自带的 `node_modules` 解析，
不为插件新增依赖。退出码：`0` 全通、`2` 有段失败、`1` 用法或配置读取错误。

八段依次执行；某段失败时，依赖它的后续段明确标“跳过”，不会笼统报 failed：

| 段 | 通过的含义 | 失败时通常是什么 |
|---|---|---|
| `config` | auth/peer/公钥齐全，本机私钥 0600 | `control.auth` 不是 ed25519；`peers[]` 缺对端公钥；私钥缺失 |
| `dns` | 主机名解析（IP 字面量跳过） | 主机名拼错、内网 DNS 不解析 |
| `tcp` | `host:port` 可连 | 对端 DSH 没起、端口不对、防火墙 |
| `http` | `GET /identity` 返回 200 | 端口通但没挂 guild 路由（反代没放行前缀，或连的是 GUI 端口） |
| `clock` | 与对端 `Date` 偏差 ≤ 300s | 时钟未同步；超过 5 分钟签名必被拒 |
| `keys` | 配置的对端公钥 = 对端自报公钥 | 对端换过密钥，本机 profile 没更新 |
| `sign` | 本机 Ed25519 签名被对端接受 | 对端仍是 static、没登记本机公钥、fingerprint 不匹配、时钟偏差 |
| `pair` | 本机 trust 表登记了对端公钥 | 收不到对端推送的报告（入站验签缺公钥） |

对端 401 的 `error` 文本 → 断点对照：

| 对端返回 | 断在哪 |
|---|---|
| `presented no Authorization: Bearer token` | 对端仍是 `auth: static`，还没切 ed25519 |
| `is not in the trusted public-key list` | 对端已 ed25519，但没登记本机公钥 |
| `X-Guild-Key does not match the trusted public key` | 对端存的本机公钥不是本机当前密钥 |
| `Ed25519 signature did not verify` | 对端存的公钥与本机私钥不配对 |
| `request timestamp is outside the allowed clock skew` | 时钟偏差 > 5 分钟 |
| `missing timestamp, nonce, or signature header` | 对端要签名，本机发的是 token（两端 auth 不一致） |

### 14.1 本次真实部署（2026-12-12，LAN）

| | Hub `开发机` | 桌面 `winbox` |
|---|---|---|
| 机器 | `liumenghan@192.168.0.52`（Linux） | `LIUMENGHAN-ASRO` / `LiuMenghan-ASROCK-X670E`（Windows 10.19045） |
| 形态 | `dsh web`，profile `web` | DSH 0.2.2-rc.5 桌面版，profile `desktop` |
| 监听 | 插件自开 `192.168.0.52:3080`（GUI 只在 `127.0.0.1:3080`） | `control.listen` 自开 `192.168.0.16:3080` |
| `control.auth` | `ed25519`（token 保留作回退） | `ed25519` |
| 对方公钥 | winbox `MCow…w3V5_5lmD2SW…` | Hub `MCow…UtY3pgN2oU9x…` |

验证结果：

- `guild_list_workspaces` 列出 `winbox/default-workspace`（`ref: winbox/d19022a6-…`），与 6 个本机工作区并列且带 `[渲染机]` 归属；
- 从 Hub `guild_publish_quest` 发布 `q-beb2a911`（`read-only`、`unattended`），桌面侧新建普通会话
  `session-bb4e18aa-…` 真实执行；
- 报告经推送回到 Hub，`guild_collect` 拿到 hostname / OS 版本 / DSH 版本 / cwd；
- 失败分段用四种故意坏掉的签名实测：时钟 `-400s`、未知密钥、错误签名、static token，
  对端分别返回上表四种明确理由。

### 14.2 桌面端（Windows）一次性配对步骤

profile 在 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`，`session-guild` 行：

1. 备份：`Copy-Item cordis.patch.yml "cordis.patch.yml.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"`；
2. 在 `control` 里加 `auth: ed25519`（`privateKeyFile` 可省略，默认 `%USERPROFILE%\.dsh\session-guild\node-key.pem`，
   首次启动自动生成，0600/仅当前用户）；
3. `peers[]` / `control.peers[]` 里给 Hub 加 `publicKey: <Hub 的 node-key.pub>`；
4. 保存（`patchReload: live` 热重载，无需重启桌面 app）；
5. 自检：`curl http://<本机IP>:3080/guild-remote/v1/identity` 应返回
   `{"ok":true,...,"auth":"ed25519","publicKey":"...","fingerprint":"..."}`；
6. 回退：把 `control.auth` 改回 `static`（两端必须同时），或恢复第 1 步的备份。

Windows 上的密钥权限：插件写私钥时传的是 `0600`，但 **Node 在 Windows 上不执行 mode**，
文件继承 `%USERPROFILE%\.dsh` 的 ACL（实测：SYSTEM / Administrators / 当前用户 都是继承的
完全控制，没有 Everyone/Users）。想收紧到“只有本人”：

```powershell
icacls "$env:USERPROFILE\.dsh\session-guild\node-key.pem" /inheritance:r /grant:r "$($env:USERNAME):(R)"
icacls "$env:USERPROFILE\.dsh\session-guild\node-key.pem"   # 复核：只剩当前用户
```

Linux/macOS 上 `stat -c %a` 应为 `600`，`guild-doctor` 的 `config` 段会把它打出来。
