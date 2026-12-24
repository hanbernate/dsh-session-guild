---
name: guild-p2p
description: 配置并诊断直连 p2p 的 DSH 远端 guild 链路——remote[]/receiver、公私钥与请求签名、默认 /guild/v1 端点路径、工作区描述、首条 p2p 委托与 401/403/超时排查。
whenToUse: 首次做两台 DSH 的直连配对、配置 auth/remote/receiver、交换公钥、配置 p2p 端点路径，或排查直连链路的 401/403/超时/离线。
---

# 直连 p2p：配对、配置与排错

本页只覆盖**直连插件↔插件**形态：本节点直接调用另一台 DSH 节点，使用 `remote[]` +
`receiver` 配置。Guild Server 形态（`guildServer[]`）见 `guild-server` skill；两种形态可以同时
配置，但每条委托只走一个 `implementation`。工具流转见 `guild-workflow` skill。

远端委托最终仍落到目标机器上的普通 DSH 会话；权限、工作区、模型和 sandbox 由接收端本机策略
决定。配对只回答“委托能否送达、报告能否回来”。

## 密钥与鉴权

- 顶层 `auth` 是本节点签名算法：`ed25519`（默认）或 `rsa`，两端可以不同。
- 私钥在 `$DSH_HOME/session-guild/node-key.pem`（0600），公钥在同目录 `node-key.pub`
  （一行 base64url）；日志启动时也会打印 identity / fingerprint。
- 每个节点一对密钥，所有信任它的节点保存同一个公钥。私钥不出本机，公钥可公开。
- 请求带 `X-Guild-Node`、`X-Guild-Auth`（`<METHOD>.<path+query>.<bodyhash>.<timestamp>`）、
  `X-Guild-Nonce`（每次请求新生成的高熵 base64url 随机串）和 `X-Guild-Signature`
  （对 `<X-Guild-Node>.<X-Guild-Auth>.<X-Guild-Nonce>` 的签名），没有共享 token；校验 method/path、bodyhash、
  ±5 分钟时间戳与 nonce 合法性，验签后按节点记录已用 nonce，时间窗内拒绝重放；缺失或格式非法的 nonce 会被拒绝。
- 签名只保证身份与完整性，不加密正文；跨不可信网络请加 TLS（`listen.tls`、反代或 VPN）。
- 直连节点的 `identity` 和 `health` 是**公开端点**，不需要签名；**其余端点全部必须签名**。
  - `identity` 只返回 `node { id, name }` 和
    `auth { algorithm, publicKey, fingerprint }`；不返回节点描述、不返回工作区，也不授予权限。
    工作区统一由 `guild_list_workspaces`（远端 `GET /workspaces`）获取。
  - `health` 只返回 `{ ok, node }`（响应体不带协议版本，`v1` 只由路径前缀携带），不能用来判断能力或权限。
- p2p 不使用 SSE；报告通过状态轮询（`POST /commissions/status`）或 `guild_collect` 拉取。

## 配置 receiver

`receiver` 只负责本机入站；接收端必须启用：

```yaml
- id: session-guild
  config:
    auth: ed25519
    receiver:
      enabled: true
      nodeId: winbox            # 对方 remote[].id 必须等于它
      nodeName: 渲染机
      privateKeyFile: ~/.dsh/session-guild/node-key.pem
      listen: true              # 桌面版必须显式开启自有监听
      allowedWorkspaces:                # 暴露范围；条目可为 id 或 { id, description }
        - id: w-video
          description: 视频渲染工作区
      # path: /guild/v1                   # 基准端点前缀，默认 /guild/v1
      # paths: { identity: /custom/id }   # 按端点覆盖完整路径
    remote:
      - id: devbox                 # 只作入站信任时省略 url
        name: 开发机
        publicKey: <开发机的 node-key.pub>
```

- `listen` 省略时复用 `ctx.webServer`；`dsh web` 可用，桌面宿主自带 web server 只监听 loopback，
  **必须**显式配置 `listen`（`true` 或 `{ host, port, tls? }`）。headless / 纯 `file://` 宿主
  没有可用监听器，不能当接收端。
- `receiver.enabled: true` 要求至少有一个带公钥的 `remote[]` 条目（p2p 信任表），**或**至少
  有一个 `guildServer[]` 目标。
- `allowedWorkspaces` 是**暴露范围**（决定对方能看到哪些工作区），条目可为 workspace id 字符串或
  `{ id, description }`；`description` 写在条目下。暴露的工作区只有名称与描述，没有路径。
- 是否接收由 `guild-receive` skill 的「节点 × 工作区」对应关系判断。
- p2p 的 `GET /workspaces` 和 `guild_list_workspaces` 的远端 workspace 行带 `description`
  （未配置为空串）；`identity` 与 SSE `ready` 不返回工作区；本地 `guild_list_workspaces` 行不带
  description（本机可看 README）。

## 配置调用端与公钥配对

调用端（发起委托的一方）：

```yaml
- id: session-guild
  config:
    remote:
      - id: winbox                # 必须等于对端 receiver.nodeId
        name: 渲染机
        url: http://192.168.1.30:3080
        publicKey: <渲染机的 node-key.pub>
        # path: /guild/v1
        # paths: { identity: /custom/id, ... }
    # 若也要接收对方的委托，再加 receiver 段，并在对方配置本机公钥
```

- `remote[]` 中带 `url` 可出站调用；带 `publicKey` / `publicKeyFile` 是入站信任；两者至少给一个。
- 公钥获取方式：对方 `$DSH_HOME/session-guild/node-key.pub`、启动日志，或公开
  `GET <url>/guild/v1/identity`（节点可能用 `receiver.paths` 覆盖，需以实际配置为准）。
- 两边都配置对方公钥、且两边都有 `receiver`，才是双向可投递；只配一边只能单向。
- 没有 token 需要传给对方；旧静态 token 回退已移除，请使用 `auth` + 公钥。

## p2p 端点路径

- 默认前缀 **`/guild/v1`**。接收端用 `receiver.path` / `receiver.paths`，调用端用
  `remote[].path` / `remote[].paths`；两端各自配置，不要求所有节点或所有端点共用同一个前缀；
  调用端必须指向接收端实际注册的路径。
- 端点键与默认路径：

| 端点 | 默认路径 |
|---|---|
| `identity` | `/guild/v1/identity` |
| `health` | `/guild/v1/health` |
| `workspaces` | `/guild/v1/workspaces` |
| `commissions` | `/guild/v1/commissions` |
| `commissionStatus` | `/guild/v1/commissions/status`（批量查询，body 为 `commissionIds`，返回各委托全部内容） |
| `append` | `/guild/v1/commissions/{commissionId}/append` |
| `resume` | `/guild/v1/commissions/{commissionId}/resume` |
| `blobUpload` | `/guild/v1/commissions/{commissionId}/blobs` |
| `blobDownload` | `/guild/v1/commissions/{commissionId}/blobs/{digest}` |

- `append` / `resume` / `blobUpload` 模板必须包含 `{commissionId}`；`blobDownload` 必须同时包含
  `{commissionId}` 与 `{digest}`。
- 例如两端都自定义 identity 和文件下载路径：

```yaml
receiver:
  paths:
    identity: /custom/id
    blobDownload: /custom/jobs/{commissionId}/files/{digest}
remote:
  - id: winbox
    paths:
      identity: /custom/id
      blobDownload: /custom/jobs/{commissionId}/files/{digest}
```

## 直连链路行为

- 发现：调用端 `GET /workspaces`，每行返回 `id`、`title`、`description`；不返回路径。
- 发布：调用端先 mint `commissionId`，再 `POST /commissions`；接收端用
  `commissionId → commissionSessionId` 幂等台账，重复同内容复用原会话，改内容 409。
- 结果回收：调用端按 `pollIntervalMs`（顶层配置或 `remote[].pollIntervalMs`，默认 60 秒）
  轮询 `POST /commissions/status`（传 commissionIds，拿各委托全部内容）获取报告；没有 SSE，也没有单条查询端点或 cancel 端点。轮询失败/离线时委托保持 `in_progress`
  并附说明，恢复后下次轮询或对账补齐，**不会自动判失败**。
- 取消：p2p 与 Guild Server 一致，没有 cancel 端点；`job_kill` 只释放本地回报任务并把本地记录标为 `cancelled`，不会停止远端正在执行的 turn。
- 文件：`guild_publish_commission` / `guild_append` 用 `receiver-blob`，发送端直接上传到接收端
  `POST /commissions/{commissionId}/blobs`；字节按 `commissionId` 存在接收端节点级 blob 存储
  （持久、无 TTL、无插件清理）。报告文件由 agent 留在自己的委托级存储，发起方按
  `GET /commissions/{commissionId}/blobs/{digest}` 拉取到 `receiver.tempDir`（默认系统临时目录）
  再 stage；临时文件由系统或外部脚本清理，插件不回收。
- 文件限额只读各自本机 `receiver.maxFileBytes` / `maxFilesPerSet` / `maxFileSetBytes`；直连委托级
  blob 存储另受 `receiver.maxBlobBytesPerCommission` 与全局 `receiver.maxBlobBytesTotal`（正整数，默认 8 GiB）
  约束；发送端预检、接收端按自己的配置再校验，不做能力探测。
- 权限由接收端决定：commissionSession 按接收端 `defaultPermissionPreset` 启动（默认
  `read-only`），永不继承 commissionClient 权限；请求里的 `sandboxPermission` 只是需求声明。

## 首次配对验证

1. `guild_list_workspaces` 能列出 `winbox/<workspaceId>`，并看到 `description`。
2. `guild_publish_commission` 写 `workspace: "winbox/w-video"`，发一条一分钟内能完成的小任务；
   若被 `declined`，检查接收端 `guild-receive` 的范围判断与默认权限，这通常不是传输失败。
3. 收到通知后用 `job_output` 读取委托结果；job 已消失或需要与节点对账时用 `guild_collect`，
   检查 `status`、`summary`、`artifacts`、`files`。
4. 让对端也向本机发一条；两边都收到过对方委托才算配对完成。

## 排错

| 现象 | 多半是 | 处理 |
|---|---|---|
| 401 未知节点 / 找不到公钥 | 对端 `remote[].id` ≠ 接收端 `receiver.nodeId`，或公钥没配置 | 对齐 id，重新贴公钥 |
| 401 signature 验证失败 | 对方换了 keypair，旧公钥未更新，或 node/auth 被改写 | 用新 `.pub` 更新所有节点 |
| 401 bodyhash 与请求体不匹配 | 中间层改写了请求体，或 `X-Guild-Auth` 被改写 | 检查代理与签名实现 |
| 401 缺少/非法 `X-Guild-Nonce` 或重放被拒 | 请求未生成 nonce、中间层删改头，或同一请求被重复发送 | 检查调用方与代理；每次请求（含重试）重新生成 nonce |
| 401 timestamp 超出范围 | 时钟偏差 > 5 分钟 | 两端开 NTP |
| 404 route | `remote[].paths` 与本机 `receiver.paths` 不一致，或一端仍用旧前缀 | 核对两端每个端点的实际路径 |
| `ECONNREFUSED` / 超时 | 对端没开 `listen`（桌面常见）、地址/端口/防火墙/NAT 不通 | 配置 `receiver.listen`，核对 url/端口；跨 NAT 需隧道或中继 |
| `guild_list_workspaces` 看不到节点 | 连接或鉴权失败，或 `remote[]` 条目被配置校验丢弃 | 看启动日志 `session-guild:` 警告 |
| 委托被 `declined` | 接收端 `guild-receive` 的范围判断或默认权限不足 | 核对对方暴露范围与默认权限 |
| 远端会话加载不到 `guild-receive` | 节点插件较旧，未随包带 skill | 升级节点插件；投递文案已有最小规则兜底 |

## 限制

- `files` 是文件传输层，文件引用只带一个 `location: { protocol, extra? }`，协议实现自行拉取和校验；
  `artifacts` 只保存指向同一报告 `files` 下标的 `{ file, description? }`。
- 无端到端加密；签名只保证身份与完整性，不可信网络必须加 TLS/VPN。
- 节点密钥是 1 私钥 + n 公钥，不是 per-pair；私钥泄露需要轮换并更新所有节点。
- `commissionClient` 需要 `sessionController`；接收端需要 `ctx.webServer` 或 `receiver.listen`。
- 没有中继/离线队列；直连要求调用端能出站到接收端。
