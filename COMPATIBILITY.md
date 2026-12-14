# dsh-session-guild × DSH rc 兼容性与适配器

测试对象：`dsh-session-guild 0.0.1`（`0.0.x` 分支；下表完整矩阵实测对象）、`0.0.2`（2026-11-19 在 `0.2.2-rc.5` 上复核）与 `0.0.3`（跨机委托；2026-12-12 在 `0.2.2-rc.5` 上完成双实例端到端）

> 版本说明：本包由 `dsh-workspace-guild` 改名而来，版本从 `0.0.1` 重新起算；文中「旧包 0.0.2」指改名前的 `dsh-workspace-guild@0.0.2`（与本包 `0.0.2` 不是同一版本号）及其写下的会话数据。
>
> **0.0.2 新增能力（公测）：** 本地委托选模型（`provider` / `model` / `reasoning_effort`）、
> `guild_append` 追加轮次、按字节预算的委托标题（`title` / `titleMaxBytes`）。这些都不改变既有适配器选择与降级路径；远端 publish 固定使用目标部署默认模型，wire 上不带 `selection`；
> 模型能力（`agents.get(...).model.select`、
> `sessionController.modelCatalog` / `selectModel`、`llm.resolveCallConfig`）见
> [`docs/compatibility.md`](docs/compatibility.md) 与 [`docs/limitations.md`](docs/limitations.md)。
> 下表的宿主兼容结论来自 0.0.1 实测，0.0.2 的委托/回报/归档链路未改变；0.0.2 已于 2026-11-19
> 在 `0.2.2-rc.5` 上复核。**0.0.3 新增跨机委托**：本机行为不变，新增接收端
> `ctx.webServer` 控制路由、发起端 SSE 链路、鉴权/权限契约与幂等账本；2026-12-12 在
> `0.2.2-rc.5` 上用两个隔离 `DSH_HOME`/两个 web 实例跑通“发布 → 远端普通会话 →
> 模型执行 → `guild_report` 含 artifacts → 发起端回收”。套件 127/127（2026-12-14 本地
> `node --test`，含跨机、文件、签名/重放，以及 guild-server 工作区上报与附件拉取用例）。
> 跨机 E2E 记录见 [docs/remote.md](docs/remote.md)。
测试日期：2026-11-15（完整矩阵）；复核日期：2026-11-19（`0.2.2-rc.5`，0.0.2）、2026-12-13（`0.3.0-rc.1`，0.0.3：根解析修复 + `v3` 适配器，见 [0.3.0 阻断与修复](#030rc1)）
测试环境：npm 发布的各 DSH rc 包，每个版本使用独立 `DSH_HOME`、私有 store 与非 3080 端口。生产 checkout 与 3080 服务全程未触碰；一次性产物不属于本仓库。`0.3.0-rc.1` 起 DSH 要求 Node ≥ 24.22.3，验证使用隔离的 Node 24.24.0。

## 结论

- **0.3.0-rc.1：修复后兼容（适配器 `v3`）。** Cordis 升级到 4.0.0-rc.12 后根上下文改为 `ctx[Context.root]` 符号，
  普通属性 `ctx.root` 不再存在且读取会抛 `cannot get property "root" without inject`；修复前 `lib/shared/quest-jobs.js` 的
  `receiversOf()` 读该属性，整个插件条目 `did not activate`、7 个工具一个都不注册。现已改为符号优先 + 旧属性回退
  （兼容 0.2.x 宿主与测试替身），并在真实 rc.1 宿主上验证：条目正常激活、7 个工具全部注册、适配器 `v3`。
  0.3.0 删除了 `tools.resolve/executable` 与 `{ when }`，因此按需可见不可用（7 个工具常驻），其余 `state`、
  归档恢复与双归档事件级联均保留。契约面本身无破坏：`sessionController.create/prompt/state/selectModel`、
  `permissionPresets.catalog`、`workingDirectory.get`、`archiveSession/unarchiveSession`、两个归档事件均保留。
  详见 [0.3.0 阻断与修复](#030rc1)。
- **0.2.2-rc.1+（含 0.2.2-rc.5）**：完整兼容。委托 → 回报 → 归档 → 找回 → 级联全部通过，含 `sessionController.state`、`tools.when`、`workspace/session-archived`。`0.2.2-rc.5` 已用 0.0.2 复核：契约面与 rc.3 相同，仍选中 `latest` 适配器。
- **0.1.7-rc.1 – 0.2.1**：完整委托链路通过。降级项：没有 `sessionController.state`（`running` 恒为 false）、没有 `tools.when`（七个 Session 相关工具常驻）、0.2.1 之前没有 `workingDirectory.get`（用会话头 cwd）。
- **0.1.5-rc.1 – 0.1.5-rc.3**：委托 / 回报通过；`guild_resume` 会原地唤醒归档受托会话但无法取消归档（宿主没有 `unarchiveSession`）；没有归档事件，因此不级联。
- **0.1.2-rc.1**：插件能安装、加载并注册 6 个工具，适配器选择 `v1`；但该版本自身在创建会话时 `agent-presets` 的 `standard` preset 挂载失败（`Cannot read properties of undefined (reading 'parent')`），委托无法完成，与本插件无关。
- **< 0.1.2**：没有 `sessionController`，只注册 `guild_list_workspaces` 并告警，不假装能委托。
- `package.json` 的 `engines.dsh` 因此定为 `>=0.1.5-rc.1`（第一个实际可完成委托的版本）。

## 跨机委托的宿主能力

跨机能力与本地能力按宿主服务分别探测；缺失时只禁用对应方向，不影响本地委托。

| 能力 | 作用 | 缺失时 |
|---|---|---|
| `ctx.webServer`（`@deepseek-ai/dsh-host-webserver`）**或** `receiver.listen` | 接收端注册 `/guild-remote/v1` 入站路由（复用 web server 或插件自开固定端口） | `receiver.enabled` 记录“不可用”，接收端禁用；桌面版必须配 `receiver.listen` |
| `sessionController.create/prompt` | 发起端 Mount 六个 Session 工具；接收端创建受托会话 | 只注册 `guild_list_workspaces`，不假装能委托 |
| `workspaceRegistry.list` | 本机发现、本机发布、接收端 workspace 列表 | **不再是发起端硬依赖**：配置了 `remote[]` / `guildServer[]` 时远端发现/发布照常；本机发布报明确错误 |
| `permissionPresets` | 接收端解析默认权限 preset（`defaultPermissionPreset`） | 接收端无法核定默认权限，publish 返回明确错误 |
| `jobs` | 发起端回报通知载体 | 远端发布降级为 collect-only（对端已接收，不回滚）；本机保持原有降级 |
| `ctx.skills` 注册表 | 随包注册 `guild-workflow` / `guild-remote` / `guild-receive`，正文来自包内 `skills/` | 只打印一条警告，插件其余功能与工具说明不变 |
| Node `node:http`/`node:https` | 发起端 unary + SSE、接收端 HTTP handler | 无（Node 内置） |

远端链路不读取发起端 session 的权限，也不把 DSH 的浏览器 owner Cookie 发给 peer；
控制面只接受请求签名（Ed25519 或 RSA，按对端公钥自己的类型分派；`X-Guild-Node` +
`X-Guild-Auth`），没有共享 token；签名算法由顶层 `auth` 选择（`ed25519` / `rsa`），
验签不需要 wire 上带算法字段。
DSH 0.2.3 的远程鉴权实现接入时替换 `AuthProvider`，不改工具与协议。
远端 wire 的节点信息只带自由文本 `description`，没有 `capabilities` 对象；本页与
`docs/compatibility.md` 讨论的 `detectCapabilities` / `selectAdapter` 是**本机宿主服务**
探测，与远端协议无关。
直连插件↔插件保持对称：两边在 `remote[]` 里配置对方 `publicKey`，插件 `/identity` 与
双向验签都在；guild server 目标写在 `guildServer[]`（`url` 必填、不接受公钥，原
`server: true` 的推断已改为由所在表决定），直连条目的 `publicKey` / `publicKeyFile`
可省略（省略时该条目只能出站调用）。publish wire 用
`client` 表示原始委托人，插件不发 `guild`：直连目标回退到认证 principal 作为
报告/blob 命名空间，经 guild server 时由 server 转发时自己补 `guild`，目标用
`guild.nodeId`。`client.nodeId` / `guild.nodeId` 都不是认证凭据，认证仍只来自
`X-Guild-Node` + `X-Guild-Auth`；远端 wire 不带 `mode` / `selection`。
直连对端使用 `GET /workspaces`、`POST /quests`、`POST /quests/status`；server-mode 使用
guild-api v1 的 10 个端点：`POST /availableNodes`、`POST /workspaces`、`POST /quests/publish`、
jsonbom `POST /quests` 查询、append/resume、接收方上行
`POST /quests/{questId}/report`、`GET /events`、`POST /blobs`、
`GET /quests/{questId}/blobs/{digest}`；不请求 `/quests/status`、`/health` 或 cancel。
guild-server 响应统一为
`{code, error, traceId, data}` 信封（成功 `code: ""`），请求不带 `protocol`、客户端
`questId`（由 Hub 生成）或受托会话 `sessionId`，幂等键是 origin + 请求内容哈希；
`availableNodes` 支持 `group` 过滤并返回节点的 `groups`，workspace 只有 `{id, title}`。
链路每次 `ready`（含重连）先向 Hub `POST /workspaces` 全量上报本机可接单工作区（来源与
直连 `GET /workspaces` 一致：`registry.list()` 按 `receiver.allowedWorkspaces` 过滤，
只发 `id`/`title`，空数组表示不暴露；上限 500；旧 Hub 404 只记日志），再做一次
`POST /quests` 对账。工作区注册表没有变更事件可订阅，所以目前只在 `ready` 上报。
接收方通过 `GET /events` 处理 `quest.assigned` / `quest.appended` / `quest.resumed` /
`blob.uploaded`，发起方在同一流上收 `quest.reported`。**文本/摘要/产物位置走 SSE，
附件字节不走 SSE**：接收方按 `quest.assigned.files` / `quest.appended.files` 从
`GET /quests/{questId}/blobs/{digest}` 拉取并校验后落进本机 blob store；发起方收到
`quest.reported.files` 同样拉取后再 staging 到客户端会话。`blob.uploaded` 只是通知，
不触发下载。ACL 的 `group` 可省略（server 解析 owner 主 group，有效值从 `POST /quests`
的 `Quest.group` / `Quest.access` 读取）；`access` 默认 750（owner rwx / 有效 group
r-x / other ---），与 sandbox `permission` 是两套概念；实际授予的 permission 没有 wire
出口。

### 文件传输的宿主能力

| 能力 | 作用 | 缺失时 |
|---|---|---|
| `ctx.fileUploads.uploadStream` | 把文件作为只读附件 staging 进目标会话 | 本机：降级为只读路径清单 + note；远端接收端：带文件的发布在创建会话前明确拒绝 |
| `ctx.attachments.readFileStream` / `ctx.fs` | 读取触发消息里的附件或显式路径 | 附件读取失败或路径不可读时，整个调用失败，不产生半成品 |
| 对端 blob 路由（本插件同版本） | 跨机传输文件字节；guild server 走 `POST /blobs` 上传 + `GET /quests/{questId}/blobs/{digest}` 拉取 | 对端 `/blobs`、`/quests` 或下载端点明确拒绝，不静默丢文件；纯文本委托不受影响 |
| `receiver.acceptFiles` / `receiver.maxFile*` / `receiver.blobTtlMs` | 接收端开关、限额与 blob 保留 | `receiver.acceptFiles: false` 视为不支持文件 |

`fileUploads`/`attachments` 从 DSH 0.1.5-rc.1 起可用（与本插件 engines 下限一致）；
跨机文件要求两端插件都包含 blob 路由；限额只来自各自本机的 `receiver` 配置——发送端
预检、接收端再校验，不通过 `/health` 或 `capabilities` 探测对端。插件自己的 `/health`
只用于直连插件与 `guild-doctor`；guild server 没有协议 `/health`（进程探活走 Spring
Actuator），插件连 server 时不调用它，节点离线只看 SSE 链路断开。


## 适配器

所有版本差异集中在 [`lib/shared/compat.js`](lib/shared/compat.js)，`index.js` 与 `lib/` 只调用选中适配器的接口。适配器**按运行时能力探测**（`ctx.get()` 到的服务方法、`tools` 的 API），不读版本字符串；因此只组合了部分服务的 profile 也会得到真实降级。适配器与各代际降级的说明见 [`docs/compatibility.md`](docs/compatibility.md)。

| 适配器 | 范围 | `permissionPresets.catalog` | `workingDirectory.get` | `sessionController.state` | `unarchiveSession` | `tools.when` | 归档事件 |
|---|---|---|---|---|---|---|---|
| `latest` | 0.2.2-rc.1+（rc.5 已复核） | ✅ | ✅ | ✅ | ✅ | ✅ | `session-archived` + `session-stop` |
| `v2` | 0.1.7-rc.1 – 0.2.1 | ✅ | 0.2.1+ | — | ✅ | — | `session-stop` |
| `v1` | 0.1.2-rc.1 – 0.1.5 | —（用 `names`/`optionOf` 合成） | —（会话头 cwd） | — | — | — | 无 |
| `v0` | < 0.1.2 | — | — | — | — | — | 无（只发现工作区） |

选择顺序：`ADAPTERS = [latest, v2, v1, v0]`，第一个 `accepts(capabilities)` 的生效。`permissionPresets` 由插件级 `inject` 保证；`ctx.inject(['sessionController', 'workspaceRegistry'])` 保证适配器在其余 Session 服务就绪后才选择；`guild_list_workspaces` 在此之前就可用。`ToolRegistrationOptions.when` 是 `tools` 服务自身的能力，在 `apply` 时单独探测，因此不会因 Session 服务晚挂载而丢失按需可见。

关键适配点：

1. **权限目录**：0.1.7+ 读 `catalog()`；0.1.2–0.1.5 用 `names` + `optionOf` + `resolve` 合成同样的 `{ value, name, sandbox, approval }`，没有 `names` 时再按三个内置 preset 探测。
2. **cwd**：优先 `workingDirectory.get(session)`，失败/缺失时退回 `session.header.cwd`。
3. **运行态**：只有 `sessionController.state` 存在时才读；否则 `running` 为 false，不影响委托状态。
4. **归档恢复**：0.1.7+ 调 `unarchiveSession`；0.1.5 返回 `restored:false` 但仍投递“继续”，并在结果 note 中明确“仍在归档列表”。
5. **归档级联**：按代际只订阅该代际存在的事件；`archiveSession` 在 0.1.7+ 传 `{ stopActivity: true }`，0.1.5 只传 id。
6. **工具可见性**：0.2.2+ 传 `{ when }`；更早版本七个 Session 相关工具常驻，角色限制仍在每个 `execute()` 内。

## 运行矩阵（真实宿主）

每个版本都是全新 `DSH_HOME` + 私有 pnpm/npm store + 私有端口，插件以 `link` 方式装进 `web` profile，并跑完整生命周期。

| 版本 | 安装/加载 | 工具注册 | 委托 | 回报 | 归档后恢复 | 委托人会话归档级联 | 备注 |
|---|---|---|---|---|---|---|---|
| 0.1.2-rc.1 | ✅ | 6/6 | ❌ | — | — | — | 宿主 preset 挂载 bug，创建会话即失败 |
| 0.1.5-rc.3 | ✅ | 6/6 | ✅ | ✅ | ⚠️ `restored:false` / `delivered:true` | ❌ | 无 `unarchiveSession` 与归档事件 |
| 0.1.7-rc.2 | ✅ | 6/6 | ✅ | ✅ | ✅ `restored:true` | ✅ | `running` 恒 false，工具常驻 |
| 0.2.0-rc.2 | ✅ | 6/6 | ✅ | ✅ | ✅ | ✅ | 同上，cwd 用会话头 |
| 0.2.1-rc.5 | ✅ | 6/6 | ✅ | ✅ | ✅ | ✅ | 有 `workingDirectory.get`，仍无 `state` |
| 0.2.2-rc.3 | ✅ | 6/6 | ✅ | ✅ | ✅ | ✅ | 完整：`state` + `when` + 双归档事件 |
| 0.2.2-rc.5 | ✅ | ✅（7 个工具由单测覆盖；宿主无 HTTP 工具列表接口） | 未重跑 | 未重跑 | 未重跑 | 未重跑 | 0.0.2 复核：rc.3→rc.5 插件调用面仅版本号变化，仍选 `latest`；rc.4/rc.5 只改 web-search 默认与 LiveShare 修复；发布版 94/94 单测（0.0.3） |
| 0.3.0-rc.1 | ✅（修复后） | ✅ 7/7（真实宿主探针：`guild_append, guild_collect, guild_list_quests, guild_list_workspaces, guild_publish_quest, guild_report, guild_resume`） | 未重跑（需模型凭据） | 未重跑 | 未重跑 | 未重跑 | 适配器 `v3`；修复前 `did not activate`（`ctx.root`），修复后无告警。工具常驻（宿主删除 `when`）；`state`、双归档事件保留 |

### <a id="030rc1"></a>0.3.0-rc.1 阻断与修复

**现象**：`dsh web` 启动日志 `warning: 1 entry did not activate`，`session-guild (dsh-session-guild):
Error: cannot get property "root" without inject`，调用栈指向 `lib/shared/quest-jobs.js` 的 `receiversOf()`。
整个条目激活失败，7 个工具全部未注册（宿主没有 HTTP tool-list 端点，用诊断副本打印 `ctx.tools.getAll()` 确认）。

**根因**：0.3.0-rc.1 把 vendored Cordis 升到 4.0.0-rc.12，根上下文只经 `ctx[Context.root]`（`Symbol.for('cordis.root')`）暴露，
普通属性 `ctx.root` 被移除且读取时按“未 inject 的服务访问”抛错。插件全仓只有一处读取：`lib/shared/quest-jobs.js:53`
`const scope = ctx?.root ?? ctx`。

**最小修复**（不引入新包，兼容新旧宿主）：

```js
const ROOT = Symbol.for('cordis.root')
function rootScopeOf(ctx) {
  try { const scope = ctx?.[ROOT]; if (scope !== undefined) return scope } catch {}
  try { const scope = ctx?.root; if (scope !== undefined) return scope } catch {}
  return ctx
}
```

**修复后仍需的降级适配**：0.3.0-rc.1 删除了 `tools.resolve/executable`（`register(tool,{when})` 一并移除），
`latest` 适配器的能力探测因此不成立，插件回落到 `v2`。功能可用但降级：`state` 不再读取（`running` 恒 false）、
只有 `session-stop` 级联（UI/API 的 `session-archived` 不触发）、7 个工具常驻所有会话。
恢复完整行为需新增 `v3` 适配器（放在 `latest` 之后、`v2` 之前）：

```js
export const v3Adapter = Object.freeze({
  id: 'v3', since: '0.3.0-rc.1', available: true,
  toolWhen: false, canUnarchive: true,
  accepts: c => c.sessionController && c.controllerState && c.presetCatalog && c.unarchive,
  presetOptions: catalogPresetOptions, directory: directoryViaService,
  state: sessionState, unarchive: unarchiveSession,
  archive: archiveWithStop,
  archiveEvents: Object.freeze([ARCHIVED_EVENT, STOP_EVENT]),
})
```

按需可见若要一并恢复，需改用 rc.1 的 `AgentToolRegistry` + `agent/created` / `agent-preset/selected`
（新增宿主包依赖；按[依赖政策](docs/architecture.md#依赖政策)需先证明净删除与边界匹配，否则先记为已知降级）。
`modelCatalog` 在 rc.1 被删除，但插件已回退到 `llm.resolveCallConfig`（仍在），无行为变化。

**验证状态**：修复已落到本仓库工作区（`lib/shared/quest-jobs.js` 的根解析 + `lib/shared/compat.js` 的 `v3` 适配器），并在
真实 `0.3.0-rc.1` 隔离宿主上验证：条目正常激活、无 `did not activate`、7 个工具全部注册、适配器 `v3`。
`node --check` 与 `test/compat.test.mjs`（9/9）、`test/jobs.test.mjs`（21/21）通过；适配器选择单测覆盖
`0.2.2+ → latest`、`0.3.0（无 toolWhen）→ v3`、`0.2.1（无 state）→ v2` 三档。
全量 `node --test` 当前 122/122 通过；目标实现拆分后的回归见最终报告。

## 能力首次出现版本

由各 tag 的 `packages/extensions/tool-cordis/src/api-catalog.ts` + 相关源码解析得出：

| 能力 | 首次出现 |
|---|---|
| `dsh.bundle` profile 组合 | 0.0.1-rc.5 |
| `sessionController.create/prompt` | 0.1.2-rc.1 |
| `permissionPresets.catalog()` | 0.1.7-rc.1 |
| `workspaceRegistry.unarchiveSession()` | 0.1.7-rc.1 |
| `workspace/session-stop` | 0.1.7-rc.1 |
| `approval.request(displayReason)` | 0.1.7-rc.2 |
| `workingDirectory.get()` | 0.2.1-rc.1 |
| `sessionController.state()` | 0.2.2-rc.1 |
| `tools.register(definition, { when })` | 0.2.2-rc.1 |
| `workspace/session-archived` | 0.2.2-rc.1 |

`SessionCreateRequest.workspaceId` 从 0.1.2-rc.1 起就存在且生效，不是 0.1.7 才有的能力。

> 运行矩阵中的 `6/6` 是改名前的 `dsh-workspace-guild@0.0.2` 实测时的工具数。当前源码注册 7 个 Session 相关工具
> （新增 `guild_collect`）。回报的 job 投递是能力探测式的：宿主有 `ctx.jobs` 时以
> 委托方会话为 owner 登记 `guild-quest` 任务，结果由 `job_output` 或
> `guild_collect` 读出；没有该服务时 `auto` 自动退回本文实测的 prompt 消息投递，
> 生命周期不变。

## 已知宿主问题（非插件）

- **0.1.2-rc.1**：`agent-presets` 的 `standard` preset 在创建会话时挂载失败，任何 `sessionController.create()` 都会失败。0.1.5 已修复。插件在该版本上能加载、列出工作区，但委托无法完成。
- **0.0.1-rc.5**：该 npm 包在本机启动即失败（`user patch-layer watching requires the Cordis HMR service`），且没有 `sessionController`；不在支持范围。
- **DSH 0.1.0 / 0.1.1 系列**：没有 `sessionController`，插件只注册工作区发现。

## 与旧版兼容性结论的差异

旧报告里的 P0（`sessionController.prompt` 少传 AbortSignal）和不写自定义 Session 事件的状态模型已在改名前的 `dsh-workspace-guild@0.0.1` 重写中修复；本报告基于改名前的 `dsh-workspace-guild@0.0.2` 的适配器实现重新实测：

- 三处 `prompt` 都传入不可取消信号或 `exec.signal`；
- 委托状态不落插件私有存储：`guild_publish_quest` 结果与投递/回报消息里的结构化 `guild.quest` / `guild.report` 块是事实来源，进程内 cache 在重启后从派生消息按需重建；
- 0.1.2–0.1.5 的 `catalog` / `unarchive` / 事件差异现在由适配器承担，而不是让调用点直接抛错。

## 测试与验证

```bash
cd <repo>/0.0.x
npm run check            # index.js、lib/、lib/tools/ 全部语法检查
node --test              # 73 个用例：适配器选择、四代宿主行为、cache 结构化重建、job 投递、回报模式
node .script/smoke.mjs   # 端到端假宿主冒烟
```

真实宿主矩阵（上表）是一次性验证的结论；逐版本安装、启动与探针脚本不随插件仓库保留。
