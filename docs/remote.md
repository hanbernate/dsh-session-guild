# 跨机委托（Remote Guild）

本页说明如何让一台 DSH 把委托发布到**另一台机器上的 DSH**，以及未来的独立“公会服务”
如何复用同一套协议。核心原则只有一句：

> 远端新建的仍然是**普通 DSH 会话**，出现在那台机器的侧栏里，人可以打开、插话、改权限；
> 插件只负责把需求送过去、把报告收回来，不另起一套会话体系。

本页只写当前配置、协议与操作事实。为什么这样设计（签名鉴权、skill 判断接收、
无能力协商、版本策略等）见 [docs/adrs/](adrs/README.md)。

## 1. 两种部署形态

```
形态 A：直连节点（本期）

  commissionClient DSH ── 出站 HTTP ──▶ 远端 DSH
  本地会话                         普通 commissionSession（远端侧栏可见）
       ▲                                  │
       └──── 状态轮询 / 对账取回报告 ──────┘

形态 B：公会服务（未来）

  commissionClient DSH ──▶ 公会服务（节点注册 / 中继 / 离线队列 / 价格与评价）◀── 多个 DSH 节点
```

两种形态共用同一组内部接口：

```js
GuildEndpoint {
  describe()                 // nodeId、nodeName、描述（版本由路径前缀携带）
  listWorkspaces()
  publish(commission)
  status(commissionRef)
  events()                   // Guild Server 常驻推送流（p2p 不用）
  append(commissionRef, message)
  resume(commissionRef)
  report(commissionRef, result)
}
```

- 本期实现 `DirectEndpoint`：打在节点 `ctx.webServer` 上的一条 receiver 路由；桌面版节点则用插件自己的 `receiver.listen` 监听器（见 2.4）。
- 未来实现 `ServiceEndpoint`：节点主动外连服务并注册；服务负责中继、发现、离线暂存。
  工具层不感知两者差异。
- 鉴权与权限判定已经从传输里剥离（见第 4 节），因此接入官方远程鉴权时只需
  新增一个提供 `name` / `perNode` / `authenticate` 的认证实现，不改工具、HTTP 路由和记录模型。

## 2. 配置

配置写在 profile 插件行 `- id: session-guild / config:` 下，分四节：

1. 顶层 **`auth`**：本节点签名算法，`ed25519`（默认）或 `rsa`。
2. **`remote[]`**：直连插件↔插件实现——`url` 是出站地址，
   `publicKey`/`publicKeyFile` 是入站信任，两者至少给一个。
3. **`guildServer[]`**：Guild Server 实现——`url` 必填，不允许 `publicKey`/`publicKeyFile`
   （server 不反向调用本节点）。
4. **`receiver`**：本机接收端的身份、监听与限额。

### 2.0 认证方式：请求签名（Ed25519 / RSA）

顶层 `auth` 决定**本节点的签名算法**：`ed25519`（默认）或 `rsa`——只支持 node:crypto
仍然推荐的这两个签名算法。鉴权是**请求签名**，没有共享 token，也没有把 secret 放进委托：

采用请求签名（而非 token/静态凭据）的原因见 [ADR-0005](adrs/0005-request-signing.md)。

- `ed25519` 是一对 Ed25519 密钥；`rsa` 是 RSA-PSS/SHA-256、2048 位。写别的值得到
  配置错误并整体禁用远端功能（`auth` 归一为 `null`，不静默降级）。
- 私钥只在本地：`$DSH_HOME/session-guild/node-key.pem`（0600）；
  公钥写在同目录的 `node-key.pub`，可以随便公开。
- 节点信任表就是 `remote[]` 里带 `publicKey`（或 `publicKeyFile`）的条目，这些条目
  派生为 `receiver.trustedNodes`。
- **验证按节点公钥自己的类型分派**：两端可以选不同的 `auth`，wire 上没有算法字段；
  不支持的密钥类型（如 `ec`）在解析时直接拒绝。
- 出站请求带四个头：

  ```http
  X-Guild-Node: guild-server
  X-Guild-Auth: <METHOD>.<path+query>.<base64url(sha256(raw body bytes))>.<Unix 秒>
  X-Guild-Nonce: <每次请求新生成的高熵 base64url 随机串>
  X-Guild-Signature: <对 "<X-Guild-Node>.<X-Guild-Auth>.<X-Guild-Nonce>" 的 base64url 签名>
  ```

  `X-Guild-Auth` 由 `method.path.bodyhash.timestamp` 四段组成：`method` 是 HTTP 方法，
  `path+query` 是实际请求路径（含查询串），`bodyhash` 是请求原始字节的 base64url
  SHA-256，`timestamp` 是 Unix 秒（path 自身可含点，解析时取最后一个点上下的
  bodyhash/timestamp）；`X-Guild-Nonce` 是每次请求新生成的高熵 base64url 随机串（16-64
  字符）；`X-Guild-Signature` 只放签名（Ed25519 或 RSA-PSS/SHA-256），签名输入是
  `X-Guild-Node` 的值、一个点、`X-Guild-Auth` 的完整值、一个点、以及 `X-Guild-Nonce`
  的值。没有共享 token、没有 fingerprint。
- 入站按 `X-Guild-Node` 找到 profile 里的公钥，校验 method/path 与请求一致、`bodyhash`
  与请求体一致、±5 分钟时间戳窗口，再用该公钥验证 `X-Guild-Signature`；通过后按节点记录
  已用 nonce，时间窗内重复使用同一 nonce 的重放会被拒绝（缺失或格式非法的 nonce 直接
  401）；principal 就是该节点。
- 公钥只用于验签，不是秘密；私钥不出本机。**没有 token 需要传给对方**。
- 签名/验签用 `node:crypto`（Ed25519 或 RSA-PSS/SHA-256，`generateKeyPairSync` /
  `sign` / `verify`），和 DSH 自己使用的 `node:crypto` 同源（Node 内置能力），不手写算法。
- blob 路由（直连的 `/commissions/{commissionId}/blobs[/{digest}]` 与 Guild Server 的
  `/blobs`、`/commissions/{commissionId}/blobs/{digest}`）的上传与下载仍按**空 body** 签名
  （签名仍覆盖 `X-Guild-Nonce`）：字节流不进鉴权头（`X-Guild-Auth` 的 bodyhash 是空 body
  的哈希），上传内容由上传后的 `X-Guild-Digest` 单独校验。

Guild Server 配置：

```yaml
- id: session-guild
  config:
    auth: ed25519              # 本节点签名算法：ed25519（默认）或 rsa
    receiver:                  # 本机接收端身份与监听（原 control）
      enabled: true
      nodeId: guild-server
      nodeName: 开发机
      privateKeyFile: $DSH_HOME/session-guild/node-key.pem
      listen: true
      # 暴露给节点的工作区（含名称、描述与可选 descriptionUpdatedAt，不含路径）。description / descriptionUpdatedAt 放在每个条目下；这是暴露范围，不是接收规则：
      # 哪个节点能往哪个工作区发委托，写在本机覆盖的 guild-receive skill 里。
      # allowedWorkspaces:
      #   - id: default-workspace
      #     description: 默认工作区
      #     descriptionUpdatedAt: 2026-12-20T00:00:00.000Z
    remote:                    # 同一张表：url 出站、publicKey 入站信任
      - id: winbox
        name: 渲染机
        url: http://<桌面IP>:3080
        publicKey: <win 的 node-key.pub>
      # 只需要入站信任时省略 url：该条目只作入站信任
      # - { id: winbox, publicKey: <win 的 node-key.pub> }
```

桌面端配置：

```yaml
- id: session-guild
  config:
    auth: ed25519
    receiver:
      enabled: true
      nodeId: winbox
      nodeName: 渲染机
      privateKeyFile: C:/Users/<你>/.dsh/session-guild/node-key.pem
      listen: true
      # 暴露给节点的工作区（含名称、描述与可选 descriptionUpdatedAt，不含路径）。description / descriptionUpdatedAt 放在每个条目下；这是暴露范围，不是接收规则：
      # 哪个节点能往哪个工作区发委托，写在本机覆盖的 guild-receive skill 里。
      # allowedWorkspaces:
      #   - id: default-workspace
      #     description: 默认工作区
      #     descriptionUpdatedAt: 2026-12-20T00:00:00.000Z
    remote:
      - id: guild-server
        name: 开发机
        url: http://deepseek-harness.hanbernate.internal
        publicKey: <Guild Server 的 node-key.pub>
```

`receiver.enabled: true` 要求 `remote[]` 至少有一条带 `publicKey`/`publicKeyFile` 的
条目（直连入站的信任表），**或者** `guildServer[]` 至少有一个实现（只接 Guild Server 推送的
节点不需要反向信任表）。两者都没有时得到配置错误。`remote[]` 条目 `url` 与 `publicKey`
至少给其一；`guildServer[]` 条目必须有 `url` 且不允许公钥。

公钥获取：

- 插件首次启动会在日志打印 `session-guild: <auth> 身份 <fingerprint>（私钥 ...，公钥 ...）`
  （`auth: ed25519` 时为 `ed25519 身份`，`rsa` 时为 `rsa 身份`）；
- 公钥文件就是 `$DSH_HOME/session-guild/node-key.pub`（一行 base64url）；
- 也可以 `GET /guild/v1/identity`（公开；**仅插件直连节点**）拿 `auth.publicKey` +
  `auth.fingerprint`。Guild Server 不提供协议 identity，server-mode 也不需要它。

公钥直接写进 profile，**没有动态信任库**；第一封委托的签名验证通过就证明联通，
回程委托再证明反向。静态 token 回退与早期配置键均不再支持；请使用顶层 `auth` 与 `remote[]` / `guildServer[]` / `receiver`。

**直连 vs Guild Server：**

- 直连插件↔插件保持**对称**：两边都配置对方的 `publicKey`，插件自己的
  `GET /identity` 保留，用于公开公钥；双方都可用 `X-Guild-Node` + `X-Guild-Auth` +
  `X-Guild-Nonce` + `X-Guild-Signature` 签名调用对方，入站按 `X-Guild-Node` 查公钥验签。这里的 identity/双向验签属于插件，
  不要搬进 guild-api，也不要删除。
- Guild Server 模式是**单向**的：插件主动连 server 的 HTTP/SSE，server 不反向调用
  插件；server 实现写在 **`guildServer[]`**，`url` 必填且**不允许**
  `publicKey`/`publicKeyFile`（由所在表决定，不再靠“缺公钥”推断，也不再有
  `server: true`，该旧键已改为 `guildServer[]` 表）。鉴权仍是同一个
  `X-Guild-Node` + `X-Guild-Auth` + `X-Guild-Nonce` + `X-Guild-Signature`；server 的 `/identity` 可以拿来看展示信息，但不是
  插件入站验签的信任来源，也不参与发布。作为接收方时，插件仍只**主动外连**同一
  条 `/events` SSE，由 Guild Server 在这条流上推 `commission.assigned` 等事件，server 不反向调用
  插件；`receiver` 段提供本机的会话创建、台账与工作区。

`receiver.description` 是节点的自由文本描述（省略时等于 `receiver.nodeName`），只作为
节点展示信息出现在 publish 请求的 `client` 块（经 Guild Server 时 server 会把它补进 `guild`）
与 Guild Server `/availableNodes` 的 `nodes[]`；`GET /identity` 和 `/events` 的 `ready` 帧
都不返回节点描述，也不返回工作区列表。工作区统一通过 `GET /workspaces` / `guild_list_workspaces`
获取：每个工作区带自己的 `description` 与可选 `descriptionUpdatedAt`（UTC ISO-8601 时间戳）。
`description` / `descriptionUpdatedAt` 优先来自 `receiver.allowedWorkspaces` 中对应
`{ id, description, descriptionUpdatedAt }` 条目，其次是工作区描述提供方放在 workspace 描述符上的同名字段；
缺省 `description` 为空串、`descriptionUpdatedAt` 省略。远端行通过 `guild_list_workspaces` 返回，
本地行只在描述提供方提供这些字段时透传。描述的实际写入由本仓库之外的本机工作区描述提供方/配置负责，
本插件不提供描述编辑工具或写入接口。
wire 上没有 `capabilities` 对象，也不通过它判断节点能力。

> 本页说“没有 capabilities”指**远端 wire** 没有这个字段。`lib/shared/compat.js` 的
> `compat` 命名空间（内部模块，不暴露包路径）探测的是本机 DSH 宿主服务（sessionController、permissionPresets、
> workingDirectory 等），与远端协议无关，也不随本协议改名或删除。

### 2.1 文件限额：只读本机 `receiver` 配置

文件限额是**本机策略**，不通过 `/health`、`/identity` 或事件交换：

| 配置键 | 默认值 | 作用 |
|---|---|---|
| `receiver.maxFileBytes` | `67108864`（64 MiB） | 单个文件上限 |
| `receiver.maxFilesPerSet` | `20` | 单次委托/追加/报告的文件数上限（最大可配 100） |
| `receiver.maxFileSetBytes` | `268435456`（256 MiB） | 单次文件总量上限 |
| `receiver.fileTimeoutMs` | `300000`（5 分钟） | 单个 blob 请求超时 |
| `receiver.acceptFiles` | `true` | 接收端是否接受文件 |
| `receiver.maxBlobBytesPerCommission` | `2147483648`（2 GiB） | 直连 p2p 每个委托 blob 存储的字节预算；无 TTL、无插件清理 |
| `receiver.maxBlobBytesTotal` | `8589934592`（8 GiB） | 直连 p2p blob 存储的全局总容量配额（所有委托合计）；正整数 |
| `receiver.tempDir` | 系统临时目录 | 附件拉取临时文件的根目录；由系统或外部脚本清理，插件不回收 |

语义：

- **发送端预检**：`guild_publish_commission` / `guild_append`（以及直连的 `guild_report`）
  在读取文件后、导出位置前，用本机 `receiver.maxFile*` 拒绝超限的集合。工具载荷只带
  `{ name, bytes?, sha256?, location: { protocol, extra? } }` 文件引用，不带字节；
  `protocol` 的实现负责把字节放到可拉取的位置。内置的 `receiver-blob`／`peer-blob`／
  `guild-server` 位置都由对应协议实现上传或缓存字节，接收方按位置主动拉取；直连 blob
  字节落在发送方/接收方的**委托级**存储，Guild Server 字节由服务端缓存持有，节点只拉到
  配置的临时目录再 stage。
- **接收端再校验**：接收端对同一个请求按它自己的 `receiver.maxFile*` 再查一次；两端
  配置不同时，以更严格的那一端为准，超限返回 `400`/`413`，不会创建会话。
- 没有“节点能力探测”：节点不接受文件时，`/commissions` 或 blob 路由会用
  `403 files-disabled` 明确拒绝，不会静默丢文件。

### 2.2 地址：本机监听 vs 远端地址

| 配置 | 含义 | 示例 |
|---|---|---|
| `receiver.listen.host` / `port` | **本机监听地址**：别人连你时用的 IP/端口 | `192.168.1.20:3080` |
| `remote[].url` | **你要连的远端地址**：对方的监听地址 | `http://192.168.1.10:3080` |

`receiver.listen` 省略时复用 `ctx.webServer`；配了就是插件自己开的监听器：

```yaml
receiver:
  listen: true                 # 自动选非 loopback IPv4，端口默认 3080
  # listen: { port: 3099 }     # 自动 host，指定端口
  # listen: { host: 192.168.1.20, port: 3080 }
  # listen: { host: 192.168.1.20, port: 3080, tls: { certFile: ..., keyFile: ... } }
```

- `host` 省略：自动选第一个非 loopback IPv4（优先 192.168/10/172.16–31），启动日志打印最终地址；
  多网卡/多 VPN 时显式指定。
- `port` 省略：用 DSH 默认 **3080**；如果被占用，换一个，节点 `remote[].url` 跟着改。
- `listen` 是**本机哪块网卡**；`remote[].url` 是**对方哪台机器**，两个别混。

### 2.3 只配一边（单向调用）

节点身份默认值：省略 `receiver.nodeId` 时，取本机硬件信息 + 生成时间戳的 SHA-256
哈希串（64 位小写十六进制）；远端功能首次需要它时保存到
`$DSH_HOME/session-guild/node-id`（0600）并跨重启复用。省略 `receiver.nodeName`
时默认取本机 servername（`os.hostname()`）。显式配置的值始终优先。

A→B，A 主动调用 B：

- A：出站身份来自 `receiver` 段——`receiver.nodeId` 是发出去的 id，本机私钥
  （`receiver.privateKeyFile`，省略用默认路径、首次启动自动生成）用来签名（只配出站时
  `receiver.enabled` 可以不写）；实现写 `remote: [{ id: B, url: B 的监听地址, publicKey: B 的公钥 }]`。
  A 出站时发送 **A 自己的 id + 用 A 私钥签的 `X-Guild-Auth`（与 `X-Guild-Nonce` 一起签）**，不是 B 的凭据。
- B：`receiver.enabled: true`；`remote: [{ id: A, publicKey: A 的公钥 }]`——带公钥的条目
  只作入站信任，可以省略 `url`。B 按 A 的 id 查公钥验 A 的签名；B 不需要 A 的地址
  （报告由 A 轮询状态取回）。
- B 不需要配置 A 的 `url`，A 也不需要 B 的私钥；A 的 `remote` 条目里带 B 的公钥，是因为
  它同时是信任表的一部分（若 B 反向调用 A 时使用，此时 A 还要 `receiver.enabled: true`）。
  **公钥是身份，不是出站凭据。**
- 如果 B 是 **Guild Server**（只被 A 调用、不反向调用 A），A 把它写进 `guildServer[]`：
  `url` 必填、**不允许** `publicKey`/`publicKeyFile`；server 不需要 A 配置它的公钥，
  A 也不要求 server 的 identity；由 `guildServer[]` 表决定类型。

反向 B→A 需要 B 配置 A 的 `url`，A 的 `remote[]` 条目里有 B 的公钥即可。

### 2.4 桌面版：`receiver.listen`

桌面版宿主**有** `ctx.webServer`，但它被 Electron 绑在 `127.0.0.1:0`（随机端口），只服务自己的窗口，
外部不可达。桌面版要作为接收端时，配置一个插件自己的监听器：

```yaml
- id: session-guild
  config:
    auth: ed25519
    receiver:
      enabled: true
      nodeId: winbox
      nodeName: 渲染机
      privateKeyFile: C:/Users/<你>/.dsh/session-guild/node-key.pem
      listen: true           # 或 { host: 192.168.1.20, port: 3080 }
    remote:
      - id: guild-server
        name: 开发机
        url: http://deepseek-harness.hanbernate.internal
        publicKey: <Guild Server 的 node-key.pub>
```

选择规则（代码里显式判断）：

- 配了 `receiver.listen`（`true`、`{}` 或对象）→ **新开**一个插件专属 HTTP(S) 监听器，
  不注册到宿主的 `webServer`；
- 没配 `receiver.listen` → 复用 `ctx.webServer`（`dsh web` 的常规情况）；
- 两者都没有 → 记录“receiver 不可用”并禁用接收端。

监听器的生命周期与桌面 app 一致：app 启动时开始监听，app 退出/插件卸载时关闭。桌面 app
仍然照常提供它自己的 GUI；这个监听器只暴露 guild 的 receiver 路由，不暴露 GUI API。

### 2.5 配对：桌面端先发一条委托

以下是**直连插件↔插件**的配对；guild-server 模式由插件主动连 server，不需要 server
公钥，见 2.3。

两边都配好监听和 `remote[]` 后，用桌面端先发一条委托来验证/建立配对：

```
桌面端（winbox）                                      Guild Server（我们）
auth: ed25519                                        auth: ed25519
receiver.nodeId: winbox                              receiver.nodeId: guild-server
receiver.privateKeyFile: <win 私钥>                  receiver.privateKeyFile: <Guild Server 私钥>
receiver.listen: true                                receiver.listen: true
remote: [{ id: guild-server, url: http://<我们>,              remote: [{ id: winbox,
           publicKey: <Guild Server 公钥> }]                              publicKey: <win 公钥> }]

桌面端 agent 调 guild_publish_commission
X-Guild-Node: winbox
X-Guild-Auth: <METHOD>.<path+query>.<bodyhash>.<ts>
X-Guild-Nonce: <每次请求随机串>
X-Guild-Signature: <win 私钥对 node.auth.nonce 的签名>     ─────▶  Guild Server 用 win 公钥验签
workspace: "guild-server/<workspaceId>"                        Guild Server 建普通会话（我们侧栏可见）
                                                      Guild Server 回程：
                                                      X-Guild-Node: guild-server
                                                      X-Guild-Auth: <METHOD>.<path+query>.<bodyhash>.<ts>
                                                      X-Guild-Nonce: <每次请求随机串>
                                                      X-Guild-Signature: <Guild Server 私钥对 node.auth.nonce 的签名>
◀──────────────────────────────────────────────────  workspace: "winbox/<workspaceId>"
                                                      桌面端用 Guild Server 公钥验签
```

- 这是普通委托，不是 `guild_pair` 工具；配对就是“两边 profile 写对方公钥 + 第一封委托验证联通”。
- 桌面端先发，证明桌面→Guild Server 通；Guild Server 再发一封回去，证明 Guild Server→桌面通。两边都收到过对方的
  委托，配对完成。
- Guild Server 需要知道桌面端的 `url` 和 **桌面端的公钥**；桌面端需要知道 Guild Server 的 `url` 和 **Guild Server 的公钥**。
  公钥可以随便传，私钥不出本机。
- 公钥直接写进 profile；没有动态信任库，也没有 token 需要传给对方。
- 两边端口默认都是 3080，但地址不同（各自 LAN IP），不冲突；同一台机器跑两个实例时用不同端口。

### 2.6 热加载

DSH 的 `dsh.profile.patchReload: "live"` 会在 `cordis.patch.yml` 变更后重载插件行，
新配置随下一次工具调用生效，无需重启进程。profile 未开 live reload 时重启生效。

## 3. 会话、标题与权限

直连插件接收端收到 publish 后：

1. 校验路径前缀（版本）、`commissionId`、workspace 是否存在、本机有可选权限目录、body 大小；
2. 用 `sessionController.create({ workspaceId })` 创建**普通会话**；
3. 写入**本机默认权限**；commissionClient 的 `sandboxPermission` 只作为需求声明写进投递文案；
4. 重命名为 `📜 <title>（来自 <来源>）`；
5. 把需求原文、远端执行规则和 `guild.commission` 块投递进去；
6. 把 `commissionId → commissionSessionId` 写入幂等账本后返回。

会话立刻出现在远端的侧栏里，人可以直接打开、插话或修改权限。插件不会在远端另建
隐藏会话，也不会复制一套消息总线。

### 权限边界

| 场景 | 结果 |
|---|---|
| commissionClient 显式 `sandboxPermission` | 只是**需求声明**，不是授权：写进投递文案，由接收侧判断 |
| commissionSession 实际权限 | 一律用**接收端**的 `defaultPermissionPreset`（`null` 时回落 `read-only`）；需要更高权限时由该会话里的人放行 |
| commissionClient 会话权限 | **永不继承**；远端没有调用方会话可读，也不会读 commissionClient 的权限 |
| `receiver.allowedWorkspaces` | 本机**暴露**给 p2p/server 的工作区，条目为 workspace id 或 `{ id, description, descriptionUpdatedAt }`（不含路径）；不是接收规则，publish 本身不被拒。description / descriptionUpdatedAt 随 p2p/server 对外发现、Guild Server 工作区注册与 `guild_list_workspaces` 的远端行返回；本地行只在描述提供方提供时透传这些字段 |
| 节点 × 工作区对应关系 | 写在本机的 `guild-receive` skill 里（随包默认为“任意信任节点可发到暴露范围内的任意工作区”；按节点限制时覆盖该 skill 的表） |
| 权限上限（旧 `allowedPermissions`，**已删除**） | 本机不再声明权限上限；接收会话按 `guild-receive` skill 判断，代码不据此拒绝 |
| 远端 sandbox / approval | 仍然生效；commissionClient 权限不能绕过接收端本机策略 |

### 接收规则用 skill 表达

远端 commissionSession 被要求先加载 `guild-receive` skill。该 skill **随插件安装**：插件在
`apply()` 时向宿主的 `ctx.skills` 注册一个 provider，正文来自包内 `skills/guild-receive/SKILL.md`，
不需要手工拷进任何 skills 目录；禁用插件时随之消失。

**分工**：`receiver.allowedWorkspaces` 是**暴露**范围（配置，决定节点能看到哪些工作区名称、描述与 `descriptionUpdatedAt`）；
「哪个信任节点能往哪个工作区发委托」写在本机的 `guild-receive` skill 里——随包默认是
“任意信任节点可发到暴露范围内的任意工作区”，要按节点限制就在
`<项目>/.dsh/skills/guild-receive/SKILL.md` 或 `~/.dsh/skills/guild-receive/SKILL.md`
覆盖该 skill 的对应关系表。本机不再声明权限上限（旧 `allowedPermissions` 已删除），
权限判断同样交给接收会话。接收会话先读投递原因（`routingReason`）、目标选择来源（`routingSource`）、目标 workspace 上下文与 `descriptionUpdatedAt`，用当前工作区完整上下文判断能力和职责，不要仅因有能力就接职责外任务；需要决定的事项用 `guild_report(outcome=ask)`，确认接用 `accepted`，明确不接用 `declined`（可带 `suggestedWorkspace` / `workspaceDescriptionUpdatedAt`），只有 `accepted` 后才能 `completed`，且完成结果默认先在本会话确认再 `completed`（除非委托正文明确授权直接回报）。代码不据此拒绝 publish 请求。注意：覆盖后这台机器不再跟随插件默认规则的
更新，所以覆盖时只换对应关系表、保留判断规则，并在升级插件后复核一次。

代码里**没有**接收判断规则：没有“任务太贵/太慢/不像本机能做”之类的启发式，也不会自动
拒收。代码只做鉴权、workspace 存在性、默认权限解析、协议与限额校验，
失败时返回 400/401/403/413/503 这类协议错误；“接不接这个任务”由 commissionSession 里的智能按本
skill 判断，拒收是 `guild_report(outcome=declined)`，不是控制面错误；询问是 `ask`，确认接收是 `accepted`。

分工理由见 [ADR-0007](adrs/0007-receive-decision-in-skill.md)；不新增接收/拒绝工具见
[ADR-0008](adrs/0008-single-tool-set.md)。

同一次注册还带上以下 skill，职责互不重叠：

| skill | 内容 | 触发时机 |
|---|---|---|
| `guild-workflow` | 工具之间怎么配合：发布 → 等报告 → `guild_collect` → `guild_append` / `guild_resume`，计划时先拆并行再排串行，以及 commissionClient/agent 端分工、`artifacts` 与 `files` 的区别 | 需要串多个工具、规划并行委托或状态不清时 |
| `guild-p2p` | 直连 p2p 配对：`remote[]`/`receiver` 配置、公钥交换、`/guild/v1` 端点路径、验证与 401/403/超时排错 | 首次做直连配对或节点连不上时 |
| `guild-server` | Guild Server 接入：`guildServer[]`、receiver 接收推送、服务端公钥/路径、文件缓存、验证与离线排错 | 首次接入 Guild Server 或 server 链路异常时 |
| `guild-receive` | 接收判断顺序、拒收、回报纪律（含 `files` 回传） | 远端委托到达本机时 |

每个工具自己的参数、输出与幂等语义仍写在工具说明里，skill 只补跨工具的上下文。
宿主的 skills 服务缺失（例如某些 headless 组合）时，插件只打印一条警告，其余功能不变。

**没有 `guild_accept_commission` / `guild_decline_commission`。** 接收侧和发起侧使用同一套工具；
“是否接收”由 commissionSession 按 skill 判断，“拒绝”只是 `guild_report` 的另一种 outcome。

## 4. 鉴权与权限契约（独立于传输）

```
lib/runtime/contracts.js  PermissionPolicy（类）与 contracts.GUILD_ACTIONS / contracts.deny / contracts.allow
lib/shared/keys.js        keys 命名空间：ed25519/rsa 密钥、keys.signRequest / keys.verifyRequest（node:crypto）
lib/runtime/auth.js       SignedRequestAuth（类，唯一认证实现，Ed25519/RSA-PSS 签名请求）与 auth.nodeIdOf
lib/runtime/policy.js     RemoteCatalogPolicy（类，远端目录 + 默认权限）与 policy.createPermissionPolicy
```

receiver 路由只做三段：`authn → policy → operation`。

### SignedRequestAuth

`SignedRequestAuth` 是当前唯一的认证实现，receiver 只依赖以下成员：

```js
{
  name,
  perNode,
  async authenticate(request) -> { principal } | { code, reason }
}
```

`SignedRequestAuth` 校验签名（按节点公钥类型分派 Ed25519 或 RSA-PSS），凭据是四个头：

```
X-Guild-Node: <调用方 receiver.nodeId>
X-Guild-Auth: <METHOD>.<path+query>.<bodyhash>.<Unix 秒>
X-Guild-Nonce: <每次请求新生成的高熵 base64url 随机串>
X-Guild-Signature: <对 "<X-Guild-Node>.<X-Guild-Auth>.<X-Guild-Nonce>" 的签名>
```

- 接收端在 `remote[]`（只取带 `publicKey`/`publicKeyFile` 的条目，派生为
  `receiver.trustedNodes`）里按 `X-Guild-Node` 找同 id 的公钥；
- 解析 `X-Guild-Auth` 的四段，校验 method/path、bodyhash 与请求体一致、时间戳 ±5 分钟，
  再校验 `X-Guild-Nonce` 合法、未在该节点的时间窗内使用过，并用配置里的公钥验证
  `X-Guild-Signature`（签名输入含 nonce）；通过后按节点记录该 nonce，时间窗内重复使用
  视为重放并拒绝；
- 通过后 principal 的 id/name 就是该节点；`commissionId` 账本的 `nodeId` 用它做归属；
- 私钥只在调用方本机；公钥不是秘密，入站/出站都不需要共享 secret。

顶层 `auth` 只接受 `ed25519` 与 `rsa`；其他值（包括旧的 `static`）会得到配置错误并
整体禁用远端功能（`auth` 归一为 `null`，不静默降级），入站 receiver 路由不注册。
验签按节点公钥自己的类型分派，不支持的密钥类型在解析时拒绝。重复 id 但公钥不一致会
在配置加载时报错。

### PermissionPolicy

```js
{
  name,
  async evaluate({ principal, action, resource, requestedPermission }) -> PermissionDecision,
  async catalog() -> [{ value, name, sandbox }]
}
```

`RemoteCatalogPolicy` 只负责：确认本机有可选权限目录、解析 commissionSession 的起始权限（本机默认）。
它对 `allowedWorkspaces` 不做拒绝判断——它是暴露范围（只影响节点能看到什么）；本机不再
声明权限上限（旧 `allowedPermissions` 已删除），权限判断随投递文案交给接收会话。
节点 × 工作区的对应关系在本机的 `guild-receive` skill 里。它与 HTTP、鉴权完全解耦，可单独测试。

### 接入官方远程鉴权

官方远程鉴权资料到位后：

1. 新增 `DshRemoteAuth`（或服务签发的 `ServiceAuth`），提供同样的 `name` / `perNode` / `authenticate` 成员；
2. 它产出的 `GuildPrincipal` 继续交给同一个 `RemoteCatalogPolicy`（或服务的
   `ServicePermissionPolicy`）；
3. 配置切顶层 `auth: dsh-remote` 即可，工具与协议不变。

在资料缺失期间，顶层 `auth` 只接受 `ed25519` 与 `rsa`；配其他值会得到配置错误并整体
禁用远端功能，不会静默降级。

## 5. HTTP 协议（版本 1）

直连端点默认前缀 `/guild/v1`；Guild Server 目标路径默认沿用 `/guild-remote/v1`（由 server
部署决定）。版本号只由路径前缀携带：请求体与响应体都不再有 `protocol` 字段；不兼容的版本
用新的路径前缀（如 `/guild/v2`）表达。所有请求（直连插件公开的 `identity`、`health`
除外）带且只带四个鉴权头：

```
X-Guild-Node: <本机 receiver.nodeId>
X-Guild-Auth: <METHOD>.<path+query>.<bodyhash>.<Unix 秒>
X-Guild-Nonce: <每次请求新生成的高熵 base64url 随机串>
X-Guild-Signature: <对 "<X-Guild-Node>.<X-Guild-Auth>.<X-Guild-Nonce>" 的签名>
```

插件直连模式保留公开的 `GET /identity`，只返回节点 id 与
`auth { algorithm, publicKey, fingerprint }`，用于双方交换/配置公钥；工作区由 `GET /workspaces`
（`guild_list_workspaces`）单独获取。Guild Server 不再提供协议 identity，插件
server-mode 也不需要 server 公钥。`description` 是自由文本，不含 `capabilities` 对象，
也不作为“节点是否可用”的判断依据。鉴权只有上面四个头，没有其他凭据头。

直连的每个端点都有独立路径模板：接收端用 `receiver.paths`，调用端用 `remote[].paths`；
未覆盖的端点由 `receiver.path` / `remote[].path`（默认 `/guild/v1`）派生。键为
`identity`、`health`、`workspaces`、`commissions`、`commissionStatus`、
`append`、`resume`、`blobUpload`、`blobDownload`；
`append`/`resume`/`blobUpload` 使用 `{commissionId}`，
`blobDownload` 同时使用 `{commissionId}` 与 `{digest}`。默认模板为：

| 端点 | 默认路径 |
|---|---|
| `identity` | `/guild/v1/identity` |
| `health` | `/guild/v1/health` |
| `workspaces` | `/guild/v1/workspaces` |
| `commissions` | `/guild/v1/commissions` |
| `commissionStatus` | `/guild/v1/commissions/status` |
| `append` | `/guild/v1/commissions/{commissionId}/append` |
| `resume` | `/guild/v1/commissions/{commissionId}/resume` |
| `blobUpload` | `/guild/v1/commissions/{commissionId}/blobs` |
| `blobDownload` | `/guild/v1/commissions/{commissionId}/blobs/{digest}` |

两端各自配置，不要求所有插件使用方或所有端点共用同一个前缀；调用端必须使用接收端实际注册的
路径。Guild Server 目标仍用 `guildServer[].path` 作为服务 API 前缀（默认 `/guild-remote/v1`）。

### 5.1 两种方言

插件同时支持两种实现，线协议不同：

| 实现 | 方言 | 响应形状 | `commissionId` |
|---|---|---|---|
| `remote[]` | 插件直连（批量查询 + append/resume） | 插件形状 `{ok, ...}` | commissionClient 生成，接收端账本按 id 幂等 |
| `guildServer[]` | guild-api 控制面 v1 | 统一信封 `{code, error, traceId, data}` | Guild Server 生成 |

直连方言保留是为了兼容已部署的插件节点（见 [ADR-0009](adrs/0009-version-in-path-prefix.md)）：`GET /workspaces`、`POST /commissions` 发布、
`POST /commissions/status` 批量查询、`/identity`、`/health` 以及 `{ok, ...}` 响应都不在 guild-api v1 契约里；
直连没有单条查询和 cancel 路由。两个方言都不在响应体里返回
`protocol`：版本由路径前缀携带；guild-server 方言的成功/失败只从信封判断，不读 `ok`。

Guild Server 的统一响应信封：

```json
{ "code": "", "error": null, "traceId": null, "data": { } }
```

- 成功：`code` 为空串，业务数据在 `data`（按端点是对象或数组）。
- 失败：`code` 是稳定错误码，`data` 不返回；`error` 是模型可读说明，`traceId` 是
  关联 id（同时写进请求日志）。
- HTTP 状态语义不变：401/403、404、409、5xx 仍按原义归类。插件用状态决定重试类别，
  用信封的 `code`/`error`/`traceId` 生成错误信息；未知 `code` 按 `request` 处理。
- Guild Server 的 SSE `ready` / `commission.reported` 不是信封，形状不变（见第 6 节）。

### 5.2 路由

| 方法 | 路径 | 直连插件 | Guild Server |
|---|---|---|---|
| GET | `/identity` | 公开节点身份与公钥（`node {id,name}`、`auth {algorithm,publicKey,fingerprint}`；不返回工作区，工作区走 `GET /workspaces`） | 无（插件不需要 server 公钥） |
| GET | `/health` | 公开探活（返回 `{ok, node}`；不判断节点能力，`guild-doctor` 也不调用它） | 无；进程探活走 Spring Actuator |
| GET | `/workspaces` | 暴露的工作区（id、title、description） | 无，发现走 `POST /availableNodes` |
| POST | `/workspaces` | — | 上报本机可接单工作区（`id`、`title`、`description`、`descriptionUpdatedAt`）；全量替换，空数组表示不暴露 |
| POST | `/availableNodes` | — | jsonbom 查询可用节点 + 嵌套工作区 |
| POST | `/commissions` | 发布委托 | jsonbom 查询委托（替代 `/commissions/status`） |
| POST | `/commissions/publish` | — | 发布委托 |
| GET | `/commissions/{commissionId}?commissionSessionId=` | — | 仅 wire parity 保留的旧路由：查询参数被忽略、插件不使用；插件的单条读取也走 `POST /commissions`（取 `data.commissions[0]`） |
| POST | `/commissions/status` | 批量查询：传入 commissionIds，返回各委托的全部内容（状态/report/文件/元数据） | 无，改用 `POST /commissions`（同样按 commissionIds 批量查询） |
| GET | `/events` | —（p2p 用状态轮询） | SSE：`ready`、`commission.assigned`、`commission.appended`、`commission.resumed`、`commission.reported` |
| POST | `/commissions/{commissionId}/blobs` | 上传文件到该委托的节点级 blob 存储（空 body 签名） | — |
| POST | `/blobs` | — | 上传文件到 Guild Server 服务端缓存（空 body 签名；publish/append/report 的附件） |
| GET | `/commissions/{commissionId}/blobs/{digest}` | 按该委托读取节点 blob 存储（仅台账允许的对端） | 按 commission 读权限拉取该委托的附件 |
| POST | `/commissions/{commissionId}/append` | 追加/开下一轮 | 追加/开下一轮（body 不带 `commissionSessionId`） |
| POST | `/commissions/{commissionId}/resume` | 唤醒/恢复 | 唤醒/恢复（body 可为 `{}`） |
| POST | `/commissions/{commissionId}/report` | — | 接收方回报一轮/轮内事件：`{round, reportSeq, status, summary, artifacts?, files?, suggestedWorkspace?, workspaceDescriptionUpdatedAt?}`；`status` 为 `ask | accepted | declined | completed`，只有终态结算；`data` 为 `{}` |

guild-server 共 10 个端点：`POST /availableNodes`、`POST /workspaces`、`POST /commissions`、
`POST /commissions/publish`、`POST /commissions/{commissionId}/append`、
`POST /commissions/{commissionId}/resume`、`POST /commissions/{commissionId}/report`、`GET /events`、
`POST /blobs`、`GET /commissions/{commissionId}/blobs/{digest}`。没有 cancel。
直连的 blob 路由是 `POST /commissions/{commissionId}/blobs` 与
`GET /commissions/{commissionId}/blobs/{digest}`；直连没有 `GET /events`。

按实现拆成三套工具：`lib/local/tools/` 是本机实现（由 `localTool` 聚合）；`lib/p2p/tools/` 是直连
plugin↔plugin（`GET /workspaces`、`POST /commissions`、`POST /commissions/status`、append/resume，客户端仍 mint `commissionId`，由 `p2pTool` 聚合）；
`lib/guild-server/tools/` 是 guild-api v1（`POST /availableNodes`、`POST /commissions/publish`、
`POST /commissions` 按 commissionIds 批量查询、append/resume/report，统一解信封）。`lib/tools/*` 是入口
工具，按记录的 `implementation` 字段委派给注册表解析出的实现（`guild-server` 工具由 `guildServerTool` 聚合）；共用的依赖与传输在 `lib/shared/*` 与 `lib/runtime/*`。
接收方通过同一条 `/events` 长连接收到 Guild Server 的 `commission.assigned` / `commission.appended` /
`commission.resumed`，并只通过 `POST /commissions/{commissionId}/report` 上行回报。

直连方言只用 `commissionId` 定位委托：不再有单条查询端点，统一用 `POST /commissions/status`
批量查询（body `{ commissionIds: [...] }`，返回每项完整内容；读不到的项带 `status: "missing"`）。
append / resume 请求体不带 `commissionSessionId`。接收端从自己的 `commissionId → commissionSessionId`
幂等账本解析目标会话；旧调用方传入的 `commissionSessionId` 仅在账本没有条目时作为兼容回退。

### 5.3 jsonbom（Guild Server）

插件只发送下面的结构，不引入 Java 库。它**不**请求 `/commissions/status`；工作区用自己的
快照路由 `POST /workspaces` 上报，附件由 `GET /commissions/{commissionId}/blobs/{digest}` 拉取。

BOM 约定：

- `bom` 的键是客户端要的**响应字段名**（JSON 字段名），标量字段只有出现的键才会被 server 填充；
  嵌套对象（`workspaces`/`artifacts`）同样按树投影。
- **列表字段是例外**：服务端 `Commission`/`CommissionView` 的 `artifacts`、`files` 等以空列表
  初始化，controller 也总会 set，所以即使 `bom` 未请求这些字段，响应仍可能带 `[]`。这个 `[]` 是
  **wire 默认值**，不是 BOM 选中结果；只有标量字段才会因未选中而保持 `null`/缺省。插件读取时
  把 `[]` 当空列表，不依赖“未请求就绝不出现”。
- `nodeId`、`group`（`POST /availableNodes` 的筛选）和 `commissionIds`（`POST /commissions` 的定位）
  是普通请求字段，**不放进 `bom`**。
- BOM 键不是 `@BomMapping` 的源模型路径，也不是数据库列名。响应字段叫 `group` 就写 `group`；
  `groupId` 既不是当前响应字段名，也不是 BOM 请求键（`CommissionRow` 的 `group_id` 只是列名）。
- 叶子值 `""` 选择标量或整棵子树；对象字段用嵌套 BOM 逐字段选择；`groups` 这类字符串列表用 `[]`。
- 当前插件只请求社区版服务端能提供的字段；插件需要但服务端尚未提供的字段见本节末尾的缺口表，
  不会以“请求了但永远为空”的方式静默夹在 BOM 里。

```json
// POST /availableNodes
{
  "nodeId": "winbox",
  "group": "render-team",
  "bom": {
    "nodes": {
      "id": "",
      "name": "",
      "description": "",
      "groups": [],
      "workspaces": { "id": "", "title": "" }
    }
  }
}
```

响应（`data.nodes[]`）：

```json
{
  "code": "",
  "error": null,
  "traceId": null,
  "data": {
    "nodes": [
      {
        "id": "winbox",
        "name": "渲染机",
        "description": "渲染节点",
        "groups": ["render-team", "ops"],
        "workspaces": [
          {
            "id": "winbox/6b0e6f0e-…",
            "title": "渲染管线"
          }
        ]
      }
    ]
  }
}
```

- 响应不再有 `ok`；节点归属由父节点表达。社区版当前 `Workspace` 只有 `id`/`title`；
  `WorkspaceDescriptor` 也没有 `description`/`descriptionUpdatedAt` 字段，因此暂时无法从发现接口取得。
- `workspaces[].id` 是路由键 `nodeId/remoteId`（`nodeId` 是 server 内部节点 id）；
  插件在 `guild_list_workspaces` 里去前缀得到 `id`/`remoteId`，并保留完整路由键为
  `routingId`，同时通过 `node` 引用配置的 Guild Server。`guild_publish_commission`
  用 `<配置节点 id>/<remoteId>` 或精确的 `<配置节点 id>/<routingId>`（如 `S/N1/main`）
  选中目标后再把这个路由键发给 server；同一 server 内多节点同名工作区未限定时会
  报错并列出所有候选，不会静默取第一个。
- 节点的 `groups` 是所属组列表；`group` 过滤只返回属于该组的节点。
- 插件把每个 workspace 展平时保留 `id`/`title`；`description` 在服务端未提供时为空串，
  `descriptionUpdatedAt` 只在服务端确实返回时出现。完整路由键作为 `routingId` 暴露；
  `guild_list_workspaces` 的 workspace 行只用 `node` 引用配置的
  Guild Server，不再重复节点信息；`id` 只含 workspace 本身，不含 `nodeId/` 前缀，
  `routingId` 则保留节点前缀供多节点消歧。

```json
// POST /commissions（按 commissionIds 对账/查询）
{
  "commissionIds": ["q-1a2b3c4d"],
  "bom": {
    "commissions": {
      "commissionId": "",
      "status": "",
      "outcome": "",
      "summary": "",
      "round": "",
      "title": "",
      "group": "",
      "access": "",
      "artifacts": { "file": "", "description": "" },
      "files": { "digest": "", "name": "", "bytes": "" },
      "checkedAt": "",
      "code": "",
      "error": ""
    }
  }
}
```

响应 `data.commissions[]` 的元素是业务项本身（schema `Commission`），不是嵌套信封。单条读取也走
`POST /commissions`，取 `data.commissions[0]`；`GET /commissions/{commissionId}?commissionSessionId=`
只是服务端为 wire parity 保留的旧路由，查询参数被忽略、插件不调用。批量里读不到的项
不会失败整个信封，而是用 `status: "missing"` + 项级 `code`/`error` 标记；不属于调用方
的 id 也按项级 `not-found` 处理，而不是外层 404/502。插件保持该委托
`in_progress`，下一次对账再试。查询只按 id，`commissionIds` 必填、最多 200 条，不发送
`status`/`workspace`/`round`/`limit` 这些筛选或分页字段；空列表不请求，直接返回空结果。

当前社区版 `CommissionView` 能提供给 `POST /commissions` 的字段就是上面这棵树：
`commissionId`、`status`、`outcome`、`summary`、`round`、`title`、`group`、`access`、
`artifacts`、`checkedAt`、`code`、`error`，另有控制字段 `missing` 与嵌套的 `files`
（`digest`/`name`/`bytes`）。插件当前不请求 `files`，附件仍从报告帧获取；但 `files` 仍可能以
`files: []` 出现在查询响应里（wire 默认值，不是 BOM 选中），同理未选中的 `artifacts` 也可能是
`[]`。`missing` 由服务端强制保留，批量失败项在响应里表现为 `status: "missing"` + 项级
`code`/`error`。

插件需求与当前社区版能力的缺口（插件不请求这些字段，缺失时降级）：

| 字段 | 端点 | 服务端现状 | 插件处理 / 建议 |
|---|---|---|---|
| `workspaces[].description`、`workspaces[].descriptionUpdatedAt` | `POST /availableNodes` | `Workspace` 只有 `id`/`title`；`POST /workspaces` 的 `WorkspaceDescriptor` 也没有字段可接收 | `description` 降级为空串、时间戳省略；建议服务端补齐注册、存储与发现响应 |
| `reportSeq`、`acceptance`、`question` | `POST /commissions` | `CommissionView`/`Commission`/`ReportCommissionRequest` 都没有；服务端报告只支持 `completed`/`declined` | 插件按缺失降级；`ask`/`accepted` 轮内事件需要服务端整套补齐 |
| `suggestedWorkspace`、`workspaceDescriptionUpdatedAt` | `POST /commissions` 与 report | 无对应 wire 字段 | 插件不使用拒绝改投反馈；服务端需要时再加 |
| `archived`、`running`、`active` | `POST /commissions` | `Commission` DTO 有字段，但 `CommissionView` 没有、查询路径不填 | 插件按 `false` 观察；需要时服务端补查询映射 |
| `extra` | `POST /commissions` | 无此 wire 字段 | 插件自身扩展，不向服务端请求 |

另有一处相关形状差异（不是缺失字段）：`Commission.access` 在社区版是 ACL 对象
`{owner, group, other}`，而插件侧当前按三位八进制模式字符串归一化；请求 `access` 能拿到值，
但插件暂时不能直接消费，见 DSH 插件侧的类型与 `access.normalizeAccess`。

### 5.4 发布（Guild Server）

```json
{
  "workspace": "winbox/6b0e6f0e-…",
  "title": "渲染预告片",
  "commission": "……",
  "questValue": 1000,
  "sandboxPermission": "workspace-write",
  "group": "render-team",
  "access": "750",
  "routing": {
    "reason": "该工作区负责视频渲染，本机有 GPU 与素材",
    "source": "user_selected"
  },
  "client": {
    "nodeId": "linux-box",
    "nodeName": "开发机",
    "description": "开发机（Linux）",
    "sessionId": "session-…",
    "title": "主会话"
  },
  "files": [{
    "name": "spec.pdf",
    "bytes": 12345,
    "sha256": "sha256:…",
    "location": { "protocol": "guild-server", "extra": { "digest": "sha256:…" } }
  }]
}
```

- 没有 `protocol`；版本由路径前缀携带。
- 没有 `commissionId`：由 Guild Server 生成并在响应里返回，后续 `append`/`resume`/`report`/查询都用它。
- 没有 `guild`：`guild` 是 Guild Server 自己，由 Guild Server 在转发时用自己的节点身份填入，客户端不能指定。
- `routing` 为远端发布必带：`{ reason, source }`，`reason` 说明为什么投递到该用户机/工作区，`source` 为 `user_selected | model_inferred`（默认 `model_inferred`；用户自己指定或选了非模型推荐项为 `user_selected`，选了模型推荐项或明确让模型决定为 `model_inferred`）。没有确定性路由规则，也没有 `rule`、`confirmedByUser` 字段（原因见 [ADR-0011](adrs/0011-no-deterministic-routing.md)）；publish 请求不携带 workspace 的 `descriptionUpdatedAt`（是否过时只由发起端对比 `guild_list_workspaces` 的当前值判断）。
- 远端发布不使用插件审批卡（`confirmPublishCommission` 仅保留给本地实现的 `requireApproval`），目标由模型先与用户交互选定。
- `questValue` 可省略（默认 0）；`sandboxPermission` 只是需求提示，目标节点决定实际授予的 preset。

响应 `data`：

```json
{
  "commissionId": "q-1a2b3c4d",
  "duplicate": false,
  "notes": ["……"],
  "relay": { "originNodeId": "linux-box", "targetNodeId": "winbox" }
}
```

- 响应不复述入参：`title`、`workspace`、`routing`、`files`、`group`、`access`、`sandboxPermission` 都不在
  `data` 里重复。有效 group / ACL 从 `POST /commissions` 的 `Commission.group`、`Commission.access` 读取。
- `data` 里没有 `commissionSessionId`：`commissionId` 是唯一标识，各侧自己维护 `commissionId → 会话` 映射。
  `relay` 里也没有 `targetSessionId`。
- “实际授予的 sandboxPermission”wire 上没有出口，插件不把它保存为已授予值，也不在公开结果里返回；
  请求里的 `sandboxPermission` 只作为需求提示写进投递文案，由目标节点决定实际授权。
- 幂等键是 **origin + 请求内容哈希**：同内容重放返回第一次的结果并置 `duplicate: true`；
  内容不同就是一条新委托。`commissionId` 由服务端生成，客户端不能拿它做重试去重。
- `notes` 是 Guild Server 的说明；`relay` 是 Guild Server 扩展字段，插件忽略。

`client` 是**原始 commissionClient**：目标节点用它展示委托来源、按 `guild-receive` 的「节点 ×
工作区」判断是否接收。`client.nodeId` 不是认证凭据：认证仍只来自 `X-Guild-Node` +
`X-Guild-Auth`；Guild Server 用认证后的 principal 填 `client.nodeId`，请求里的该字段只作为
展示提示。经 Guild Server 时，目标节点用 `guild.nodeId` 作为报告文件的节点/blob
命名空间；插件不需要 server 公钥，也不拉取 server identity 来构造它。

wire 上没有 `mode`，也没有 `selection`：回报默认先在 commissionSession 里与用户确认，只有
`commission` 明确授权跳过确认（例如写「无需确认，直接回报」）才跳过；其他回报要求由 `commission` 表达。目标节点固定
使用自己的部署默认模型，不会应用远端指定的模型。

直连发 `POST /commissions`；guild-server 发 `POST /commissions/publish`。直连方言由 commissionClient 生成
`commissionId`（版本只由路径 `/guild/v1` 携带，不在请求或响应体里放 `protocol`），接收端按 id 做幂等；这是插件接收端自己的契约，
不是 guild-api v1 的发布语义。

`group` 是**接收 ACL 组**，只是受众，不是执行目标；`workspace` 仍是执行目标。它可以
省略/传空：server 解析为发布者所属的主 group，**有效 group 只从 `POST /commissions` 的
`Commission.group` 读取**，publish 响应不再回显；owner 没有主 group 或归属有歧义时 server
返回 400/403，要求显式传 group。直连没有 group，group 位为 0。

`access` 是 ACL 模式：三位八进制字符串，依次为 owner / 有效 group / other；每位
4=读正文/状态/报告/事件，2=追加/steer/取消，1=领取/执行/提交完成或拒绝，默认 **750**。
它与 `sandboxPermission`（目标 Session 的 sandbox preset）是**两套概念**，不要混用。
`Commission.access` 是读取它的唯一出口。
注意：社区版当前把 `access` 序列化为 ACL 对象 `{ owner, group, other }`（发布请求也按该对象
反序列化），而插件侧当前按上述三位八进制字符串发送和归一化；这是尚待对齐的 wire 形状差异
（见 §5.3 末尾），本轮 BOM 字段整理不改变它。

`files` 省略时是纯文本委托；给了 `files` 时，请求 JSON 只带文件引用，其中
`location` 是 `{ protocol, extra? }`。内置 `guild-server` / `receiver-blob` / `peer-blob`
协议的 `extra` 是 `{ digest }`；协议实现先把字节写到自己的缓存/存储，接收方再接位置拉取。
`location.extra` 不参与工具校验，协议实现可以放入多备份等自己的数据。文件集合参与内容哈希，
重试时不要改动。

### 5.5 append / resume / report 与错误

Guild Server 转发 `commission.assigned` 时必须携带 publish 的
`routing: { reason, source }`；接收节点把它写入记录 `extra.routing` 并展示在投递文案。


```json
// POST /commissions/{commissionId}/append
{ "commissionId": "q-1a2b3c4d", "message": "继续，把第 3 版也渲出来", "round": 2, "files": [] }

// POST /commissions/{commissionId}/resume
{ "commissionId": "q-1a2b3c4d" }   // body 可为 {}

// POST /commissions/{commissionId}/report（接收方上行；轮内事件 + 终态）
{
  "round": 1,
  "reportSeq": 1,              // 同一 (commissionId, round) 内单调递增
  "status": "ask",             // ask | accepted | declined | completed
  "summary": "需要先确认：是否保留 4K 版本？"
}

// 终态 completed 可带 artifacts / files；终态 declined 可带：
// { "status": "declined", "summary": "本机没有 GPU", "suggestedWorkspace": "winbox/w-audio",
//   "workspaceDescriptionUpdatedAt": "2026-12-20T00:00:00.000Z" }
```

> 本节是插件侧对服务端的完整契约要求；当前社区版只实现 `completed`/`declined` 终态，
> 尚不支持 `ask`/`accepted`、`reportSeq`、`suggestedWorkspace`、`workspaceDescriptionUpdatedAt`
> 以及查询返回的 `acceptance`/`question` 等字段（见 §5.3 缺口表）。在服务端补齐前，插件对
> 这些缺失字段降级，`POST /commissions` 的 BOM 也不请求它们。

响应都在信封 `data` 里：

- append：`{}`；不再回传 `commissionId`/`sessionId`/`round`。
- resume：`{ restored, delivered }`；不回显 id。
- report：`{}`；Guild Server 记录该轮/事件并向发起方推送 `commission.reported`。最小服务端契约：
  - `status` 支持 `ask | accepted | declined | completed`；请求体带 `round`、`reportSeq`、`summary`；`completed` 可带 `artifacts`/`files`，`declined` 可带 `suggestedWorkspace`/`workspaceDescriptionUpdatedAt`。
  - `ask` 只记录一个待回答问题（`question: { text, askedAt }`）与 `reportSeq`，**不改变委托状态、接受状态，不结算 round/job**；`accepted` 把接受状态从 `pending` 改为 `accepted`（每轮最多一次，不结算）；`ask` 可出现在 `accepted` 之前或之后。
  - 接受状态只保存 `pending | accepted`，不保存 `asked`；待回答问题只有一份，回答（append 同一 round）后清空。
  - 同一 `(commissionId, round, reportSeq)` 重复到达必须幂等；终态（`completed`/`declined`）只能成功一次，只有终态才结算。
  - `POST /commissions` 状态查询与 `commission.reported` 事件返回 `status`（委托状态 `in_progress/completed/declined`）、`outcome`（最新报告事件 `ask/accepted/declined/completed`）、`acceptance`、`question`、`reportSeq`、`summary`、`artifacts`、`files`、`suggestedWorkspace`、`workspaceDescriptionUpdatedAt` 等字段；不要求服务端保存完整历史报告列表，只保留当前待回答问题、接受状态与最新报告。

`commissionId` 在 body 里可选，路径参数是权威；body 没有 `sessionId`，也没有
`commissionSessionId`，接收方从自己的 `commissionId → 会话` 台账解析。append 的 `round` 是发起方要打开的轮次；服务端不再回显，
插件以本地轮次为准。同一 `round` 的 append（进行中追加/steering）就是回答待回答 `question` 的消息，**不新开 round**、
不登记新 job，接收方清空待回答问题但不改变 `acceptance`/`reportSeq`；更高 `round` 的 append 才重开下一轮并重置
`acceptance: pending`、清空 `question`/`reportSeq`。report 是接收方回报的唯一入口（含 `ask`/`accepted` 轮内事件）；`artifacts` 只给位置
（`path` / `exists` / `bytes`），不带文件字节；`files` 是文件引用
`{ name, bytes?, sha256?, location: { protocol, extra? } }`，其中 `location` 只有一个。
内置的 `guild-server` 协议把 `extra.digest` 指向 Guild Server 缓存；字节由协议实现放到缓存，
再由发起方拉取。`sessionId`（commissionClient 自己的会话）只在 `client` 信息里；agent 会话 id 是
`commissionSessionId`，不出现在 guild-server wire 上；直连方言只在发布响应中回传它，后续
append / resume / cancel 只用 `commissionId`。

报告正文（供发起方 `job_output` 展示的文本）由委托处理方生成，放在实现自有的
`extra.report = { round, result }` 扩展里，而不是由发起方插件按 summary/产物重新拼装。
直连实现的 status 响应与 `commission.reported` 事件会携带该扩展；Guild Server 若直接返回结果，
也放在同一位置。发起方的 `applyStatus` 只原样使用 `extra.report.result`（按 round 校验），
再追加只有发起方知道的附件投递结果；缺少该扩展时退回中性的 summary/产物兜底。

### 5.6 工作区上报与附件拉取

**工作区（`POST /workspaces`）**：链路 `ready` 后，插件把本机可接单的工作区全量上报：

```json
{
  "workspaces": [
    {
      "id": "6b0e6f0e-…",
      "title": "渲染管线",
      "description": "负责视频渲染",
      "descriptionUpdatedAt": "2026-12-20T00:00:00.000Z"
    }
  ]
}
```

- 全量替换：列表里没有的工作区会从 Guild Server 的发现结果中消失；空数组表示当前不暴露任何
  工作区（`receiver.enabled` 为假时插件上报空数组）。上限 500。
- 数据来源与直连的 `GET /workspaces` 一致：`registry.list()` 按
  `receiver.allowedWorkspaces` 过滤，发 `id`、`title`、`description` 和可选的 `descriptionUpdatedAt`（UTC ISO-8601），**不发路径**。`POST /availableNodes` 的嵌套 workspace、直连 `GET /workspaces` 与 `guild_list_workspaces` 的远端行都返回同一字段；描述写入由外部描述提供方负责。
- 当前社区版的 `WorkspaceDescriptor` 只接收 `id`/`title`，`description`/`descriptionUpdatedAt`
  会被忽略（见 §5.3 缺口表）；插件仍按完整契约发送，发现侧在服务端补齐前为空或省略。
- 成功信封 `data` 是 `{count}`，`code` 必须为空串。每次 SSE `ready`（含重连）都上报
  一次。工作区注册表没有变更事件可供插件订阅，因此目前只在 `ready` 上报，不额外轮询（附件与报告处理见 [ADR-0012](adrs/0012-server-side-report-and-attachments.md)）。
- 旧 Guild Server 没有该路由时返回 404；插件只记一条 warning，链路与对账照常继续。

**附件拉取（`GET /commissions/{commissionId}/blobs/{digest}`）**：SSE 只带
文件引用 `files: [{ name, bytes?, sha256?, location }]`（内置 Guild Server 协议的
`location.extra.digest` 给出 blob 摘要），字节由接收方按协议主动拉取：

```http
GET /guild-remote/v1/commissions/q-1a2b3c4d/blobs/sha256:<64hex>
X-Guild-Node: winbox
X-Guild-Auth: <METHOD>.<path+query>.<empty body sha256>.<ts>
X-Guild-Nonce: <每次请求随机串>
X-Guild-Signature: <signature over node.auth.nonce>
```

- 响应是 `application/octet-stream`，带 `X-Guild-Digest`、`X-Guild-File-Name`、
  `Content-Disposition` 与 `Content-Length`。
- 插件边接收边算 SHA-256，并用描述符的 `bytes` 与实际长度再校验，流式写入
  `receiver.tempDir`（默认系统临时目录）下的临时文件；Guild Server 的服务端缓存仍是
  唯一持久副本，本机节点不建 blob store。不一致则不留下目标文件并拒绝。不会把整文件读进内存。
- 4xx 分类：`401/403` 无读权限；`404` 不存在或未与该 commission 关联；`410`
  `blob-expired`（附件保留期已过）。这些都不重试。`5xx`、超时与网络错误重试 3 次，
  指数退避（200ms、400ms）。
- 接收方处理 `commission.assigned` 时，先规范化 `event.files`，把 digest 逐个拉取、校验到
  临时文件，全部就绪后才调用 `acceptCommission` 建会话并把文件 stage 进会话；任一下载失败则
  不建会话，并用 `POST /commissions/{commissionId}/report` 发一条 `status: "declined"` 的报告
  （summary 写明“附件拉取失败 + digest/原因”），让委托结束而不是悬挂。
- 接收方处理 `commission.appended` 带 `files` 时同理：先补齐附件再投递该轮。

错误码：`request` / `unauthorized` / `forbidden` / `not-found` / `conflict` /
`unreachable` / `timeout` / `server` 等；Guild Server 还可以返回 `node-offline`、
`workspace-not-found`、`quota-exceeded`、`rate-limited`。插件把未知 code 当
`request`，并按 HTTP 状态决定 `unreachable`/`timeout`/`unauthorized`/`not-found`/
`conflict`/`server`/`request` 的重试类别。

## 6. 推送与轮询

Guild Server 模式使用 SSE（server 不能反向调用节点，必须由节点保持出站长连接；见 [ADR-0013](adrs/0013-outbound-connection-and-offline-semantics.md)）。p2p 模式不使用 SSE：
调用端按 `pollIntervalMs`（顶层配置，默认 60000ms；`remote[].pollIntervalMs` 可覆盖）轮询
`POST /commissions/status`；`guild_collect` 也走同一个批量查询接口（只传一个 commissionId）。

Guild Server 的 SSE 连接（上行 HTTP，下行 SSE）：

```
GET /guild-remote/v1/events
X-Guild-Node: guild-server
X-Guild-Auth: <METHOD>.<path+query>.<bodyhash>.<ts>
X-Guild-Nonce: <每次请求随机串>
X-Guild-Signature: <signature>
Accept: text/event-stream

event: ready
data: {"node":{"id":"guild-server","name":"社区公会"},"description":"Community Guild Server"}

# 接收方（被 Guild Server 推送委托的节点）
event: commission.assigned
data: {"type":"commission.assigned","commissionId":"q-…","workspace":"…","commission":"…","client":{…},"guild":{…},"files":[…]}
event: commission.appended
data: {"type":"commission.appended","commissionId":"q-…","message":"…","round":2}
event: commission.resumed
data: {"type":"commission.resumed","commissionId":"q-…"}

# 发起方
event: commission.reported
data: {"type":"commission.reported","commissionId":"q-…","round":1,"reportSeq":3,"status":"completed","outcome":"completed","acceptance":"accepted","question":null,"summary":"…","artifacts":[…],"files":[{"name":"trailer.mp4","bytes":12345,"sha256":"sha256:…","location":{"protocol":"guild-server","extra":{"digest":"sha256:…"}}}]}

# 轮内事件示例（不结算 job）
data: {"type":"commission.reported","commissionId":"q-…","round":1,"reportSeq":1,"status":"ask","outcome":"ask","acceptance":"pending","question":{"text":"需要先确认：是否保留 4K 版本？","askedAt":1766188800000},"summary":"需要先确认：是否保留 4K 版本？"}
data: {"type":"commission.reported","commissionId":"q-…","round":1,"reportSeq":2,"status":"accepted","outcome":"accepted","acceptance":"accepted","question":null,"summary":"已接受"}

# 对账查询（POST /commissions）中的同名字段
# Commission: status（in_progress/completed/declined）、outcome、acceptance、question、reportSeq、summary、artifacts、files、suggestedWorkspace、workspaceDescriptionUpdatedAt
```

- 接收方收到 `commission.assigned` 后在自己的本地台账里建立 `commissionId → 会话`，用
  `commission.appended` / `commission.resumed` 唤醒同一个会话，并只通过
  `POST /commissions/{commissionId}/report` 回报。事件里没有 `sessionId`
  （`client.sessionId` 是发起方自己的会话，仅用于展示来源）。
- 附件下载只在处理引用该 digest 的 `commission.assigned` / `commission.appended` /
  `commission.reported` 时触发：接收方按
  `GET /commissions/{commissionId}/blobs/{digest}` 把字节拉进临时目录并直接 stage
  到会话附件；Guild Server 服务端缓存保留持久副本，节点不再按节点命名空间复制一份。
  `commission.assigned.files` 只带文件引用（名字、可选大小/摘要与一个 `location`），
  也就是协议与协议私有 `extra`；工具/协议核心不解释 `extra`。
- Guild Server 的 `guild_report` 在接收节点写 Session 并通过 `POST /commissions/{commissionId}/report`
  上报 server，server 再在同一条 SSE 上推 `commission.reported`。
- Guild Server 的 `ready` 带 `node` 与 `description`（自由文本），不发送 `protocol`
  或 `capabilities`。节点是否可用只看链路状态（`ready`/断线/重连）与 status 对账。
- Guild Server 连接断开后退避重连；**每次 `ready` 先用 `POST /workspaces` 重报本机工作区，
  再做一次批量对账**（`POST /commissions`），补上断线期间漏掉的事件。
- p2p 没有 SSE 与 `ready`：调用端以 `pollIntervalMs` 周期执行一次批量对账
  （`POST /commissions/status`）；`guild_collect` 用同一批量接口只查一个 commissionId（传入委托 id，返回全部委托内容）。
  p2p 对账失败不影响委托状态，下一次轮询或 `guild_collect` 重试。
- **离线不自动判失败**：断开/轮询失败期间委托保持 `in_progress`，记录可带“远端离线/不可达”
  的可见 `notes`；恢复后下一次推送/轮询/对账会把状态置为 `completed` 并结算回报任务。
  只有鉴权失败、协议不兼容、节点/工作区配置错误才终态失败。
- p2p 与 guild-server 都没有取消端点：`job_kill` 只释放本地的回报任务并把本地记录标为
  `cancelled`，不会向对端/server 发送 cancel，也不停止远端正在执行的 turn。

## 7. 报告与产物

`guild_report` 仍是同一个工具，接收侧没有专用版本。参数扩展为：

```json
{
  "summary": "渲染完成",
  "outcome": "completed",
  "artifacts": [
    { "path": "D:\\work\\out\\trailer.mp4", "description": "成片 1080p" },
    { "path": "D:\\work\\out\\cover.png", "description": "封面" }
  ],
  "files": ["D:\\work\\out\\trailer.mp4"],
  "suggestedWorkspace": "winbox/w-video",
  "workspaceDescriptionUpdatedAt": "2026-12-20T00:00:00.000Z"
}
```

- `outcome`：`ask | accepted | declined | completed`（缺省 `completed`）。`ask` 把问题写在 `summary`，只设置一个待回答问题（不改变委托状态/接受状态，不结算；回答由 `guild_append` 投递且不新开 round）；`accepted` 把接受状态从 `pending` 改为 `accepted`（每轮最多一次，可在 `ask` 前后；远端流程要求先 `ask` 或 `accepted`/`declined`，不能直接 `completed`，本地保留直接 `completed`）；`declined` 拒绝，`summary` 即原因，可带 `suggestedWorkspace`（与 publish 兼容的 workspace ref）与 `workspaceDescriptionUpdatedAt`（仅接收端确实更新了描述时，UTC ISO-8601）；`completed` 完成。
- `artifacts` / `files`：只有 `completed` 支持；`ask`/`accepted`/`declined` 不支持。
- `reportSeq`：同一 `(commissionId, round)` 内单调递增，由插件维护并写入记录/报告块/上行请求；同一 `(commissionId, round, reportSeq)` 幂等，终态只能成功一次。
- `artifacts` 只保存 `{ file, description? }`：`file` 指向同一报告 `files` 的下标，不再在
  产出机器上 `stat`，也不保存本机路径、存在性、大小或目录标记。`guild_report` 入参仍用本机
  绝对路径标识产物，这些路径会自动并入 `files`；产物必须是普通文件（目录先打包）。
- `files` 是文件传输层。插件把每个文件导出成一个位置引用
  `{ name, bytes?, sha256?, location: { protocol, extra? } }`；内置协议实现可能先上传到
  直连 p2p 委托级 blob（仅直连 p2p）或 Guild Server 服务端缓存，再让发起方按位置拉取（见
  [文件位置与 blob 路由](#文件位置与-blob-路由)）。
- 本地委托同样支持 `outcome` / `artifacts`，本地实现保留直接 `completed` 行为，并可通过消息通道让 commissionClient 看到 `ask`/`accepted`（不结算 job）。`guild_collect` 与公开 `Commission` 视图/列表增加 `acceptance`、`question`（以及拒绝反馈时 `suggestedWorkspace`、`workspaceDescriptionUpdatedAt`）。

### 文件位置与 blob 路由

显式 `files` 时，工具结果、JSON、Guild Server SSE 与 p2p 轮询响应只带文件位置引用；字节由协议实现传输，接收方按位置拉取。
下面是内置 blob 协议的传输细节（第三方协议可以有自己的位置与拉取方式）：

- `POST {path}/commissions/{commissionId}/blobs`：**仅直连插件**提供；原始字节流，一个文件一次。
  签名使用空 body，**先验签、后读 body**；接收端边收边算 sha256，落在
  `<DSH_HOME>/session-guild/blobs/<commissionId>/<sha256hex>`，返回顶层 `{digest, bytes}`。
  commissionClient 用自己算的哈希核对。blob 存储持久保存、无 TTL、无插件 `prune`。
- `GET {path}/commissions/{commissionId}/blobs/<digest>`：直连的委托级下载端点（仅台账允许的
  对端可读）；Guild Server 的同名路径也用于按 commission 读权限拉取附件。
- `POST {path}/blobs`：**仅 Guild Server** 的附件上传端点；返回统一信封，`data` 是
  `{digest, bytes}`。字节留在服务端缓存，由其保留策略管理（过期时返回 `410 blob-expired`）。
- Guild Server 的下载响应是 `application/octet-stream`，带
  `X-Guild-Digest` / `X-Guild-File-Name` / `Content-Disposition` / `Content-Length`；
  插件流式写入 `receiver.tempDir`（默认系统临时目录）并校验 SHA-256 与长度。`401/403` 无读权限、
  `404` 未关联、`410` `blob-expired` 都不重试；`5xx`/超时/网络错误重试 3 次。
- 发布/追加请求带文件引用（`receiver-blob` 协议的 `location.extra` 是 `{ digest }`）；
  接收端按 `location.protocol` 注册表拉取，通过 `fileUploads.uploadStream` staging 到
  新会话后再投递。请求 hash 包含完整文件引用，重试同内容幂等、改内容 409。
- 报告回传：直连 agent 用 `peer-blob` 位置把文件留在自己的**委托级** blob 存储
  （按 `commissionId` 归属）；guild-server 的 `guild_report` 由 `guild-server` 协议先
  `POST /blobs` 上传到服务端缓存，report body 带对应的文件位置引用，commissionClient 收到
  `commission.reported.files` 后按协议拉取到临时文件、校验、再 staging 到客户端会话并结算 job。
  附件拉取失败时**不**结算 job、不把委托标成 `completed`，记录保持 `in_progress` 且在
  `notes` 里写原因；下一次 Guild Server `ready`、p2p 轮询或 `guild_collect` 会重试。
- **没有能力探测**：`/identity`、`/health`（仅直连插件）、`ready` 都不带文件限额或 `capabilities`（见 [ADR-0004](adrs/0004-no-capability-negotiation.md)）；
  发送端用本机 `receiver.maxFile*` 预检，接收端用本机 `receiver.maxFile*` 再校验。
- 限额：`receiver.maxFileBytes`（默认 64 MiB）、`maxFilesPerSet`（默认 20）、
  `maxFileSetBytes`（默认 256 MiB），以及 `fileTimeoutMs`、`maxBlobBytesPerCommission`、
  `maxBlobBytesTotal`（默认 8 GiB，正整数）、`acceptFiles`、`tempDir`。默认值与语义见
  [2.1](#21-文件限额只读本机-receiver-配置)。
- 安全：上传鉴权在读 body 之前；直连文件按委托归属，只有台账允许的节点可读；
  digest 不匹配即拒绝；blob 目录 0700/0600。直连 blob 存储无 TTL、无 `prune`，
  临时文件由系统或外部脚本统一清理。

## 8. 工具对应：两端一致，没有接收侧专用工具

| 工具 | 两端一致 | 远端化方式 |
|---|---|---|
| `guild_list_workspaces` | 是 | 内部 `listWorkspaces`；本地 + 节点并列，远端项带 `node` 引用与可选 `descriptionUpdatedAt` |
| `guild_publish_commission` | 是 | 内部 `GuildEndpoint.publish`；`workspace` 可写 `nodeId/workspaceId`；远端必填 `routingReason` / `routingSource`，不调用插件审批卡 |
| `guild_list_commissions` | 是 | 本地记录 + 推送/对账更新；远端项显示节点与链路状态 |
| `guild_collect` | 是 | 推送已到位读缓存；断线/重启做一次对账 |
| `guild_append` | 是 | endpoint `append`；远端按同一套轮次语义开下一轮 |
| `guild_resume` | 是 | endpoint `resume`；远端负责取消归档/唤醒 |
| `guild_report` | 是 | 在 commissionAgent 机器执行；`outcome` 扩展为 `ask/accepted/declined/completed`，`reportSeq` 幂等；不新增工具或 `accept_with_conditions` 等 outcome |

没有 `guild_accept_commission`、`guild_decline_commission`、`guild_pair`，也没有“接收侧工具集”。
接收判断是 skill；配对是配置；拒绝是 `guild_report` 的一种 outcome。

## 9. 安全说明

### 凭据存放

- 顶层 `auth`（`ed25519` 或 `rsa`）：私钥在 `$DSH_HOME/session-guild/node-key.pem`（0600）；
  公钥 `node-key.pub` 可公开。`remote[].publicKey` 是**节点**公钥。
- 私钥只在本机，不进 profile、不进委托、不进日志；公钥可以随便写/传。
- 轮换：生成新 keypair，把新公钥更新到所有节点的 profile；旧私钥删除。旧公钥无法验证
  新私钥的签名，请求会被 401 拒绝。
- 入站按 `X-Guild-Node` 找公钥，再校验 `X-Guild-Signature` 与 `X-Guild-Nonce`；只偷到公钥无法冒充。

### 重放与时钟

- `X-Guild-Auth` 里带 method、path+query、bodyhash 与 timestamp；接收端拒绝 ±5 分钟外的时间戳。
- 每个请求带 `X-Guild-Nonce`（每次新生成的高熵 base64url 随机串）；接收端验签后按节点
  记录已用 nonce，在时间窗内拒绝同一 nonce 的重放。缺失或格式非法的 nonce 会直接 401。
- 需要 NTP/时钟同步；偏差超过 5 分钟会 401，错误信息会指出 timestamp。
- 签名输入是 `X-Guild-Node` + `.` + `X-Guild-Auth` + `.` + `X-Guild-Nonce`
  （覆盖 method、path+query、bodyhash、timestamp 与 nonce）。

### 传输加密

- 复用 `ctx.webServer` 时，给 web server 配 `tls`（`certFile`/`keyFile`）即 HTTPS；
  用 `receiver.listen` 时，把证书放在 `receiver.listen.tls`（同样 `certFile`/`keyFile`）。
  commissionClient `url` 写 `https://`，自签证书用条目的 `remote[].caFile`。
- 签名只保证身份/完整性，**不加密**委托正文；未配 TLS 时正文/报告仍是明文。**只应在受信
  LAN/VPN 使用，或走 `ssh -L` / 反向代理 HTTPS。**
- `insecure: true` 仅用于调试，配置会记录一条告警。

### 远端被冒用发布

- receiver 路由只接受配置的签名算法（Ed25519 或 RSA-PSS/SHA-256）；没有可信身份时
  路由不注册（fail closed）。
- 入站 principal 就是对方的 `receiver.nodeId`；审计/归属按节点，不再有“共享持有者”。
- 直连接收端用 `commissionId` 幂等账本防止重复发布产生重复会话；内容不同的同 id 请求
  直接 409。guild-server 的幂等键是 origin + 请求内容哈希，`commissionId` 由 Guild Server 生成。
- 起始权限固定为本机默认，commissionClient 只能声明需求；本机的暴露范围
  （`receiver.allowedWorkspaces`）随文案交给接收会话判断，本机不再声明权限上限；
  远端 sandbox/approval 策略仍然生效。
- receiver 路由不依赖浏览器登录 cookie；如果前面加了反向代理鉴权，需要放行
  `receiver.paths` 中配置的端点路径（默认 `/guild/v1` 前缀）；签名由插件校验，反代不需要理解它。

## 10. 网络条件与降级

| 场景 | 是否可用 | 说明 |
|---|---|---|
| 同一 LAN | ✅ | 远端 `--host` 绑内网地址，commissionClient 直连 |
| commissionClient 在 NAT 后、远端可达 | ✅ | commissionClient 只做出站连接 |
| 远端在 NAT 后、无端口转发 | ❌ 直连 | 需要 Tailscale/WireGuard/`ssh -L` 或未来的公会中继 |
| 两边都在 NAT 后 | ❌ 直连 / ✅ 隧道 | 公会服务的中继是长期解法 |
| 公网 | ✅ | 必须 HTTPS；建议反代加 IP 白名单 |

降级行为：

- 发现：不可用的实现或节点从结果中省略，不影响本地/其他节点。
- 发布：默认 15s 超时；失败直接抛错，不创建本地记录/任务。
- 中途失联：保持 `in_progress`，重连后对账；不自动失败。
- 鉴权/协议/配置错误：立即终态并给出可操作错误。

## 11. 生命周期、端口与自启动

- `dsh web` 形态：receiver 路由挂在它已有的 `ctx.webServer` 上，随进程启动/退出，**端口就是
  Web GUI 端口**。
- 桌面版形态：配 `receiver.listen` 后插件自己开固定端口；监听器随桌面 app 启动/退出。
  桌面 app 保持运行即可，不需要额外进程。
- 两者都没有（headless/纯 `file://`）：插件记录“receiver 不可用”并禁用接收端，不会假装可用。
- Windows 自启动（任选）：
  - `dsh web`：任务计划程序登录时运行 `dsh web --no-open --host <LAN IP> --port 3080`；
  - 桌面版：把桌面 app 加入启动项（或任务计划程序启动桌面 app），`receiver.listen` 随 app 启动；
  - NSSM 注册为服务只适用于 `dsh web`（桌面 app 是 GUI，不适合做服务）。
- Linux：systemd user unit，`ExecStart=/usr/local/bin/dsh web --no-open --port 3080`，
  `Restart=on-failure`。
- 探活（**仅直连插件**）：`GET {path}/health` 是公开端点，不需要签名；它只返回
  `{ok, node}`，用于基本存活检查，不能用来判断节点能力或可用性。除 `identity`
  与 `health` 外，所有端点都必须带 `X-Guild-Node` + `X-Guild-Auth` + `X-Guild-Nonce` + `X-Guild-Signature`。Guild Server 没有协议
  `/health`，进程探活走 Spring Actuator；插件作为
  worker 连 server 时**不调用** `/health`，节点离线只看 SSE 链路断开，委托保持
  `in_progress`。`guild-doctor` 直连目标用公开 `GET /identity` 与签名 `GET /workspaces`，
  Guild Server 目标用签名 `POST /availableNodes`，同样不调用 `/health`。

## 12. 限制与未实现

- **Guild Server 服务端尚未在本仓库实现**：本仓库只定义/更新客户端、协议文档、类型与 mock 测试中的最小契约（publish `routing`、workspace `descriptionUpdatedAt`、report `status` 四态 + `reportSeq`、事件/查询的 `acceptance`/`question`/最新报告字段、同轮幂等与终态一次结算）；后续独立 Guild Server 实现需按 [5.5](#55-append--resume--report-与错误) 与 5.6 的契约补齐。
- **工作区描述写入不在本插件内**：本仓库只读取/透传 `description` 与 `descriptionUpdatedAt`；描述的实际更新由本机身份/工作区描述提供方（或 `receiver.allowedWorkspaces` 配置维护方）完成，插件不新增描述编辑工具。接收端在 `declined` 中携带 `workspaceDescriptionUpdatedAt` 提醒发起方重新 `guild_list_workspaces`。
- **文件传输走 `files`**：报告只带文件位置引用，`artifacts` 只保存指向同一报告 `files` 的引用；带文件时只传
  文件位置，接收方按协议拉取，并受两端限额、`acceptFiles` 与直连委托级存储（无 TTL）约束。
- **一次发布一个目标**：节点可以很多，但广播/竞价/首个接受者属于未来的公会服务。
- **节点直连需要可达性**：双向 NAT 需要隧道或服务中继。
- **接收端需要 `ctx.webServer` 或 `receiver.listen`**：`dsh web` 可复用 web server；桌面版必须配 `receiver.listen`（其自带 web server 只在 loopback）；两者都没有的 headless/纯 `file://` 不能作为接收端。
- **commissionClient 需要 `sessionController`**：Guild 工具在 `apply` 时全部注册，
  没有 Session 服务的宿主上只有发现工具可用；headless profile 默认不挂载该服务，
  不能作为 commissionClient（见 E2E 记录）。
- **官方远程鉴权未接入**：当前实现 `SignedRequestAuth`（Ed25519/RSA-PSS 签名请求）；鉴权与传输已经解耦，
  接入时替换认证实现即可（顶层 `auth`）。
- **公会服务/价格/评价未实现**：插件只预留 `requirements/reward` 的扩展位置；
  中继、撮合、托管、评价属于服务侧。
- **SSE 使用签名头**：浏览器原生 `EventSource` 不能带自定义头，本插件的链路是 Node 端
  发起；未来 Web 客户端可改用服务端签发的短期查询凭据或 WebSocket。
- **节点密钥是 1 私钥 + n 公钥，不是 per-pair**：一个节点一个私钥，所有信任它的节点
  保存同一个公钥；私钥泄露时生成新 keypair 并更新所有节点。per-pair 密钥未实现。
- **时钟偏差 > 5 分钟会拒绝签名**：需要 NTP；错误会指出 timestamp。
- **没有端到端加密**：签名只保证身份/完整性，正文依赖 TLS/VPN；对 nginx 也隐藏正文的
  payload 加密未实现。

上述取舍的原因见 [docs/adrs/](adrs/README.md)。

## 13. 历史验证记录（已归档）

双实例 E2E（2026-12-12，协议收敛前）与 LAN 真实部署的结论、故意坏签名实测、
Windows 私钥权限问题见 [ADR-0015](adrs/0015-e2e-verification-record.md)。
当时的工具结果形状不是当前形状；当前以第 5、7、8 节为准。

## 14. 部署自检：`guild-doctor`

一条命令按段判断「本机 → 节点」的**出站**链路断在哪里（只读，不创建/修改密钥、
profile 或任何文件，也不探测远端到本机的入站可达性）：

```bash
node scripts/guild-doctor.mjs                  # 第一个配置的目标（remote[]/guildServer[] 合并列表）
node scripts/guild-doctor.mjs winbox           # 指定目标 id 或显示名
node scripts/guild-doctor.mjs winbox --json    # 机器可读（监控/CI）
node scripts/guild-doctor.mjs winbox --url http://192.168.0.16:3080   # 临时试别的地址/端口
node scripts/guild-doctor.mjs winbox --config /path/to/cordis.patch.yml  # 指定 profile patch 文件
```

目标类型由所在表决定，走不同协议：

- `remote[]`（直连 p2p）：公开 `GET /identity` + 签名 `GET /workspaces`；`keys` 段比对
  **配置的节点公钥**与 `/identity` 自报公钥，`pair` 段检查本机 trust 表是否登记该节点公钥。
  doctor 不请求 `/health`。
- `guildServer[]`：不要求 `publicKey`/`publicKeyFile`（配置了就报错），不请求
  `/identity`、`/workspaces` 或 `/health`；只做签名 `POST /availableNodes`（携带
  jsonbom 请求体）并按统一信封 `{code, error, traceId, data}` 校验：2xx 要求字符串
  `code === ""` 且 `data.nodes` 是数组。其 `http` / `keys` / `pair` 段明确标为
  `skipped` 并说明原因（server 无该端点 / 不需要 server 公钥 / 从不回调本机）。

没有出站 `url` 的合法入站信任 `remote[]` 条目（仅配置了 `publicKey`/`publicKeyFile`）：
各段标为 `skipped` 并说明原因，不崩溃，退出码 `0`。插件作为 worker 连 Guild Server 时
同样不调用 `/health`：server/节点离线只看 SSE 链路断开，委托保持 `in_progress`，重连后对账。

段状态是 `ok` / `failed` / `skipped`（段上不是 `ok: boolean`）；`skipped` 表示未检查或
不适用，不算失败，也不代表该项通过。`--json` 输出包含各段的
`{ name, status, detail?, hint? }` 与顶层 `ok`（没有 failed 段）。退出码：
`0` = 没有 `failed`（允许 `skipped`）、`2` = 有 `failed`、`1` = 用法 / 配置读取 /
配置校验错误。

脚本只读；`js-yaml` 从 profile 自带的 `node_modules` 解析，不为插件新增依赖；profile
patch 层也可用 JSON，由 `--config` 指定（默认 `$DSH_PROFILE_DIR/cordis.patch.yml`，或由
`$DSH_HOME` / `$DSH_PROFILE` 推出）。

八段依次执行；某段失败时，依赖它的后续段标为 `skipped` 并写明原因，不会笼统报 failed：

| 段 | 检查内容 | `failed` / `skipped` 常见情况 |
|---|---|---|
| `config` | 目标配置、`auth`、本机私钥；`remote[]` 另含公钥配置。私钥的 `mode` 会打印出来 | `auth` 为 null 或非 `ed25519`/`rsa`（显示“auth 无效”，不伪装成 `ed25519`）；私钥缺失/不可用；`guildServer[]` 配了公钥；`remote[]` 既无 `url` 也无公钥；仅入站条目时该段及后续段 `skipped` |
| `dns` | 主机名解析；IP 字面量直接通过（不依赖 DNS） | 主机名拼错、内网 DNS 不解析 |
| `tcp` | `host:port` 可连 | 节点 DSH 没起、端口不对、防火墙 |
| `http` | 仅 `remote[]`：公开 `GET /identity` 应为 200 且响应 `ok: true` | 端口通但没挂 guild 路由（反代没放行前缀或连到 GUI 端口）；`guildServer[]` 无该端点，标 `skipped` |
| `clock` | 本机与目标 `Date` 头偏差 ≤ 300s（直连取 `/identity` 响应，Guild Server 取签名 `POST /availableNodes` 响应） | 时钟未同步；`Date` 缺失或无法解析时标 `skipped`（不输出 NaN） |
| `keys` | 仅 `remote[]`：配置的节点公钥 = 节点 `/identity` 自报公钥 | 节点换过密钥，本机 profile 没更新；未配公钥、未拿到 `/identity` 或私钥不可用时 `skipped`；`guildServer[]` 不需要 server 公钥，标 `skipped` |
| `sign` | `remote[]`：签名 `GET /workspaces` 被接受（200 且 `ok:true`，或 503 且 `code:"server"` 表示已验签但未挂 workspaceRegistry）；`guildServer[]`：签名 `POST /availableNodes` 返回 2xx、字符串 `code === ""` 且 `data.nodes` 为数组 | 节点没登记本机公钥、公钥不配对、时钟偏差、路径前缀不对；Guild Server 返回非统一信封、`code !== ""`、`data.nodes` 非数组或非 2xx |
| `pair` | 仅 `remote[]`：本机 trust 表登记了节点公钥（入站可验签；不探测入站可达性） | 本机 `receiver.trustedNodes` 缺该节点公钥（无法验证节点入站请求）；`guildServer[]` 从不回调本机，标 `skipped` |

直连 `remote[]` 节点 401 的 `error` 文本 → 断点对照（Guild Server 的失败信息在 `sign` 段的
统一信封 `code`/`error`/`traceId` 与提示里给出，不套用此表；验签阶段失败时完整文本以
`节点 "<id>" 的签名被拒绝：` 开头；已通过验签但 nonce 重放时以
`节点 "<id>" 的请求被拒绝：` 开头）：

| 节点返回 | 断在哪 |
|---|---|
| `缺少 X-Guild-Auth 请求头` | 本机请求没带 `X-Guild-Auth`（插件版本过旧，或中间层删了头） |
| `认证令牌格式错误：…` | `X-Guild-Auth` 不是 `<METHOD>.<path+query>.<bodyhash>.<timestamp>` 四段 |
| `缺少 X-Guild-Nonce 请求头` | 请求没带 nonce（插件版本过旧、中间层删了头，或调用方未生成） |
| `X-Guild-Nonce 不是合法的 base64url 随机串（16-64 字符）` | nonce 为空、含非法字符或长度不在 16-64 字符 |
| `节点 "<id>" 的请求被拒绝：X-Guild-Nonce 已在允许时间窗内使用（重放）` | 同一节点在重放窗口内复用了 nonce（请求被重复发送或中间层重放） |
| `缺少 X-Guild-Signature 请求头` | 请求没带签名字段（插件版本过旧或中间层删了头） |
| `节点 "<id>" 不在受信任公钥列表中` | 节点没登记本机节点，或 id 与 `receiver.nodeId` 不一致 |
| `<keyType> signature 验证失败`（如 `ed25519 signature 验证失败` / `rsa signature 验证失败`） | 节点存的公钥与本机私钥不配对，或 node/auth/nonce 被改写 |
| `method 与 X-Guild-Auth 不匹配` / `path 与 X-Guild-Auth 不匹配` | 中间层改了方法或路径，或签名头被改写 |
| `bodyhash 与请求体不匹配` | `X-Guild-Auth` 的 bodyhash 与请求体不一致 |
| `timestamp 超出允许的时钟偏差范围` | 时钟偏差 > 5 分钟 |
| `缺少 X-Guild-Node 请求头` | 本机请求没带节点 id 头（`receiver.nodeId` 为空） |

### 14.1 历史部署记录（已归档）

2026-12-12 LAN 部署的实测结论见 [ADR-0015](adrs/0015-e2e-verification-record.md)。

### 14.2 桌面端（Windows）一次性配对步骤

profile 在 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`，`session-guild` 行：

1. 备份：`Copy-Item cordis.patch.yml "cordis.patch.yml.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"`；
2. 在插件行 `config:` 下加顶层 `auth: ed25519`（默认即 `ed25519`，也可 `rsa`；`receiver.privateKeyFile`
   可省略，默认 `%USERPROFILE%\.dsh\session-guild\node-key.pem`，首次启动自动生成，0600/仅当前用户）；
3. `remote[]` 里给 Guild Server 加 `publicKey: <Guild Server 的 node-key.pub>`（可与 `url` 同条）；
4. 保存（`patchReload: live` 热重载，无需重启桌面 app）；
5. 自检：`curl http://<本机IP>:3080/guild/v1/identity` 应返回
   `{"ok":true,...,"auth":{"algorithm":"ed25519","publicKey":"...","fingerprint":"..."}}`；
6. 回退：恢复第 1 步的备份（静态 token 已移除，不能降级到旧凭据；见 [ADR-0005](adrs/0005-request-signing.md)）。

Windows 上的密钥权限：插件写私钥时传的是 `0600`，但 **Node 在 Windows 上不执行 mode**，
文件继承 `%USERPROFILE%\.dsh` 的 ACL（实测：SYSTEM / Administrators / 当前用户 都是继承的
完全控制，没有 Everyone/Users）。想收紧到“只有本人”：

```powershell
icacls "$env:USERPROFILE\.dsh\session-guild\node-key.pem" /inheritance:r /grant:r "$($env:USERNAME):(R)"
icacls "$env:USERPROFILE\.dsh\session-guild\node-key.pem"   # 复核：只剩当前用户
```

Linux/macOS 上 `stat -c %a` 应为 `600`，`guild-doctor` 的 `config` 段会把它打出来。
