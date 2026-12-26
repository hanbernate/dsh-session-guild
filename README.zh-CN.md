# dsh-session-guild

[English](README.md) | 中文

把任务委托给一个全新的普通会话：由它自己完善方案、在自己的上下文里完成细节，完成后先
把结果给你看，你确认后再把摘要带回原会话——原会话只留目标和结果。委托全程有一条可追踪
的记录。

> **状态：公测版（0.0.3）。** `master` 分支对应最新稳定版本，`<version>.x` 版本分支
> （当前 `0.0.x`）对应最新开发版本；0.0.3 在 `0.0.x` 上开发，可以从本地路径安装，或按
> `beta` 标签发布（在发布 0.0.3 之前，npm 上的 `beta` 仍是 0.0.2）。beta 之间
> 工具契约仍可能变化。0.0.3 新增**跨机委托**：
> 可以把委托发布到另一台机器上的 DSH，远端仍是普通会话、可从侧栏打开，报告与产物引用
> 通过 Guild Server SSE 或 p2p 状态轮询收回。详见 [docs/remote.md](docs/remote.md)。

## 术语

- **commission（委托，不是佣金）**：一次委托任务，`commissionId` 是它的唯一标识。
- **commissionClient（简称 client）**：发起委托的会话（即你正在对话的这个会话）。
- **commissionAgent（简称 agent）**：处理委托的那个 agent；它工作在 commissionSession 里。
- **commissionSession**：由 `guild_publish_commission` 新建的、承接 commission 的普通会话。

## 与标准 subagent 的对比

标准 subagent 模式要求主会话先完成设计和计划；subagent 通常只负责执行，人很少
介入，主会话必须一直维持这些上下文。公会把分工反过来：

| | 标准 subagent | commissionAgent 子会话 |
|---|---|---|
| 主会话 | 完成设计与计划 | 只定目标和需求 |
| 设计在哪里完善 | 主会话 | commissionSession |
| 人的介入 | 委派后较少介入 | 可以直接在 commissionSession 里介入 |
| 主会话上下文 | 很大 | 相对较小 |

像冒险者公会一样：你贴出委托，插件新开一个普通会话；执行计划由 commissionSession 自己决定，
需要写权限时你放权；完成后默认先在本会话把结果给你确认，再按你的确认回报给发起委托的
会话；只有委托正文明确授权跳过确认（例如写「无需确认，直接回报」）时才跳过。

回报纪律默认是「先在本会话确认再回报」；要跳过确认或增加其他要求时，直接写进 `commission`。
插件不再追加或解析回报模式，投递的需求就是调用方写下的原文。

这三者不互斥：**workflow 编排的是步骤**，每一步的执行者可以是一次工具调用、一个 subagent，
或者一封委托。一封委托的 commissionAgent 内部也可以跑自己的 workflow。唯一的组合约束是异步——
委托的结果稍后回来（`guild_collect` 刻意不阻塞），所以 workflow 可以发起一步委托，
但不要在同一次编排里死等，结果留到后续轮次回收。

## 两个场景

### 1. 任务属于另一个工作区

仓库、插件、服务或路径在另一个工作区。把委托发过去，由那个工作区自己的会话去读、去跑、
去改；本会话不跨过去动手，只收摘要。

### 2. 本会话不需要细节

任务就在当前工作区，但会话已经很长，或者你不想在这里跟进方案和执行细节。委托会在同一个
工作区里并列开一个子会话：方案、读过的文件、改动都留在那边，这边只留目标和摘要。

## implementation（0.0.3）

委托工具通过实现注册表分派。`local`、`p2p`、`server` 是随插件发布的内置实现；其他插件可以注入 `sessionGuild` 服务并调用 `registerImplementation()` 注册自己的实现。实现用稳定的 `kind` 和模型可见的 `label` 标识，每个实现拿到的是一套受限的上下文 API，而不是插件的内部 runtime。详见 [docs/contracts.md](docs/contracts.md)。

## 跨机委托（0.0.3）

目标机器和当前机器都装本插件后，两台 DSH 可以**相互**发布委托。远端新建的仍是普通会话：
它出现在那台机器的侧栏里，人可以打开、插话、改权限；插件只负责把需求送过去、把报告收回来。

配置分四节：顶层 `auth`（本节点签名算法）、`remote[]`（直连插件↔插件实现与入站信任）、
`guildServer[]`（Guild Server 实现）与 `receiver`（接收端入站路由）。commissionClient 填 `remote[]`，
接收端开 `receiver`（只配一边也能单向发布）：

```yaml
# commissionClient（Guild Server）
- id: session-guild
  config:
    auth: ed25519                                  # 本节点签名算法：ed25519（默认）或 rsa
    receiver:
      enabled: true
      nodeId: guild-server
      nodeName: 开发机
      privateKeyFile: $DSH_HOME/session-guild/node-key.pem
      listen: true                                 # Guild Server 也接收桌面端的第一封委托
    remote:                                        # 直连实现：url 出站调用，publicKey 作为入站信任
      - id: winbox
        name: 渲染机
        url: http://<桌面IP>:3080                  # 回程委托需要桌面端地址
        publicKey: <win 的 node-key.pub>

# 接收端（桌面端）
- id: session-guild
  config:
    auth: ed25519
    receiver:
      enabled: true                                 # 要求 remote[] 里有带 publicKey 的条目，或有 guildServer[]
      nodeId: winbox
      nodeName: 渲染机
      privateKeyFile: C:/Users/<你>/.dsh/session-guild/node-key.pem
      listen: true                                  # 桌面版自开 LAN 端口
    remote:                                         # 同一张表：出站实现 + 信任节点
      - id: guild-server
        name: 开发机
        url: http://deepseek-harness.hanbernate.internal
        publicKey: <Guild Server 的 node-key.pub>

# Guild Server 实现（可选）：写在 guildServer[]，url 必填、不接受公钥
- id: session-guild
  config:
    guildServer:
      - id: guild
        name: 公会服务
        url: https://guild.example.com
```

身份模型是 **1 个私钥 + n 个节点公钥**：私钥只在本机（`node-key.pem`，0600），算法由
顶层 `auth` 决定（`ed25519` 或 `rsa`）；`remote[].publicKey` / `publicKeyFile` 是各节点
的公钥。出站用私钥签名，入站用公钥验签；没有共享 token，也没有 secret 需要传给对方。
签名用 `node:crypto` 的 Ed25519 或 RSA（RSA-PSS/SHA-256、2048 位）——只接受 Node 仍然
推荐的这两个算法，不手写算法（Node 内置能力，无需额外依赖）；验签按节点公钥自己的类型
分派，所以两端可以选不同的 `auth`，wire 上没有算法字段。`auth` 写成别的值会得到一条
配置错误并整体禁用远端功能（不静默降级）。每个签名请求带 `X-Guild-Node`、`X-Guild-Auth`（`<METHOD>.<path+query>.<bodyhash>.<timestamp>`）、
`X-Guild-Nonce`（每次请求新生成的高熵 base64url 随机串）和 `X-Guild-Signature`（对 `<X-Guild-Node>.<X-Guild-Auth>.<X-Guild-Nonce>` 的签名）。
接收端按节点记录已用 nonce，在时间窗内拒绝重放；缺失或格式非法的 nonce 会被拒绝。文件限额
（`receiver.maxFileBytes`、`receiver.maxFilesPerSet`、`receiver.maxFileSetBytes`）是本机
策略：发送端用本机配置预检，接收端按本机配置再校验，不做能力交换。详见
[docs/remote.md](docs/remote.md) §2。
直连插件↔插件保持对称：两边都配置对方公钥，插件自己的 `/identity` 保留，双向验签。
Guild Server 实现写在 `guildServer[]`：`url` 必填、不接受公钥（原 `server: true` 或
“缺公钥”的推断已改为由所在表决定，写进 `remote[]` 的 `server` 标记会报错并丢弃该条目），
插件主动连 server 的 HTTP/SSE，server 不反向调用插件。wire 上的节点信息（`/identity`、
SSE `ready`、publish 的 `client` 块）带
自由文本 `description`（`receiver.description`，省略时等于 `nodeName`），没有
`capabilities` 对象。插件不发 `guild`：直连实现回退到认证的 `X-Guild-Node` 作为
报告的来源归属信息；经 Guild Server 时由 server 转发时自己补 `guild`。
`lib/shared/compat.js` 里的宿主契约辅助函数（`compat` 命名空间；内部模块，不暴露包
子路径）只服务于本机宿主探测，与远端协议无关。
直连实现用 `GET /workspaces`、`POST /commissions`、`POST /commissions/status`（按 commissionIds 批量查询，返回完整内容）；
Guild Server 实现用 server 契约的 10 个端点：`POST /availableNodes`、`POST /workspaces`、
`POST /commissions/publish`、jsonbom `POST /commissions` 查询、append/resume、接收方上行
`POST /commissions/{commissionId}/report`（`status` 支持 `ask | accepted | declined | completed` 且带 `reportSeq`；`ask`/`accepted` 不结算，终态只结算一次）、`GET /events`、`POST /blobs` 与
`GET /commissions/{commissionId}/blobs/{digest}`；插件不会向它请求 `/commissions/status`、`/health`
或 cancel。链路每次 `ready` 都先 `POST /workspaces` 全量上报本机可接单工作区，再做一次
`POST /commissions` 对账。
guild-server 的所有响应都是统一信封 `{code, error, traceId, data}`（成功时
`code: ""`），请求不带 `protocol` 字段，`commissionId` 由 Guild Server 生成；幂等键是
`origin + 请求内容哈希`（重放时 `data.duplicate: true`）。`availableNodes` 支持可选的
`group` 过滤并返回节点的 `groups`；workspace 为 `{id, title, description, descriptionUpdatedAt?}`（描述更新时间使用 UTC ISO-8601，来自描述提供方并原样透传），`id` 是
`nodeId/remoteId` 路由键；插件在 `guild_list_workspaces` 中去掉 `nodeId/` 前缀得到
兼容的 workspace id（节点信息由 `node` 引用），并把完整路由键保留为 `routingId`；
`guild_publish_commission` 用 `<node>/<workspaceId>` 或 `<node>/<routingId>`
（如 `S/N1/main`）选择后在发往 server 时还原路由键。同一 server 背后多节点同名
工作区未限定时会报错并列出候选，不会静默取第一个。
按实现拆成三套工具：`lib/local/tools/`（本机）、`lib/p2p/tools/`（直连路由 + append/resume）、`lib/guild-server/tools/`（guild-api v1 契约），分别由
`lib/local/localTool.js`（`localTool`）、`lib/p2p/p2pTool.js`（`p2pTool`）与
`lib/guild-server/guildServerTool.js`（`guildServerTool`）聚合；`lib/tools/*`
是公开入口工具，按实现分派；共享依赖在 `lib/shared/` 与 `lib/runtime/`。Guild Server 的接收方用同一条
`/events` 处理 `commission.assigned`、`commission.appended`、`commission.resumed`，
并只通过 `POST /commissions/{commissionId}/report` 回报。
`guild_publish_commission` 还接受可选的 ACL `group` 和 `access` 模式；省略 group 时由 server
解析为发布者主 group，有效值从 `POST /commissions` 的 `Commission.group` / `Commission.access` 读取，
不再从 publish 响应回显；`access` 是 owner/group/other 的三位八进制字符串（每位 4/2/1 位分别表示
读、追加/steer/取消、认领执行），默认 `750`。这套 ACL 与 `sandboxPermission` 是两套概念；实际授予的 sandboxPermission 没有 wire
出口，插件不把请求提示保存为已授予值，也不在公开结果里返回；请求提示只写进投递文案，由目标节点判断。

桌面版宿主自己的 web server 只在 `127.0.0.1` 随机端口，所以桌面作为接收端时必须配
`receiver.listen`（插件新开监听器，不注册到宿主 webServer）；`dsh web` 则不用配。
`listen` 的 `host` 可省略：插件自动选第一个非 loopback IPv4（优先 192.168/10/172.16-31），
写了就必须是具体单播地址，`0.0.0.0` / `::` 这类通配地址会报配置错误；`port` 省略时用
DSH 默认 3080。`remote[].url` 写对方的地址；两边 profile 都写好对方公钥后，桌面端先发一条委托到 Guild Server
验证联通，Guild Server 再发一条回程委托，配对完成。

之后 `guild_list_workspaces` 会并列返回本机与远端的 workspace（远端项带 `node` 引用，
且只有名称与描述——节点看不到本机路径，也只能看到本机暴露的工作区），
`guild_publish_commission` 的 `workspace` 写 `winbox/<workspaceId>` 即可。远端不继承 commissionClient
权限：commissionSession 一律用**远端**默认权限启动，显式 `sandboxPermission` 只是需求声明，真正需要更高
权限时由那个会话里的人放行。`receiver.allowedWorkspaces` 只是**暴露**范围；“哪个信任节点
能往哪个工作区发委托”写在那台机器的 `guild-receive` skill 里（在
`<项目>/.dsh/skills/` 或 `~/.dsh/skills/` 覆盖它），由接收侧判断，传输层不据此拒绝。
报告通过
Guild Server 通过 commissionClient 主动打开的 SSE 长连接推回；p2p 通过状态轮询
（`pollIntervalMs`，默认 60 秒）或 `guild_collect` 取回。断线/轮询失败时任务保持
`in_progress`，恢复后自动对账，**不自动判失败**。`guild_report` 新增 `outcome`（`ask`/`accepted`/`declined`/`completed`）、`reportSeq` 与 `artifacts`：
`ask` 只设置一个待回答问题，不改变委托/接受状态，对方用 `guild_append` 回答（不新开轮次）；
`accepted` 把接受状态从 `pending` 改为 `accepted`（每轮最多一次，远端流程要求评估后先 `ask` 或
`accepted`/`declined`，不能直接 `completed`，本地保留直接终态）；`declined` 可带
`suggestedWorkspace` 与 `workspaceDescriptionUpdatedAt`；只有 `completed` 支持 `artifacts`/`files`。
`reportSeq` 在每轮内单调递增，重复到达幂等，终态只成功一次。`files` 是文件传输层，`artifacts` 只保存指向同一报告 `files` 下标的引用；`guild_report` 入参用本机绝对路径标识产物并自动并入 `files`。工具里只传文件引用 `{ name, bytes?, sha256?, location }`，其中
`location` 只有一个 `{ protocol, extra? }`；接收方按文件协议注册表拉取
（内置 `local`、直连 p2p 的委托级 blob 存储、Guild Server 缓存，或其它插件注册的协议）。
协议特有数据全部放在 `extra`，工具不校验；多备份由协议实现内部处理。
发送端按本机 `receiver.maxFileBytes` 等限额预检，接收端再按本机配置校验；
**文本/摘要/产物位置走 Guild Server SSE（p2p 走状态轮询），附件字节不随工具传输**。

远端发布不在插件里弹确认卡：首次远端投递前先 `guild_list_workspaces`，把候选节点/工作区做成带说明的
选项卡与用户交互（支持多轮追问、换候选、调整），用户选定后再调用 `guild_publish_commission`。
远端必须填写 `routingReason`（为什么投递到该用户机/工作区）与 `routingSource`
（`user_selected | model_inferred`，默认 `model_inferred`；用户自己指定或选了非模型推荐项为
`user_selected`，选了模型推荐项或明确让模型决定为 `model_inferred`）；没有确定性路由规则，也没有
`rule`/`confirmedByUser`。路由写入 `extra.routing` 并展示在接收端投递文案。`requireApproval` 仍只用于本地实现。
接收端投递文案会展示目标工作区的 `description` 与 `descriptionUpdatedAt`，供接收端用完整上下文判断能力与职责；
`declined` 可通过 `workspaceDescriptionUpdatedAt` 提醒发起方重新 `guild_list_workspaces`。描述写入由本仓库之外的工作区描述提供方负责。

接收规则以 `guild-receive` skill 表达，它**随插件安装**：插件加载时向宿主的 skill 注册表注册
`guild-workflow`（工具之间如何配合）、`guild-p2p`（直连配对与排错）、`guild-server`
（Guild Server 接入与排错）、`guild-receive`（接收策略）四个 skill，正文来自包内 `skills/`，
不需要手工拷贝，禁用插件时一起消失。没有接收侧
专用工具，也没有 `guild_pair`：配对是配置。协议、安全、网络条件、生命周期与双实例端到端
记录见 [docs/remote.md](docs/remote.md)。


## 要求与说明

- 要求 **DSH ≥ 0.3.0-rc.1**（Node.js ≥ 24.22.3）；本包 **0.0.3** 在本地按委托选模型、追加轮次、按字节预算的委托标题之外，新增跨机委托与文件传输（本机附件 staging、跨机 blob 传输、报告文件回传）
- 当前没有运行时 npm 依赖；依赖引入遵循与 DSH 官方一致的政策（维护良好的包能真正删掉自有代码与测试时优先引入，见 [docs/architecture.md](docs/architecture.md#依赖政策)）
- 需要 DSH 的 `permission-presets` 插件（`ctx.permissionPresets`）
- 跨机接收端需要 `ctx.webServer` **或** `receiver.listen`：`dsh web` 复用 web server；桌面版用插件自己的固定 LAN 监听器；两者都没有的 headless/纯 `file://` 不能作为接收端
- 跨机发布端需要 `sessionController`；headless profile 默认不挂载它，不能作为发布端（发现工具仍可用）
- 回报默认经 DSH 的后台任务插件（`@deepseek-ai/dsh-jobs` + `@deepseek-ai/dsh-tool-jobs`）送达；
  缺少它们时自动退回消息投递
- 随包 skill 依赖宿主的 `skills` 注册表；缺失时只打印一条警告，其余行为不变，各工具契约
  仍写在工具说明里
- 不需要学习新命令或新界面，助手会在你需要时使用插件
- 默认情况下，所有已注册工作区都可以作为委托目标

关系双方：**commissionClient**（client）在自己的会话里发起委托；**commissionAgent**（agent）
在自己的子会话里执行——可以是人、agent，或两者协作；commissionClient 只关心目标、验收与回报。

## 安装后的工作方式

```
你的会话（commissionClient）                        commissionAgent 工作区（commissionAgent）
─────────────────                        ─────────────────────
你描述任务
  │
  ├─ 在那里打开一个普通会话 ─────────────▶ 出现在该工作区侧栏
  │  （默认只读）                          自己决定方案
  │
  │                                       你在 commissionSession 里放权
  │                                       commissionSession 开始执行
  │
  │                                       完成后先把结果给你看
  ◀──────── 摘要结算一个后台任务 ───────── 你确认后才回报
  │
  委托标记为 completed
  你在原会话里继续
```

1. 让助手把任务委托出去。说清仓库、插件、服务或路径；目标不明确时，它会先列出
   已注册的工作区。
2. commissionAgent 工作区里会出现一个**普通会话**，标题形如
   `📜 <标题>（来自 <来源工作区>）`；标题由发起委托的模型在 `title` 参数里给出。
   它不是隐藏的 subagent：你可以打开它、和它对话、随时改它的权限。
3. commissionSession 默认以**只读**权限启动；怎么计划和执行是它的事，需要写权限时它会提出，
   你在那个会话里放权即可。
4. commissionSession 完成后先把结果发在它自己的会话里，等你确认（或让它直接报）才回报。回报结算
   你会话上的一个后台任务：`job_output` 拿到摘要，或稍后用 `guild_collect` 补读；不会插入
   一条用户消息，你继续在原会话里工作。确认前委托保持 `in_progress`，这是正常状态。

可以同时有多个委托在跑。工作区之间文件与状态互相独立，commissionSession 也彼此独立。

## 委托状态不等于会话状态

只要 commissionSession 没有回报，委托就一直是 **in_progress**。commissionSession 空闲、等用户确认、等权限、
被中断或被归档，都不会让委托完成；只有 commissionSession 的回报会。

DSH 重启后不会自动续跑。需要继续时，让助手恢复未完成的委托；归档的 commissionSession 会从
归档里找回，而不是新建一个。已 `completed` 委托的 commissionSession 被归档时同样找得回来
（恢复只是为 `guild_append` 追加下一轮做准备，不会改掉已完成状态）。

## 指定模型与追加轮次

0.0.2 起，委托可以只在**这一条委托**上指定模型：

- `guild_publish_commission` 接受可选的 `provider` / `model` / `reasoningEffort`。
  commissionSession 的第一个模型步就用该模型，**部署默认模型不变**（插件用 Agent 级选择，
  不调用会改写默认模型的接口）。
- 模型不可用时，发布在投递前失败，错误里带 session id：不会出现"跑错模型"的委托。
- 宿主没有 Agent 级选择时才会退回 `sessionController.selectModel`，此时结果里的
  `notes` 会明说部署默认模型被一并改写；两种能力都没有时带模型的发布直接失败。
- 模型选择仅限**本地委托**；远端 publish 会拒绝 `provider` / `model` /
  `reasoningEffort`，固定使用目标节点的部署默认模型，wire 上不带 `selection`。

补问/复评用 `guild_append`：

- 委托还在 `in_progress`：追加消息只投递（steering），不新开任务、轮次不变。
- 委托已 `completed`：追加会开第 N+1 轮——先登记一个新的回报后台任务，再把委托改回
  `in_progress`，最后投递消息。commissionSession 再次 `guild_report` 时，你的 `job_output`
  拿到的是新一轮摘要。
- commissionSession 已归档时追加会被拒绝，错误信息给出路径：先 `guild_resume`（带上该委托的
  `commissionIds`，`completed` 的委托也能恢复）再追加。
- 同一轮只能回报一次；`cancelled` / `failed` / `declined` 的委托不能再追加（没有可继续的开放轮次，`guild_resume` 也不会选中它们），需要新开一条委托。

典型用法：主线会话把 CR 评审委托给只读子会话，并用主会话当前模型；CR 报告后对同一
子会话追加追问，拿第二轮报告。

## 配置

配置写在 profile 的插件行 patch 里：

```yaml
- id: session-guild
  config:
    defaultPermissionPreset: read-only   # 默认；null 表示继承调用方权限
    titleMaxBytes: 80                    # commissionSession 标题的字节预算
    requireApproval: false               # true 才弹确认卡
    approveAppend: false                   # true 时每条追加指令都确认
```

| 键 | 默认 | 作用 |
|---|---|---|
| `defaultPermissionPreset` | `read-only` | commissionSession 初始权限；`null` 表示继承调用方当前权限 |
| `titleMaxBytes` | `80` | commissionSession 标题的 UTF-8 字节预算；放不下时先截 `（来自 工作区）`，标题本身最后才截。应与部署里 `session-title` 的 `maxTitleBytes` 保持一致或更小 |
| `requireApproval` | `false` | 新建 commissionSession 前是否弹确认卡；仅本地实现保留，远端发布改用模型与用户交互选定目标 |
| `approveAppend` | `false` | 每条追加指令是否也要确认 |
| `pollIntervalMs` | `60000` | 直连 p2p 状态轮询间隔（毫秒）；Guild Server 链路仍使用 SSE，`remote[]` 条目可覆盖该值 |
| `auth` | `ed25519` | 本节点签名算法，只接受 `ed25519` 与 `rsa`（RSA-PSS/SHA-256、2048 位）；写别的值会得到配置错误并整体禁用远端功能，不静默降级 |
| `remote` | `[]` | 直连插件↔插件实现与入站信任；条目字段 `id`（必填，字母数字 `.` `_` `-`）、`name`、`url`（可省略，省略时只能入站）、`publicKey` / `publicKeyFile`（可省略，省略时只能出站）、`path`（基准前缀，默认 `/guild/v1`）、`paths`（按端点覆盖完整路径）、`pollIntervalMs`（p2p 状态轮询覆盖值；默认取顶层 `pollIntervalMs` = 60000）、`timeoutMs`、`connectTimeoutMs`、`idleTimeoutMs`、`reconnectMinMs`、`reconnectMaxMs`、`autoConnect`、`insecure`、`caFile`；`url` 与 `publicKey` 至少有一个。`workspace` 用 `nodeId/workspaceId` 选中，详见 [docs/remote.md](docs/remote.md) |
| `guildServer` | `[]` | Guild Server 实现；网络字段同 `remote`，但 `url` 必填、不允许 `publicKey` / `publicKeyFile`（server 不反向调用本节点）。原 `server: true` 标记已改为由所在表决定。详见 [docs/remote.md](docs/remote.md) |
| `receiver` | `{enabled:false}` | 接收端入站路由：`enabled`、`nodeId`、`nodeName`、`description`、`privateKeyFile`（默认 `$DSH_HOME/session-guild/node-key.pem`，0600）、`path`（基准前缀，默认 `/guild/v1`）、`paths`（按端点覆盖完整路径）、`listen`（`true` 或 `{host,port,tls:{certFile,keyFile}}`，省略则复用 `ctx.webServer`）、`allowedWorkspaces`（条目为 workspace id 或 `{ id, description, descriptionUpdatedAt? }`；p2p/server 对外工作区与远端 `guild_list_workspaces` 行带 `description` 与可选 `descriptionUpdatedAt`）、`maxBodyBytes`、`maxArtifacts`、`maxFileBytes`(64MiB)、`maxFilesPerSet`(20，≤100)、`maxFileSetBytes`(256MiB)、`fileTimeoutMs`、`acceptFiles`、`maxBlobBytesPerCommission`(2GiB，仅直连 p2p 使用，持久保存、无 TTL、无插件清理)、`maxBlobBytesTotal`(直连 p2p blob 存储的全局总容量配额，所有委托合计；正整数，默认 8GiB = `8 * 1024 * 1024 * 1024`)、`blobDir`、`tempDir`(临时下载/staging 根目录，默认系统临时目录，由系统或外部脚本清理)、`ledgerTtlMs`、`ledgerFile`。`enabled: true` 要求 `remote[]` 里至少有一个带公钥的条目，或至少有一个 `guildServer[]` 实现；桌面版加 `listen` 自开 LAN 端口，详见 [docs/remote.md](docs/remote.md) |

省略 `receiver.nodeId` 时，默认取本机硬件信息 + 生成时间戳的 SHA-256 哈希串
（64 位小写十六进制）。远端功能首次需要这个 id 时，会保存到
`$DSH_HOME/session-guild/node-id`（0600）并跨重启复用；显式配置的 id 不会被替换。
省略 `receiver.nodeName` 时默认使用本机 servername（`os.hostname()`）。

配置错误分四类逐条打印：`configErrors`（顶层，含跨表重复 id）、`remoteErrors`、
`guildServerErrors`、`receiverErrors`。`receiver.trustedNodes` 由带公钥的 `remote[]`
条目派生；本机不再声明权限上限，接收会话按 `guild-receive` skill 自行判断。

委托文本和回报摘要没有插件层的长度上限，需要多长由模型自行决定；宿主自身的
工具输出策略仍会限制单次工具结果展示给模型的大小。

权限只在创建 commissionSession 时写入一次；之后 commissionSession 的权限由你决定。

## 限制

在生产环境依赖它之前，请先读这些限制。

- **回报是后台任务的结果，不是消息。** 发起委托时会以你的会话为 owner 登记一个
  `guild-commission` 后台任务并立即返回，所以 commissionSession 干活期间你的会话保持空闲。
  commissionSession 回报后任务结算：`job_output` 拿到摘要，`guild_collect` 可事后补读，
  不会产生用户消息。这个任务需要会话存活、占用该会话的后台任务名额（默认 10 个），
  结算前该会话不可归档。宿主没有 `jobs` 服务时退回旧的消息投递（可配
  `reportDelivery`）。插件代码热重载（HMR）会重建插件实例，但结算句柄（receiver map）
  存放在应用根上下文中、跨实例共享：重载后的新实例仍能结算重载前登记的任务。若遇到
  「委托已 completed、任务却仍 running」的僵尸任务（旧版本遗留或来自不同应用根），
  `guild_collect` 的 `notes` 会点名它，用 `job_kill` 释放名额即可（不会改动已完成的委托记录）。
- **只有 commissionSession 回报，委托才会完成。** commissionSession 做完但没回报，委托仍是
  in_progress；空闲或归档都不会改变它。
- **不会自动续跑。** 重启后不会扫描、唤醒或重放；需要你明确要求继续。
- **一轮只有一个终态回报；追加可以开下一轮。** `ask`/`accepted` 是轮内事件（不结算 job；`guild_append` 回答待回答问题且不新开轮次）。`guild_append` 在 in_progress 时只
  steering（并回答待回答问题），在 completed 时开 N+1 轮并登记新的回报任务，所以可以再报一次；同一轮
  重复终态回报会被拒绝，终态只结算一次。cancelled/failed/declined 的委托不能追加（没有可继续的开放轮次，resume 也不会选中），需要新开一条委托。
- **`files` 是文件传输层，`artifacts` 只保存文件引用。** 工具里只传文件位置（一个
  `{ protocol, extra? }`），接收方按协议拉取（受两端限额与 `acceptFiles` 约束；直连 p2p 的委托级 blob 存储无 TTL）。
  `guild_report` 的 `artifacts` 入参用本机绝对路径标识产物，这些路径会自动并入 `files`；报告只保存
  `{ file, description? }`，`file` 指向同一报告 `files` 的下标，不再带本机路径、存在性或大小。
  跨机报告回收依赖 Guild Server 的常驻事件流，或 p2p 的状态轮询/对账；远端离线时委托保持
  `in_progress`，不会自动判失败。
- **节点直连需要网络可达。** commissionClient 只做出站连接，因此 commissionClient 在 NAT 后没问题；远端在 NAT
  后且没有端口转发时，需要 VPN/Tailscale/`ssh -L` 或未来的公会服务中继。接收端需要
  `ctx.webServer` 或 `receiver.listen`；commissionClient 需要 `sessionController`。
- **官方远程鉴权尚未接入。** 当前实现 `SignedRequestAuth`（Ed25519 或 RSA
  签名请求，私钥不出本机、节点只存公钥）；权限契约已独立在
  `lib/runtime/contracts.js`，接入官方远程鉴权时只需新增认证实现，工具与协议不变。
- **链路自检用 `guild-doctor`。** `node scripts/guild-doctor.mjs <node>` 的 `<node>` 取
  `remote[]` / `guildServer[]` 合并列表里的 id 或显示名（省略时取第一个），按
  config/dns/tcp/http/clock/keys/sign/pair 八段输出断点（`remote[]` 与 `guildServer[]`
  走不同探针，不适用段标 `skipped` 且不算失败）；见
  [docs/remote.md](docs/remote.md) §14。
- **commissionSession 默认只读。** 你要在 commissionSession 里放权，或把 `defaultPermissionPreset`
  设成可写预设。插件不会绕过沙箱或审批策略。
- **本地默认不弹确认卡。** 任何已注册工作区都可以接收委托；如果这对你的部署太宽松，
  设置 `requireApproval: true`。远端发布从不弹此卡，目标通过 `guild-workflow` 的模型/用户交互选定。
- **跨会话委托依赖宿主服务。** `permissionPresets` 是硬依赖；没有 DSH 的
  `permission-presets` 插件时公会不会挂载。所有 Guild 工具都在挂载时注册；
  headless 或最小化部署缺少 `sessionController` 时仍可列出工作区，但不能发布或
  管理委托。`workspaceRegistry` 只影响本机操作：没有它时
  `guild_list_workspaces` 的本机项为空，远端发现与发布照常工作。
- **当前工作区也可以是委托目标。** 开出来的是与本会话并列的子会话，用来把长任务从
  主会话上下文里移出去；它共用同一份 checkout，插件不做文件级冲突检测，别让两边同时
  改同一批文件。
- **模型选择按宿主能力降级（0.0.2 起）。** Agent 级选择不改变部署默认模型；只有
  退回 `sessionController.selectModel` 时才会改写它（`notes` 会说明）。宿主没有模型
  目录时无法在投递前预检，会在 `notes` 里注明；所有选择能力都没有时，带模型的发布
  直接失败，不会静默跑默认模型。
- **没有插件层的长度上限。** 委托文本和回报摘要的长度由模型自行决定；宿主自身的
  工具输出策略仍会限制单次工具结果展示给模型的大小。

详细限制见 [docs/limitations.md](docs/limitations.md)。

## 兼容性

| DSH 范围 | 可用能力 |
|---|---|
| 0.3.0-rc.1+ | 完整：工具常驻 + 归属检查、commissionSession 实时状态、归档恢复、归档级联 |

插件按运行时能力探测使用宿主契约，不读版本号。详见
[docs/compatibility.md](docs/compatibility.md) 和实测矩阵
[COMPATIBILITY.md](COMPATIBILITY.md)。

## 安装

分支约定：`master` 对应最新稳定版本，`<version>.x` 版本分支（当前 `0.0.x`）对应最新开发版本。稳定部署用 `master` 或 npm 上的发布版；开发和联调用版本分支。

从 npm 安装公测版，或把 `0.0.x` 目录 link 进 profile 做开发：

```bash
dsh plugin --profile <name> add dsh-session-guild@beta
# 或者从 checkout 安装：
dsh plugin --profile <name> add /path/to/dsh-session-guild/0.0.x
```

在 profile 里启用即可；工作区注册表和会话服务由 Harness 提供，不需要额外配置。

`0.0.2` 是首个公测版，`0.0.1` 从未发布；`0.0.3` 是当前公测版，新增跨机委托。旧安装在不传新参数时仍然可用；需要
本地 `provider`/`model`、追加轮次或按字节预算的委托标题的调用方要求
`0.0.2` 或更新版本，跨机委托要求 `0.0.3`。

## 开发

```bash
node --test
npm run check
```

代码按职责拆分，便于逐个 review：

- `index.js` — 入口、通过 `ctx.get(...)` 解析服务与 runtime 组装
- `lib/tools/register.js` — 工具集合、注册生命周期、挂载；归档级联由 `lib/local/lifecycle.js` 订阅
- `lib/tools/` — 每个工具一个文件
- `lib/local/localTool.js`、`lib/p2p/p2pTool.js`、`lib/guild-server/guildServerTool.js` — 各实现的工具聚合命名空间
- `lib/shared/compat.js` — 宿主契约辅助函数（内部 `compat` 命名空间；不暴露包子路径）
- `lib/shared/models.js` — 本地发布时的模型选择与预检（远端委托不使用）

## 发布

推送 `v*` 标签即由 GitHub Actions 发布（[.github/workflows/publish.yml](.github/workflows/publish.yml)）：

1. 改 `package.json` 的 `version` 并提交。
2. 创建并推送同名标签：
   `git tag -a v0.0.3 -m "dsh-session-guild 0.0.3" && git push origin v0.0.3`。
3. CI 校验标签与 `package.json` 一致、跑测试，然后发布。

npm dist-tag 默认 `beta`，所以打标签不会顶掉 `latest`；正式版发布前把仓库变量
`NPM_DIST_TAG` 设成 `latest`。例外：全新包走 npm 的 staged publishing 时，首个通过
审核的版本会被同时提升到 `latest`，所以首次发布会同时出现在两个 tag 上。发布需要仓库 secret `NPM_TOKEN`：一个对本包有读写权限、
开启 2FA bypass 的 granular access token（或 Automation token）。工作流同时生成 npm
provenance，发布版本会链接回本仓库和提交。

## 文档

- [docs/conventions.md](docs/conventions.md) — 0.0.x 项目的术语、模块、工具契约与验证规范
- [docs/contracts.md](docs/contracts.md) — implementation 点：注册第三方实现，以及插件自带的 local / p2p / server 实现
- [docs/modules/tools.md](docs/modules/tools.md) — 工具参考、可见性、注册与随包技能
- [docs/lifecycle.md](docs/lifecycle.md) — 委托/会话生命周期、归档、恢复
- [docs/architecture.md](docs/architecture.md) — 模块总览、调用关系与状态模型
- [docs/modules/](docs/modules/) — 各一级目录的模块文档：shared、tools、local、p2p、guild-server
- [docs/compatibility.md](docs/compatibility.md) — 宿主契约、能力探测与降级行为
- [docs/limitations.md](docs/limitations.md) — 详细限制
- [docs/remote.md](docs/remote.md) — 跨机委托：配置、协议、安全、网络条件与链路自检
- [docs/adrs/](docs/adrs/) — 架构决策记录（ADR）：只放决策与理由，其他文档只保留最终状态
