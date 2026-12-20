# dsh-session-guild × DSH 0.3.0 兼容性实测

本包**只支持 DSH 0.3.0-rc.1+**；DSH 0.3.0 起要求 Node.js ≥ 24.22.3（验证使用隔离的 Node 24.24.0）。
测试对象：`dsh-session-guild 0.0.3`（`0.0.x` 分支）。
测试日期：2026-12-13（`0.3.0-rc.1`，0.0.3：根解析修复）、2026-12-14（`0.3.0-rc.2`，0.0.3：回归复核；历史细节见 [ADR-0014](docs/adrs/0014-compatibility-record.md)）。
测试环境：npm 发布的 DSH rc 包，每个 rc 版本使用独立 `DSH_HOME`、私有 store 与非 3080 端口。生产 checkout 与 3080 服务全程未触碰；一次性产物不属于本仓库。

## 结论

- **0.3.0-rc.1 / rc.2：兼容。** 7 个工具常驻注册；`state`、归档恢复与双归档事件级联保留。
  `sessionController.create/prompt/state/selectModel`、`permissionPresets.catalog`、
  `workingDirectory.get`、`archiveSession/unarchiveSession` 均可用。
- 阻断原因、当时的修复及其后续移除、协议改名与字段变更的历史见
  [ADR-0014](docs/adrs/0014-compatibility-record.md)；验证证据见
  [ADR-0015](docs/adrs/0015-e2e-verification-record.md)。

## 跨机委托的宿主能力

跨机能力与本地能力按宿主服务分别探测；缺失时只禁用对应方向，不影响本地委托。

| 能力 | 作用 | 缺失时 |
|---|---|---|
| `ctx.webServer`（`@deepseek-ai/dsh-host-webserver`）**或** `receiver.listen` | 接收端注册 `/guild/v1` 入站端点（默认前缀，可用 `receiver.paths` 逐端点覆盖；复用 web server 或插件自开固定端口） | `receiver.enabled` 记录“不可用”，接收端禁用；桌面版必须配 `receiver.listen` |
| `sessionController.create/prompt` | commissionClient 创建并投递 commissionSession；接收端创建 commissionSession | 不能创建/投递 commissionSession，不假装能委托（发现仍可用） |
| `workspaceRegistry.list` | 本机发现、本机发布、接收端 workspace 列表 | **不再是 commissionClient 硬依赖**：配置了 `remote[]` / `guildServer[]` 时远端发现/发布照常；本机发布报明确错误 |
| `permissionPresets` | 接收端解析默认权限 preset（`defaultPermissionPreset`） | 接收端无法核定默认权限，publish 返回明确错误 |
| `jobs` | commissionClient 回报通知载体 | 远端发布降级为 collect-only（节点已接收，不回滚）；本机保持原有降级 |
| `ctx.skills` 注册表 | 随包注册 `guild-workflow` / `guild-p2p` / `guild-server` / `guild-receive`，正文来自包内 `skills/` | 只打印一条警告，插件其余功能与工具说明不变 |
| Node `node:http`/`node:https` | commissionClient unary + SSE、接收端 HTTP handler | 无（Node 内置） |

远端链路不读取 commissionClient session 的权限，也不把 DSH 的浏览器 owner Cookie 发给节点；
控制面只接受请求签名（Ed25519 或 RSA，按节点公钥自己的类型分派；`X-Guild-Node` +
`X-Guild-Auth` + `X-Guild-Nonce` + `X-Guild-Signature`），没有共享 token；签名算法由顶层 `auth` 选择（`ed25519` / `rsa`），
验签不需要 wire 上带算法字段。接收端验签后按节点记录已用 nonce，在时间窗内拒绝重放。
官方远程鉴权接入时替换认证实现，不改工具与协议。
远端 wire 的节点信息只带自由文本 `description`，没有 `capabilities` 对象；本页与
`docs/compatibility.md` 讨论的是**本机宿主服务**探测，与远端协议无关。
直连插件↔插件保持对称：两边在 `remote[]` 里配置对方 `publicKey`，插件 `/identity` 与
双向验签都在；Guild Server 实现写在 `guildServer[]`（`url` 必填、不接受公钥，原
`server: true` 的推断已改为由所在表决定），直连条目的 `publicKey` / `publicKeyFile`
可省略（省略时该条目只能出站调用）。publish wire 用
`client` 表示原始 commissionClient，插件不发 `guild`：直连实现回退到认证 principal 作为
报告的来源归属信息，经 Guild Server 时由 server 转发时自己补 `guild`，实现用
`guild.nodeId`。`client.nodeId` / `guild.nodeId` 都不是认证凭据，认证仍只来自
`X-Guild-Node` + `X-Guild-Auth` + `X-Guild-Nonce` + `X-Guild-Signature`；远端 wire 不带 `mode` / `selection`。
直连节点使用 `GET /workspaces`、`POST /commissions`、`POST /commissions/status`（批量查询，无单条查询与 cancel）；server-mode 使用
guild-api v1 的 10 个端点：`POST /availableNodes`、`POST /workspaces`、`POST /commissions/publish`、
jsonbom `POST /commissions` 查询、append/resume、接收方上行
`POST /commissions/{commissionId}/report`（`status` 支持 `ask | accepted | declined | completed`，带 `reportSeq`；`ask`/`accepted` 不结算，终态一次结算）、`GET /events`、`POST /blobs`、
`GET /commissions/{commissionId}/blobs/{digest}`；不请求 `/commissions/status`、`/health` 或 cancel。
guild-server 响应统一为
`{code, error, traceId, data}` 信封（成功 `code: ""`），请求不带 `protocol`、客户端
`commissionId`（由 Guild Server 生成）或 commissionSession `sessionId`，幂等键是 origin + 请求内容哈希；
`availableNodes` 支持 `group` 过滤并返回节点的 `groups`，workspace 为 `{id, title, description, descriptionUpdatedAt?}`。
链路每次 `ready`（含重连）先向 Guild Server `POST /workspaces` 全量上报本机可接单工作区（来源与
直连 `GET /workspaces` 一致：`registry.list()` 按 `receiver.allowedWorkspaces` 过滤，
只发 `id`/`title`，空数组表示不暴露；上限 500；旧 Guild Server 404 只记日志），再做一次
`POST /commissions` 对账。工作区注册表没有变更事件可订阅，所以目前只在 `ready` 上报。
接收方通过 `GET /events` 处理 `commission.assigned` / `commission.appended` / `commission.resumed` /
`blob.uploaded`，发起方在同一流上收 `commission.reported`。**文本/摘要/产物位置走 SSE，
附件字节不走 SSE**：事件里的 `files` 是文件引用（一个 `location: { protocol, extra? }`），
接收方按注册的文件协议拉取；内置的 `guild-server` 协议按 `extra.digest` 从
`GET /commissions/{commissionId}/blobs/{digest}` 拉取并校验到配置的临时目录，再 staging 到
会话（不在本机建 blob store；Guild Server 拥有其服务端缓存）。发起方收到
`commission.reported.files` 同样按协议拉取后再 staging 到客户端会话。`blob.uploaded` 只是通知，
不触发下载。ACL 的 `group` 可省略（server 解析 owner 主 group，有效值从 `POST /commissions`
的 `Commission.group` / `Commission.access` 读取）；`access` 是 owner/group/other 的三位八进制
字符串，默认 750，与 `sandboxPermission` 是两套概念；实际授予的 sandboxPermission 没有 wire
出口。

### 文件传输的宿主能力

| 能力 | 作用 | 缺失时 |
|---|---|---|
| `ctx.fileUploads.uploadStream` | 把文件作为只读附件 staging 进 commissionSession | 本机：降级为只读路径清单 + `notes`；远端接收端：带文件的发布在创建会话前明确拒绝 |
| `ctx.attachments.readFileStream` / `ctx.fs` | 读取触发消息里的附件或显式路径 | 附件读取失败或路径不可读时，整个调用失败，不产生半成品 |
| 直连 blob 路由（本插件同版本） | 直连跨机传输文件字节：`POST /commissions/{commissionId}/blobs` 上传 + `GET /commissions/{commissionId}/blobs/{digest}` 拉取；Guild Server 走服务端缓存 `POST /blobs` + 同名下载端点 | 路由或下载端点明确拒绝，不静默丢文件；纯文本委托不受影响 |
| `receiver.acceptFiles` / `receiver.maxFile*` / `receiver.maxBlobBytesPerCommission` / `receiver.maxBlobBytesTotal` / `receiver.tempDir` | 接收端开关、限额、直连委托级 blob 预算、全局 blob 总容量配额与临时目录 | `receiver.acceptFiles: false` 视为不支持文件；直连 blob 无 TTL、无插件清理；全局总容量配额默认 8 GiB（正整数） |

`fileUploads`/`attachments` 属于 DSH 0.3.0 宿主契约；
直连文件要求两端插件都包含委托级 blob 路由（Guild Server 文件由服务端缓存）；限额只来自各自本机的 `receiver` 配置——发送端
预检、接收端再校验，不通过 `/health` 或 `capabilities` 探测节点。工作区描述更新由外部描述提供方负责，本仓库只读取/透传 `description` 与 `descriptionUpdatedAt`。插件自己的 `/health`
是直连插件公开探活（`identity` 也公开）；`guild-doctor` 直连目标用公开 `GET /identity`
与签名 `GET /workspaces`，Guild Server 目标用签名 `POST /availableNodes`，均不调用 `/health`。
Guild Server 没有协议 `/health`（进程探活走 Spring Actuator），插件连 server 时不调用它，
节点离线只看 SSE 链路断开。


## 运行矩阵（真实宿主）

每个 rc 版本都是全新 `DSH_HOME` + 私有 pnpm/npm store + 私有端口，插件以 `link` 方式装进 `web` profile，并跑完整生命周期。

| 版本 | 安装/加载 | 工具注册 | 委托 | 回报 | 归档后恢复 | commissionClient 会话归档级联 | 备注 |
|---|---|---|---|---|---|---|---|
| 0.3.0-rc.1 | ✅（修复后） | ✅ 7/7（真实宿主探针：`guild_append, guild_collect, guild_list_commissions, guild_list_workspaces, guild_publish_commission, guild_report, guild_resume`） | 未重跑（需模型凭据） | 未重跑 | 未重跑 | 未重跑 | 修复前 `did not activate`（`ctx.root`），修复后无告警。工具常驻（宿主删除按 step 可见性）；`state`、双归档事件保留 |
| 0.3.0-rc.2 | ✅ | ✅ 7/7（真实宿主探针，含工具计数同步） | 未重跑（需模型凭据） | 未重跑 | 未重跑 | 未重跑 | rc.1→rc.2 仅 `agents` 旧配置启动修复与 CUA/UI 改动，插件调用面零变化；带 legacy `agents` overlay 启动也正常 |
| 0.3.0-rc.2（commission 改名后） | ✅ | ✅（receiver 激活即 apply 已运行；`identity`/`health` 探针 200） | 真机 publish 需工作区未走；端到端由单元套件（真实 node:http 双端）覆盖 | ✅（签名 `/health` 200） | 未重跑 | 未重跑 | 术语统一 + v1 资源改名后的复核：隔离 `DSH_HOME`、3093/3094 端口，`GET /guild-remote/v1/identity`、签名 `/health` 全通过；报告在当次一次性验证中留档后删除 |
| 0.3.0-rc.2（统一 Commission 返回） | ✅ | ✅ 7/7（真实宿主工具 schema 探针：publish/append `{ commission[, delivered] }`、list `{ commissions }`、collect `{ commission, report? }`、resume `{ resumed }`） | 未重跑（需模型凭据；输出形状由单元套件覆盖） | 未重跑 | 未重跑 | 未重跑 | 2026-12-17 隔离 `DSH_HOME`、3191 端口、link 安装 `0.0.x`；web 启动无激活告警，7 个 guild 工具全部注册，新 `Commission` schema 生效；`guild_report` 保持 agent 侧动作回执 |
| 0.3.0-rc.2（apply 时统一注册 + 内部 commission 命名） | ✅ | ✅ 7/7（真实宿主探针：`guild_append, guild_collect, guild_list_commissions, guild_list_workspaces, guild_publish_commission, guild_report, guild_resume`） | 未重跑（需模型凭据） | 未重跑 | 未重跑 | 未重跑 | 2026-12-18 隔离 `DSH_HOME`、3197 端口、link 安装 `0.0.x`；web 启动无激活告警，7 个 guild 工具在 `apply` 后全部注册（`guild_list_workspaces` 不再单独提前注册），内部 quest 标识符已统一为 commission |
| 0.3.0-rc.2（实现数据统一进入 `extra`） | ✅ | ✅ 7/7（真实宿主探针确认 `Commission` schema 增加 `implementation`，`selection`/`group`/`access` 不再占公共顶层字段） | 未重跑（需模型凭据） | 未重跑 | 未重跑 | 未重跑 | 2026-12-18 隔离 `DSH_HOME`、3198 端口、link 安装 `0.0.x`；另以 3199 独立 receiver 监听验证 `GET /guild-remote/v1/identity` 与签名 `GET /guild-remote/v1/health` 均 200；`sessionGuild.listImplementations()` 返回 local/p2p/guild-server |

## 历史决策与验证记录

0.3.0-rc.1 阻断修复、0.0.3 协议字段变更、术语改名与双实例验证记录已拆到
[ADR-0014](docs/adrs/0014-compatibility-record.md) 与
[ADR-0015](docs/adrs/0015-e2e-verification-record.md)；当前实现不依赖其中的旧形状。

## 测试与验证

```bash
cd <repo>/0.0.x
npm run check            # index.js、lib/ 全部语法检查
node --test              # 宿主契约、cache 结构化重建、job 投递、回报模式、跨机、文件、签名/重放
```

真实宿主矩阵（上表）是一次性验证的结论；安装、启动与探针脚本不随插件仓库保留。
