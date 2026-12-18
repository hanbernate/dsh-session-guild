---
name: guild-remote
description: 配置并诊断两台 DSH 节点之间的远端 guild 链路——身份密钥、接收端路由、p2p/guildServer 实现、listen、首条通过验签的委托，以及 401/403/超时/离线排查。首次发布远端委托前或节点不可达时加载。
whenToUse: 首次配对、配置 auth/remote/guildServer/receiver、交换公钥、验证链路，或排查 401/403/超时/离线。
---

# 远端配对：配置、验证与排错

`dsh-session-guild` 的远端能力让一台 DSH 把委托投递到**另一台 DSH** 上新建的普通会话。
没有公会服务器、没有中继、没有共享数据库：两个节点直连，各自配置信任对方；两端的会话、
工作区、权限、沙箱都由各自的本机策略决定。工具之间的流转见 `guild-workflow` skill。

远端只是“谁能执行”的一种可达面：委托本身不因为跨机而改变形状。commissionAgent 仍是那台机器上的
会话所代表的智能——人可以自己做，可以指挥 agent，也可以两者协作；commissionClient 只关心目标、验收
和回报。配对配置回答的只是“两边的委托能不能互相送达”。

## 心智模型

- **一对多信任**：每个节点一个私钥（ed25519 或 rsa，由顶层 `auth` 决定），所有信任它的
  节点保存同一个**公钥**。私钥不出本机。
- **出站 + 信任** 都在 `remote[]`：条目带 `url` 就能出站调它，带 `publicKey`/`publicKeyFile`
  就同时是入站信任（派生为 `receiver.trustedNodes`），两者至少给一个。
- **入站本机身份** 在 `receiver`：自己的 `nodeId`/`nodeName`、私钥、监听方式；
  信任的节点公钥不再单独配置，由 `remote[]` 里带公钥的条目派生。
- **Guild Server 实现** 在 `guildServer[]`：`url` 必填，不允许 `publicKey`/`publicKeyFile`
  （server 不反向调用本节点）。
- **双向**要两边都配齐：出站与信任各写进本机的 `remote[]`（`url` 出站、`publicKey`
  入站信任），本机接收身份写在 `receiver`。
- 配对完成的判据不是一次握手，而是**两边各收到过对方的一封委托**。

## 首次配对清单

两端都需安装并启用 `dsh-session-guild`（远端链路在 DSH 0.3.0-rc.1+ 上验证通过）。

**接收端**（被投递的一方）：

```yaml
- id: session-guild
  config:
    auth: ed25519                # 本节点签名算法：ed25519（默认）或 rsa
    receiver:
      enabled: true
      nodeId: winbox                # 节点 remote[].id 必须等于这个值
      nodeName: 渲染机
      privateKeyFile: ~/.dsh/session-guild/node-key.pem   # 省略即用默认路径
      listen: true                  # 桌面版必须显式开：它自带 web server 只监听 loopback
      # allowedWorkspaces: [remote-e2e]   # 可选白名单；不写表示不限制
    remote:                        # 只作入站信任：省略 url；要出站时在同一张表补 url
      - id: guild-server
        name: 开发机
        publicKey: <Guild Server 的公钥>
```

`listen: true` 自动选一个非 loopback IPv4、端口默认 3080；也可以
`listen: { host: 192.168.1.20, port: 3099 }`。省略 `listen` 时复用 `ctx.webServer`——
`dsh web` 可以，桌面版不行；headless / 纯 `file://` 宿主两者都没有，**不能当接收端**。
`receiver.enabled: true` 还要求 `remote[]` 至少有一条带 `publicKey` 的条目，否则配置报错。

**commissionClient**：

```yaml
- id: session-guild
  config:
    remote:
      - id: winbox                  # = 节点 receiver.nodeId
        name: 渲染机
        url: http://192.168.1.30:3080
        publicKey: <渲染机的公钥>
    # 想让节点也能投进来，同样加 receiver 段（enabled: true、nodeId、listen 等）
```

**公钥怎么拿**：

1. `$DSH_HOME/session-guild/node-key.pub` 是本机公钥（一行 base64url），首次启动时生成；
   日志也会打印 `session-guild: <auth> identity <fingerprint> ...`（`ed25519`/`rsa`）。
2. 或公开端点 `GET <url>/guild-remote/v1/identity`，返回 `publicKey` + `fingerprint`，无需鉴权。

公钥不是秘密，直接贴进节点 profile；**没有 token 需要传给对方**。没有 node:crypto 签名能力
的旧宿主不能接入本协议：鉴权只有请求签名（`auth: ed25519` 或 `rsa`），旧版静态 token 已移除。

## 验证链路

1. **本机起到**：`curl -s "${DSH_WEB_URL:-http://127.0.0.1:3080}/guild-remote/v1/identity"` 返回
   `{"ok":true,...,"node":{...}}`。
   签名 `GET /health` 只属于**插件直连节点/`guild-doctor`**；Guild Server 没有这个
   协议端点（进程探活走 Spring Actuator），插件连 server 时也不要调用它。文件限额与
   节点能力不从它读取（限额只读各自本机 `receiver` 配置）；节点离线只看 SSE 链路断开。
2. **信任生效**：`guild_list_workspaces` 能列出 `nodeId/workspaceId`；列不出来说明连不上或签名被拒。
3. **发第一封**：`guild_publish_commission`，`workspace: "winbox/<workspaceId>"`，
   权限 `workspace-write`，委托写一个一分钟能完成的小任务（例如在工作区根目录写 19 字节的
   `guild-e2e.txt`）。注意：工作区要在**对方给本节点声明的接收范围**内，否则第一封就会被
   按 `guild-receive` 拒收（`declined`），而不是收到回报。另外远端按它的默认权限启动，
   需要写文件时先确认那边默认权限够，或在 `commission` 里请那边的人放行。
4. **收回报**：收到回报通知后优先用该委托的 `jobId` 调用 `job_output` 直接读取结果；job 已消失或
   需要与节点对账时，再用 `commissionId` 调用 `guild_collect` 补读。确认 `commission.status` 与
   `report` 里的 `summary`、`artifacts`、`files`。
5. **反向**：在节点向本机投一封。两边都收到过对方的委托，配对完成。

## 远端专有约束

- `workspace` 用 `nodeId/workspaceId`。
- 节点只暴露工作区**名称**，不暴露路径；暴露哪些是对方的配置项。所以“列表里有”不等于
  “本节点能发”——对方按它 `guild-receive` skill 里的「节点 × 工作区」对应关系判断，
  不对应就会 `declined`。没暴露的工作区在工具层解析不到 ref，不要凭空猜 id。
- **权限由接收端决定，不由 commissionClient 指定**：commissionSession 一律用接收端的 `defaultPermissionPreset`
  启动（插件默认 `read-only`），**永不继承**commissionClient 会话的权限；投递里的 `sandboxPermission` 只是
  需求声明，需要更高权限时由那个会话里的人放行。
- `receiver.allowedWorkspaces` 是接收端的**暴露**声明，会写进投递文案，由接收侧判断是否接；
  本机不再声明权限上限（旧 `allowedPermissions` 已删除），也不在传输层拒绝，不会返回 403。
- 远端没有人能临时放权，任务实际按接收端默认权限执行。需要写文件等更高权限时，要么改
  接收端的 `defaultPermissionPreset`，要么在 `commission` 里请那边的人在该会话中放行。
- 报告经 commissionClient 持有的 SSE 链路推回；节点离线时 commission 保持 `in_progress` 并附说明，
  恢复后按需对账，**不会自动判失败**。
- 产物默认只回传接收端绝对路径与存在性/大小；把路径也写进 `guild_report` 的 `files`
  时，工具只传文件位置（一个 `{ protocol, extra? }`），接收方按对应文件协议拉取；
  多备份与协议特有数据放在 `extra`，工具不校验。文件限额只读本机 `receiver.maxFile*`：
  发送端预检、接收端按自己的配置再校验。

## 排错

| 现象 | 多半是 | 处理 |
|---|---|---|
| 401 未知节点 / 找不到公钥 | 节点 `remote[].id` ≠ 本机 `receiver.nodeId`，或公钥没配 | 对齐 id；重新贴公钥 |
| 401 fingerprint 不匹配 | 节点换了 keypair，旧公钥没更新 | 用新 `.pub` 更新所有节点 |
| 401 timestamp | 时钟偏差 > 5 分钟 | 两端开 NTP 对时 |
| 401 nonce | 同一请求被重放（手工 curl 重发） | 让插件生成新请求，别手抄 |
| 委托被 `declined`，理由是范围/权限 | 接收端的暴露范围或按其默认权限的判断，这次请求超出 | 和对方确认范围，或改接收端声明；这不是 403 |
| 404 commission / session | 接收端台账过期（默认 7 天），或 commissionId 不属于该节点 | 重新发布 |
| `ECONNREFUSED` / 超时 | 接收端没开监听（桌面版常见）、端口不对、防火墙、NAT | 设 `receiver.listen`，核对 url 与端口；跨 NAT 需隧道或中继（未实现） |
| `guild_list_workspaces` 看不到节点 | 连接或鉴权失败，或 `remote[]` 条目被配置校验丢弃 | 看启动日志中 `session-guild:` 开头的警告 |
| 远端会话加载不到 `guild-receive` | 节点插件是旧版，未随包带 skill | 升级节点插件；投递文案已带最小规则兜底 |

## 限制

- 文件默认只给路径；显式 `files` 才交付字节，且工具只带位置引用，接收方按协议拉取
  （内置协议把字节放在本机/节点 blob 或 Guild Server 缓存）。无端到端加密（签名只保证
  身份与完整性，正文靠 TLS/VPN）。
- 一次发布一个实现：没有广播、竞价、撮合或评价。
- commissionClient 需要 `sessionController`；接收端需要 `ctx.webServer` 或 `receiver.listen`。
- 节点密钥是 1 私钥 + n 公钥，不是 per-pair；私钥泄露就换 keypair 并更新所有节点。
