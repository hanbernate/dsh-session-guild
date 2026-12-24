# 工具参考

本页面向维护者，以及想确切知道“助手到底能做什么”的用户。包 README 只描述
工作方式，不罗列工具名。要求 DSH 0.3.0-rc.1+。

## 工具集合

| 工具 | 调用方 | 注册时机 | 作用 |
|---|---|---|---|
| `guild_list_workspaces` | 任意会话 | `apply` 时注册 | 列出本机与节点的工作区，标出当前工作区与远端 `node` 引用 |
| `guild_publish_commission` | commissionClient | `apply` 时注册 | 新建本机或远端 commissionSession、写入初始权限、按需选模型、保存委托、投递任务 |
| `guild_list_commissions` | commissionClient | `apply` 时注册 | 查看委托状态、节点与（本机）commissionSession 实时观测 |
| `guild_collect` | commissionClient | `apply` 时注册 | 按 `commissionId` 不等待地读取一条委托的回报（含重启/远端离线后的对账） |
| `guild_append` | commissionClient | `apply` 时注册 | 投递追加指令（本机或远端）；已完成时开下一轮并登记新的回报任务 |
| `guild_resume` | commissionClient | `apply` 时注册 | 用户要求后恢复/唤醒 commissionSession（本机或远端；显式指定 commissionIds 时含已结委托，供追加） |
| `guild_report` | commissionAgent | `apply` 时注册 | 轮内事件（`ask`/`accepted`）与终态（`declined`/`completed`）回报：终态结算该轮后台任务/写入远端报告；`declined` 可带拒绝反馈 |

7 个 Guild 工具都在 `apply` 时无条件注册。每个工具在执行时探测自己需要的
Session 服务：没有 `sessionController` 的 profile 上，工作区发现照常可用，
委托工具则以明确的错误说明缺少的服务。

只有 `guild_publish_commission` 带 `implementation`（**默认 `local`**）。`implementation` 的枚举在工具注册时从实现注册表现有实现生成：内置的 `local` / `p2p` / `guild-server` 与第三方注册的 label 都在其中；没有 `publish` 能力的实现不会出现在枚举里。省略时只使用 `local`，绝不会路由到远端；`p2p` / `guild-server` 以及其他实现都必须显式指定。
其余工具不接受 `implementation`：委托一旦创建，实现就由记录里的 `implementation` 决定——
`guild_append` / `guild_resume` / `guild_report` 按记录的 `implementation` 分派，
`guild_list_commissions` 对全部记录按各自实现观测，`guild_collect` 按 `commissionId` 刷新一条；
`guild_list_workspaces` 没有缓存上下文，执行时合并所有提供 `listWorkspaces` 的实现结果，并在每行标上来源 `implementation`。
扩展点、操作契约与上下文见 [契约与实现](../contracts.md)。

## 可见性

DSH 0.3.0 没有 `ToolRegistrationOptions.when`，因此 7 个工具在挂载后**始终可见**，
不再按 step 或按“是否发布/收到委托”隐藏。省下的提示词成本用归属检查兜底：每个
`execute()` 都会校验当前会话是否真的拥有对应委托，误用会被拒绝（例如对没有收到
委托的会话执行 `guild_report`）。

## `guild_list_workspaces`

- 输入：可选的 `group`（guild-server 节点组过滤；直连节点没有组，不受影响）。
- 输出：`{ workspaces: [{ id, title, description?, descriptionUpdatedAt?, path?, current, implementation, node?, routingId? }], nodes?: [{ id, name, url, groups?, implementation }], implementations?: [{ implementation, kind }], localError? }`。远端 p2p/Guild Server 行带 `description` 与可选 `descriptionUpdatedAt`（UTC ISO-8601；来自所属接收端 `receiver.allowedWorkspaces` 的 `{ id, description, descriptionUpdatedAt? }` 条目或描述提供方放在 workspace 描述符上的字段）；本地行只在描述提供方提供时透传这些字段。guild-server 行还可能带 `routingId`（server 的节点限定路由键，例如 `N1/main`）。描述写入由外部描述提供方负责，本插件不新增描述编辑工具。
  `implementation` 引用 implementations 中的条目，`node` 引用 nodes 中的条目；workspace 行不再重复节点的名称等描述信息或 implementation 的元数据。`implementations` 只列出完成本次发现的实现，`nodes` 只列出可达的节点。不可用的实现或节点直接省略，不返回状态字段。
- 本机项 `current` 会在解析 symlink 后比较工作区路径与调用会话的目录。目录优先来自
  `workingDirectory.get`，不可用时退回会话头里的 cwd。
- 配了节点时，远端项带 `node` 引用和**不含配置节点信息的 workspace id**；调用
  `guild_publish_commission` 时把 `workspace` 写成 `<node>/<id>`。guild-server
  在协议层把 workspace id 编码成 `<server 内部节点 id>/<远端 workspace id>`（例如
  `N1/main`），插件在 `guild_list_workspaces` 中把它保留为公开行的 `routingId`，
  同时去掉这个前缀得到兼容的 `id`；发布时再还原成 server 需要的路由键。因此单节点
  场景可继续写 `<配置节点 id>/<workspace id>`，同一 server 背后多节点同名工作区时写
  `<配置节点 id>/<routingId>`（例如 `S/N1/main`）精确指定；未限定且命中多个候选会
  报错并列出全部候选，不会静默取第一个。
  guild-server 的 `nodes[].groups` 是节点组的并集；单个节点不可用时会被省略，
  不影响本机和其他节点。
- `workspaceRegistry` 未挂载时：本机实现返回空列表，不设置 `localError`，
  远端发现照常工作。

## `guild_publish_commission`

- 输入：`implementation`（可选，已安装实现的 label，默认 `local`；内置值为 `local` / `p2p` / `guild-server`）、`workspace`（必填）、`commission`（必填）、`title`（必填）、`sandboxPermission`（可选）、
  `provider` / `model` / `reasoningEffort`（可选，仅本地委托的模型选择）、`files`
  （可选，绝对路径清单；省略时自动转发触发消息里的附件，`[]` 表示不带）、`group`
  （可选 ACL 组）、`access`（可选 ACL 模式）、`routingReason`（远端必填；为什么投递到该用户机/工作区，本地可选）、
  `routingSource`（可选，`user_selected | model_inferred`，默认 `model_inferred`；没有 `rule`/`confirmedByUser`）。`commission` 是
  目标与验收标准，不应包含执行计划。回报默认先在本会话确认；要跳过确认就在 `commission` 里
  明确授权（例如写「无需确认，直接回报」），其他回报要求也直接写进 `commission`，插件不追加。
  `title` 是这次委托的名字：commissionSession 在侧边栏里用它、`guild_list_commissions`
  也用它作为条目名，所以写成短标题（几个词，中文约 12 字以内），不要句子、不要复述需求、
  不带句末标点。`label` 只取 `title`；缺 `title` 时取 `commission` 首行前 40 字符。
- 标题按 UTF-8 字节预算组装（`titleMaxBytes`，默认 80）：放不下时先截断
  `（来自 <来源工作区>）` 这一层——剩余空间够就保留缩短后的工作区名，不够就整个去掉——
  标题本身最后才截，截断处补 `…`。
- 工作区解析顺序：精确 id、大小写不敏感的标题、路径 basename、symlink 感知的
  绝对路径。找不到时错误信息会列出可用工作区。
- **跨机实现**：`implementation` 默认 `local`；要跨机必须显式 `implementation: "p2p"` 或
  `"guild-server"`（或第三方实现的 label），此时 `workspace` 可写该实现接受的工作区 ref。
  远端必须提供 `routingReason` 与 `routingSource`（枚举 `user_selected | model_inferred`，默认
  `model_inferred`）；路由保存在记录 `extra.routing = { reason, source }` 并展示在接收端投递文案。
  远端发布不调用插件审批卡（`confirmPublishCommission` / `requireApproval` 只保留本地实现），目标由模型先用
  `guild_list_workspaces` 与用户交互选定。远端权限语义见下一条和 [docs/remote.md](../remote.md)。
- 允许当前工作区：目标就是调用方所在工作区时，在同一个工作区里新开一个与调用方并列的
  子会话，用来承接长任务、让主会话只留下目标和结果。子会话共用同一份 checkout，插件
  不做文件级冲突检测。
- 只拒绝空委托；文本长度不设上限，由模型自行决定。
- **工具结果（给 commissionClient）**：`{ commission }`。`commission` 是公开的 `Commission`
  快照：必有 `commissionId`、`title`、`workspace`、`status`、`round`；可选 `acceptance`
  （`pending | accepted`）、`question`（待回答问题 `{ text, askedAt }`）、`suggestedWorkspace`、
  `workspaceDescriptionUpdatedAt`、`implementation`、`sandboxPermission`、`files`、`jobId`、
  `delivery`、`archived`、`running`、`notes` 与 `extra`。`notes` 是字符串数组；`files` 是文件引用数组（名字、可选大小/摘要与一个
  `location`）；`location` 只有一个：`{ protocol, extra? }`，协议特有数据全部放在
  `location.extra`，工具不校验其内部结构。
  `status`、`round` 现在是发布结果的字段；幂等重放的状态写在 `notes` 里。
  `extra` 是实现特有的不透明对象，工具和输出 schema 不定义其内部结构：local 把
  `selection` 放在 `extra` 里；内置远端实现把 `remote` 拓扑、`group`/`access` 放在 `extra` 里，
  不以顶层字段返回；`guild-server` 无法得知实际授予的
  `sandboxPermission`，不把请求值当作授予值返回。`commissionSessionId`、`clientSessionId`、
  `path`、`workspacePath` 等内部字段不进入公开 `Commission` 或工具结果 JSON。
  commissionClient = 发起委托的会话（commissionClient/commissionAgent 是角色名，
  简称 client/agent）；承接委托的会话 = commissionSession。
- **持久化记录**：完整旧字段仍保存在工具结果的第二段 `{"kind":"guild.commission",…}` 文本块。
  它由实现用 `publishRender.publishCommissionBlock()` 生成 `pendingBlock`，再由工具的 `projectContent` 在结果 JSON
  之后附加，不在 `output.schema` 里；`Session.deriveMessages()`
  仍从该块重建 cache，因此 `implementation`、`clientSessionId`、`workspacePath`、`round`、
  `delivery`、`extra` 中的实现数据等没有真正消失，只是不再作为 commissionClient 可见的顶层返回字段。
- **结果渲染**：所有工具的 `output.render` 都按[项目规范](../conventions.md)返回可选的提示文本块和必有的结果对象紧凑 JSON 块（提示块在前，JSON 块在后）；提示块只用于 JSON 本身表达不了的模型提示，不把 JSON 字段翻译成自然语言，也不生成插件的自然语言回执。模型需要在自己的回复里用用户语言说明委托 id、目标工作区、文件、回报任务和 `notes` 等结果，不要把 JSON 原样当作给用户的摘要。
- **ACL 与 sandbox 权限是两套概念。** `group` 是接收 ACL 组（可省略；server 解析为
  owner 主 group，响应/状态返回有效值；owner 无主 group 或歧义时由 server 要求显式
  指定）。`access` 是 owner / 有效 group / other 的三位八进制字符串，默认 750；直连没有
  group，group 位为 0。`sandboxPermission` 仍是 commissionSession 的 sandbox preset，不受 `access` 影响。
- **没有回报模式参数。** 投递的需求正文就是 `commission` 原文。默认回报纪律是先在
  commissionSession 里与用户确认再回报；需要跳过确认（例如无人值守任务）或增加其他要求时，
  由调用方在 `commission` 里明确写出来。
- 本机权限解析顺序：
  1. 显式 `sandboxPermission` 参数，并按宿主权限目录校验；
  2. `defaultPermissionPreset`（配置值不存在时退回 `read-only` 或目录第一项）；
  3. `null` 表示继承调用方当前权限，包括自定义的沙箱/审批策略。
- **远端权限解析顺序**（与上面不同，且永不继承）：
  1. commissionSession 一律用**远端**的 `defaultPermissionPreset` 启动；远端为 `null` 时回落
     `read-only`（没有调用方会话可继承）；
  2. 显式 `sandboxPermission` 只是**需求声明**：写进投递文案，由接收会话按 `guild-receive` 判断；
      它不改变起始权限，也不会被某个“声明的权限上限”拒绝（本机已不再声明权限上限，
      旧 `allowedPermissions` 配置键已删除，接收侧按 `guild-receive` skill 判断）；
  3. 远端 sandbox/approval 策略照常生效，需要更高权限时由那个会话里的人放行。
- `requireApproval: true` 时，在创建任何东西之前先弹确认卡。commissionClient 会话的审批策略
  为 `never` 时，委托会被拒绝，而不是未经确认就启动。
- 在投递需求之前登记回报载体：`reportDelivery` 为 `auto`（默认）时，宿主有 `jobs`
  服务就用一个归属于调用方会话的后台任务（`guild-commission`），否则退回消息投递；
  `job` 强制后台任务（宿主不支持时发布失败），`prompt` 强制旧的消息投递。
- 工具结果带 `jobId`：结果就绪后由 `job_output` 读取，`guild_report` 不会往 commissionClient
  会话投递用户消息，也不会因为等待委托而占用 commissionClient 会话的 turn。结算句柄放在
  应用根上下文中、跨实例共享，HMR 热重载后的新实例仍能结算重载前登记的任务并触发完成通知；
  只有句柄确实缺失（旧版本遗留或不同应用根）时回报才会只被记录，`guild_collect` 会点名仍处
  `running` 的僵尸任务并给出释放名额的 `job_kill` 动作。
- 模型选择（可选）：
  - 仅适用于**本地委托**。远端实现会直接拒绝 `provider` / `model` /
    `reasoningEffort`，固定使用目标节点的部署默认模型，wire 上不带 `selection`。
  - `provider` 与 `model` 必须同时给出或同时省略；`reasoningEffort` 需要两者。
    只给一半会在创建会话之前失败，避免静默退回部署默认模型。
  - 顺序固定：创建会话 → 等 live → 写权限 → **选模型** → 重命名 → 登记回报任务 →
    投递。因此 commissionSession 的第一个模型步就用该模型。
  - 可用性在投递前确认：优先 `sessionController.modelCatalog()`，没有它时用
    `llm.resolveCallConfig()`（`selectModel` 内部做的是同一项校验）。不可用时抛错，
    错误带 session id，需求不会投递，也就不会出现"跑了错误模型"的委托。
  - 设置优先用 `agents.get(sessionId).model.select(selection)`：只影响该会话，
    **不改部署默认模型**。宿主没有 Agent 级选择时才退回
    `sessionController.selectModel`，此时 `notes` 会明说该调用同时改写了部署默认模型。
  - 两者都没有时，带模型的发布直接失败（不静默降级）；目录与 `llm` 服务都没有时
    无法预检，会在 `notes` 里注明"无法确认可用性"后继续。
  - 选择会写进 `guild.commission` 块 `extra.selection`、结果的 `commission.extra.selection` 和委托记录；
    `guild_list_commissions` 通过 `commission.extra.selection` 显示模型。
- 本机实现用 `sessionController.create({ workspaceId })` 创建会话，短暂等待它变为 live，
  写入一次权限，按需选模型，重命名会话，写入内存 cache，最后才投递需求。
- 远端实现走 `lib/p2p/tools`（direct）或 `lib/guild-server/tools`（guild-api），分别经 `p2pTool` / `guildServerTool` 聚合命名空间调用：由节点创建普通会话并投递；commissionClient 记录
  实现自己的 `extra.remote`（`{ role: "client", node, nodeName, commissionId }` 等），并启动/复用该节点的链路（Guild Server 为 SSE，p2p 为状态轮询）
  链路。guild-server 的 `commissionId` 是唯一标识，wire 上没有 commissionSession `sessionId`，因此
  记录不带 `commissionSessionId`，后续用 `commissionId` 追加/继续。远端回报通过推送或
  `guild_collect` 对账写回；本机没有 `jobs` 时降级为 collect-only（节点已经接收，不能
  回滚发布）。
- 投递使用全新的、永不中止的信号：停止 commissionClient turn 不会取消一个已经创建了会话的
  委托。
- 投递失败时 cache 记录变为 `failed`（重启后不会重建失败记录），工具抛出带
  session id 的错误，方便手动清理空会话。
- 归档 commissionClient 会话时，index 在组装层挂载的 local `lifecycle.mountLocalLifecycle` 会级联归档该 commissionClient 的本地 commissionSession。

投递的提示词包含任务原文（目标/验收标准）和一个结构化的 `guild.commission` 块（委托 id、
commissionClient/commissionSession id、工作区、路径、权限、轮次、回报载体；本地委托带模型时还有
`extra.selection`）；不包含执行计划、方案或步骤。怎么执行由 commissionAgent 会话决定；回报默认
先在本会话确认，只有 `commission` 明确授权跳过时才直接回报，插件不追加回报纪律。

## `guild_list_commissions`

- 输入：无。
- 输出：`{ commissions: Commission[] }`，包含调用方创建过的每条记录，按消息顺序（委托先后）排列；
  每个元素就是与 `guild_publish_commission` 相同的 `Commission` 结构。
- `status` 是委托状态：`in_progress`、`completed`、`declined`、`failed` 或 `cancelled`。
  远端记录的目标信息在 `extra` 中；链路离线/鉴权失败会作为 `notes` 出现，不改变状态。重建时 report 用户
  消息（`report:<commissionId>` / `report:<commissionId>:r<n>` / `guild.report` 块）会按轮次把记录置为
  `completed`。
- `round` 是当前轮次（publish 为 1，每次重开加 1）；模型选择在 `commission.extra.selection`
  （`{ provider, model, reasoningEffort? }`），未指定时没有该字段。
- 远端实现的 ACL 在 `commission.extra.group` / `commission.extra.access`；server-mode 的有效值从
  `POST /commissions` 的 `Commission.group` / `Commission.access` 读取（publish 响应不再回显）。
- `archived` 和 `running` 只是实时观测。宿主没有 `sessionController.state` 时，
  `running` 恒为 `false`。
- 投递或权限警告会放在 `notes` 里。

## `guild_append`

- 输入：`commissionId`（必填，`guild_publish_commission` 返回的委托 id）、`message`（必填）、
  `files`（可选，绝对路径清单；省略时自动转发触发消息里的附件，`[]` 表示不带）。
  不再接受 `sessionId`：所有实现都用 `commissionId` 定位委托。
- 只有该委托的 commissionClient 会话可以发送。
- commissionSession 已归档时拒绝：本机实现报
  `会话 <sessionId> 已归档；请调用 guild_resume 并传入 commissionIds ["<commissionId>"] 恢复后再追加`，
  远端接收端报 `会话 <sessionId> 已归档；请先调用 guild_resume`。
  （没有 `unarchiveSession` 的 profile 会另外说明该路径不通，只能原地唤醒）。
- `approveAppend: true` 时，投递前先请求审批。
- 追加消息作为用户消息投递，并在 commissionSession 里开始一轮。
- `in_progress`：只投递（steering），不新开任务、轮次不变；commissionSession 这一轮的回报照旧
  结算原有的后台任务。
- `completed`：开第 N+1 轮。**先**登记新的 `guild-commission` 后台任务（owner 仍是 commissionClient），
  把记录改回 `in_progress`（带 `round` 与新 `jobId`），**再**投递；投递的消息附
  `guild.commission` 块（含 `round` / `jobId`）。登记不了新任务时在投递前失败，记录保持
  `completed`；投递失败则回滚到上一轮的 `completed` 状态并结算失败的新任务。
- `cancelled` / `failed` / `declined`：拒绝（没有可继续的开放轮次，`guild_resume` 也不会选中它们），提示新开一条委托。
- 追加消息就是调用方给的 `message`；插件不再按模式注入回报句，`guild.commission` 块也不带
  `mode`。
- 返回 `{ commission, delivered }`；`commission` 使用与 publish/list 相同的 `Commission` 结构，
  append 后观测到的 `running` 放在 `commission.running`，提示在 `commission.notes` 中。
  `commissionSessionId` 不公开。Guild Server 实现 append 响应 `data` 为 `{}`，轮次以本地记录为准。

## `guild_resume`

- 输入：可选的 `commissionIds`；省略表示所有**未完成**（`in_progress`）委托。
- 显式给出 `commissionIds` 时，`completed` 的委托也接受：只做归档恢复与唤醒（唤醒消息
  注明「等待 `guild_append` 追加下一轮、不要主动回报」），**不改状态、不开轮次、
  不登记回报任务**——轮次与回报任务仍由随后的 `guild_append` 决定。省略 `commissionIds`
  永远不碰 `completed` 的委托。这条路径解决了
  「append 要求先 resume、resume 只认未结轮次、未结轮次只能由 append 打开」的循环依赖。
- commissionSession 已归档且宿主支持时，用 `workspaceRegistry.unarchiveSession` 恢复原会话，
  再投递“继续”消息。绝不会新建会话。
- 唤醒语只要求接着上一轮继续；是否回报、何时回报由委托正文决定，插件不注入模式文案。
- 没有 `unarchiveSession` 的 profile：原地唤醒 commissionSession，并在结果里注明它仍在
  归档列表中。
- 已在执行的 commissionSession 会被跳过，避免重复投递。
- 成功唤醒会更新 `resumedAt` 并递增 `resumeCount`（`completed` 记录同样只追加这两个
  元数据字段，状态保持 `completed`）。
- 返回 `{ resumed: [{ commission, restored, delivered }] }`；提示信息在
  `commission.notes` 中，`commissionSessionId` 不公开。

## `guild_report`

- 输入：`summary`（必填，不能为空）、`outcome`（可选，`ask`/`accepted`/`declined`/`completed`，默认
  `completed`）、`artifacts`（可选，`[{ path, description? }]`，用本机路径标识产物，仅 `completed` 支持）、
  `files`（可选，绝对路径清单，文件传输层，仅 `completed` 支持）、`suggestedWorkspace`（仅 `declined`，与 publish 兼容的
  workspace ref）、`workspaceDescriptionUpdatedAt`（仅 `declined`，UTC ISO-8601，仅确实更新本机描述时填）。插件为每个文件导出一个位置引用
  `{ name, bytes?, sha256?, location: { protocol, extra? } }`；工具载荷只带位置，不带字节。
  不同 protocol 由对应实现负责把字节放到可拉取的位置；接收方收到位置后按协议主动拉取。
  `artifacts` 中列出的路径会自动并入 `files`；报告只保存 `{ file, description? }`，其中 `file` 是
  同一报告 `files` 数组的下标。产物必须是普通文件（目录请先打包），不再保存路径、存在性、大小或目录标记。
  `location.extra` 由协议实现定义，工具不校验。
- 输出是 agent 侧的动作回执：`{ delivered, delivery, settled, to, commissionId, round, reportSeq?, outcome,
  note?, files?, artifacts?, suggestedWorkspace?, workspaceDescriptionUpdatedAt? }`，不是 `Commission`，也不包在 `{ commission }` 里；`note`
  仍是单个字符串。工具结果是该对象的 JSON；`guild.report` 持久化记录块（含 `outcome`/`reportSeq`/`summary`/`askedAt`/`artifacts`/`files`/拒绝反馈字段）由 `projectContent` 追加在结果之后。`artifacts` 指向 `files`，不再附带“文件未跨机传输”的提示块。
- 只有收到过委托的 commissionSession 可以回报。
- **轮内事件与终态**：`ask` 只设置一个待回答问题（同一时刻一个，回答由 `guild_append` 投递且不新开 round），
  不改变委托状态/接受状态、不结算 job；`accepted` 把接受状态从 `pending` 改为 `accepted`（每轮最多一次，可在
  `ask` 前后，不结算）；`declined`/`completed` 是终态，同一轮重复终态会被拒绝，终态只成功一次。远端流程
  要求评估后先 `ask` 或 `accepted`/`declined`，不能直接 `completed`（本地保留直接终态）。每轮内 `reportSeq`
  单调递增，同一 `(commissionId, round, reportSeq)` 幂等；不新增 `reportId`。
- **默认先确认再回报。** 把摘要、改动与待确认事项发在 commissionSession 里，问用户是否发送
  并等明确回答，确认后再调用 `guild_report`；只有 `commission` 明确授权跳过确认（例如写
  「无需确认，直接回报」）才可跳过。回报结算本轮且不可重发（commissionClient 要 `guild_append` 才开下一轮）：晚报只多
  一个往返，早报不可撤销；用户没回应时本轮保持 `in_progress` 是正常状态，不是失败。
- 后台任务投递（`delivery: "job"`）：用摘要结算 commissionClient 会话的 `guild-commission` 任务
  （`JobOutcome.result`），并把记录置为 `completed`。`job_output` 会一次性交出该
  结果；正在 `job_output(wait)` 上的等待者会让 Host 跳过完成通知。整个过程不产生
  `user/message`，commissionClient 会话不会因为等待而处于 running。
- 接收任务找不到结算句柄时只记录状态与摘要，不投递消息；commissionClient 之后用
  `guild_collect` 读取。动作回执会带一条 `note` 区分两种情况：任务仍 `running`
  只是句柄丢了（旧版本遗留或来自不同应用根；名额仍被占用，commissionClient 可 `job_kill`
  释放），或任务已不存在/已终止（重启、owner 释放、被终止）。
  工具描述要求 commissionSession 把这类警告一并写进摘要，commissionClient 从回报摘要里就能看到。
  旧的 `prompt` 委托保持原来的消息投递。
- 回报文本（仅 `prompt` 模式）是纯文本，刻意避免 Host 的 `dsh-session:` 引用形式：
  裸 id 会让接收 turn 解析失败，而规范化 URI 会让 commissionSession 的 surface 被反复注入
  commissionClient 会话的后续 turn。
- 摘要不截断（长度由模型决定），并写进 `guild.report` 记录块（commissionSession 自己的工具
  结果里，含 `round`、`outcome`、`artifacts`、`files`），作为重启后的补读来源。prompt 投递的
  请求身份按轮次区分：第 1 轮是 `report:<commissionId>`，第 n 轮是 `report:<commissionId>:r<n>`。
- `artifacts` 只保存对 `files` 的引用：`{ file, description? }`，`file` 指向同一报告的
  `files` 数组下标；不再在产出机器上 `stat` 产物，也不保存本机绝对路径、存在性、大小或目录标记。
  路径由工具入参给出并自动并入 `files`，随后按文件协议导出和传输。
- 展示产物时按 `file` 下标解析对应的 `FileRef`（`name`、`bytes` 等）再拼单行文本；引用缺失时
  退化为“文件 #下标”。
- 跨机 commissionSession（`extra.remote.role === "agent"`）不向本地 commissionClient 投递：它写入本会话的
  `guild.report` 块与内存 cache，由 commissionClient 轮询取回（Guild Server 侧由 server 推 SSE）。commissionClient
  从推送或 `guild_collect` 对账读到摘要/拒绝与产物。
- `outcome: "declined"` 是接收方拒绝委托的唯一表达：同一轮关闭为 `declined`，commissionClient
  的回报任务以失败结算并带原因；可带 `suggestedWorkspace` 与 `workspaceDescriptionUpdatedAt`；
  不需要 `guild_decline_commission` 之类的专用工具。

## `guild_collect`

- 输入：`commissionId`（必填）。返回 `{ commission, report? }`；`commission` 是与其它工具相同的
  `Commission` 结构，不再返回数组。
- 回报内容放在可选的 `report` 字段里，结构与其它地方的 report 值一致：
  `{ commissionId, round, outcome, summary?, artifacts?, files? }`（`report` 只在终态返回；非终态的
  `acceptance` 与待回答 `question` 在 `commission` 视图里，且 `guild_list_commissions` 同样反映）。
- 报告里的 `artifacts` 只保存对同一报告 `files` 的引用；需要文件本体时查看 `report.files`。
- 不等待、不轮询、不开启 turn：`completed`/`declined` 带 `report`，`in_progress` 表示
  本轮回报还没到；commissionSession 在执行或等确认时也是 `in_progress`，这是正常状态，不是失败。
- 冷读历史页时按轮次取最新一条 `guild.report`；只有旧轮回报时不会把新轮置为
  `completed`，而是返回说明性 `notes`。
- 报告来源按顺序：内存 cache（`guild_report` 写入）→ live commissionSession 的派生消息 →
  冷读 commissionSession 的历史页（`sessionController.events`，找 `guild.report` 块，并从块里恢复
  `round`/`outcome`/`reportSeq`/`summary`/`artifacts`/`files` 与拒绝反馈字段）。
- 记录已 `completed` 但本轮回报任务仍处 `running`（旧版本遗留或来自不同应用根的僵尸任务）
  时，`notes` 会点名该任务并给出清理动作：`job_kill` 释放名额——它只结算任务本身，
  不会改动这条已完成的委托记录。
- 解释性 `notes` 会说明 commissionSession 未加载、历史读取失败等无法确认的情况。
- 远端记录：未完成时向节点做**一次**状态对账（不是周期轮询）。成功则写入
  `completed`/`declined`、摘要、`artifacts` 与文件引用；节点不可达时返回
  “暂时不可达、仍保持 in_progress、恢复后自动对账”的 `notes`，不把委托判失败。
  远端目标信息与 ACL 在 `commission.extra` 中；实现提示（链路状态、远端产物未传输）由实现的
  `observe` 写入 `commission.notes`。

## 注册细节

- `permissionPresets` 由插件级 `inject` 保证；7 个 Guild 工具（含
  `guild_list_workspaces`）由 `mountCommissionTools` 在 `apply` 时一起注册，随插件释放。
  `sessionController` 与 `workspaceRegistry` 都不是注册前提：它们在 `execute()`
  时按需探测（没有本机 registry 时本机发现返回空列表，本机发布时会给出明确错误）。
- `permission-presets/catalog-changed` 事件会触发重新注册，让
  `guild_publish_commission` 的权限 enum 与实时目录一致。
- 两个归档事件（`workspace/session-archived`、`workspace/session-stop`）都会触发
  `lifecycle.cascadeArchive`：归档 commissionClient 的 commissionSession。
- 注销只释放最近一次注册创建的定义。

## 随包技能

插件的 `apply` 在挂载工具之前还会挂载随包 skill：[lib/runtime/skills.js](../../lib/runtime/skills.js)
的 `skills.mountGuildSkills(ctx)` 通过 `ctx.inject(['skills'])` 等技能服务就绪后注册一个
provider，四个 `SKILL.md`（`guild-workflow`、`guild-p2p`、`guild-server`、`guild-receive`）
随包发布、不复制到 skills 目录；插件禁用时 provider 一并移除，profile 没有
skill registry 时只打一条警告，工具仍照常工作。

- `guild-workflow`：工具之间的配合（publish → report → collect → append → resume）。
- `guild-p2p`：直连 p2p 的配对、身份密钥、receiver 路由与 401/403/超时排查。
- `guild-server`：Guild Server 接入的 `guildServer[]`、receiver 推送接收、服务端缓存与排错。
- `guild-receive`：commissionAgent 节点接收远端委托前的接受策略。

工具定义只描述单个工具，跨工具的工作流与远端约定放在这四个 skill 里。

## 工具实现

`lib/tools/` 是入口层：公开定义（`name` / `description` / `parameters`）、参数与
记录校验、按 `lib/contracts/` 注册表分派；每个工具文件导出与文件同名的命名空间
（例如 `append` 的 `append.createAppendTool` 与 `append.render`），公共块构造在
`lib/tools/render.js` 的 `render` 命名空间（`render.resultBlocks` / `render.remoteArtifactsHint`），并由 `test/render.test.mjs` 逐分支覆盖。工具与 `render` 命名空间仅作为模块内导出供 `register.js` 与包内测试按相对路径 import；`package.json` 的 `exports` 不暴露 `lib/tools/` 子路径，外部消费者不能通过包名访问。本层不直接访问宿主
服务，实际工作由 `runtime` 与实现完成，工具之间不互相 import；内置实现
分别在 [local.md](local.md)、[p2p.md](p2p.md)、
[guild-server.md](guild-server.md)，它们由 `lib/contracts/builtins.js` 注册，注册契约见
[contracts.md](../contracts.md)。

文案约定：每个工具文件的静态文案集中在模块级 `PARAMETER_DESCRIPTION` 常量（`'...' + '...'` 拼接，
便于 review 与 diff），schema 只保留结构；依赖运行时目录的文案保留为计算字段
（如 `sandboxPermissionField`）；`implementation` 枚举由 `publishImplementationField(registry)` 按当前注册表生成。

| 文件 | 用途 |
|---|---|
| `lib/tools/register.js` | 导出 `register` 命名空间（`register.createRegistration` / `register.mountCommissionTools`）：工具集、注册/注销与挂载；归档级联由 `lib/local/lifecycle.js` 的 `lifecycle.mountLocalLifecycle` 订阅，注册时机见上节。 |
| `lib/tools/render.js` | 导出 `render` 命名空间（`render.resultBlocks` / `render.remoteArtifactsHint`）：构造可选的提示文本块 + 结果对象紧凑 JSON 块，以及共享的远端产物提示；各工具的 `render` 在各自 tool 命名空间中（如 `append.render`）。 |
| `lib/tools/list-workspaces.js` | 导出 `listWorkspaces` 命名空间（`listWorkspaces.createListWorkspacesTool` / `listWorkspaces.render`）：入口定义；调用所有提供 `listWorkspaces` 的实现并合并，`group` 只传给处理它的实现（内置中是 guild-server）。 |
| `lib/tools/publish-commission.js` | 导出 `publishCommission` 命名空间（`publishCommission.createPublishCommissionTool` / `publishCommission.render`）：入口定义；按 `implementation` label 解析实现并调用其 `publish`。 |
| `lib/tools/list-commissions.js` | 导出 `listCommissions` 命名空间（`listCommissions.createListCommissionsTool` / `listCommissions.render`）：入口定义；按记录的 `implementation` 调用对应实现的 `observe`，合并链状态与 `notes`。 |
| `lib/tools/collect.js` | 导出 `collect` 命名空间（`collect.createCollectTool` / `collect.render`）：入口定义；按 `commissionId` 校验归属，按记录的 `implementation` 调用对应实现的 `refresh`，再投影成 `{ commission, report? }`。 |
| `lib/tools/append.js` | 导出 `append` 命名空间（`append.createAppendTool` / `append.render`）：入口参数/记录归属校验；按记录的 `implementation` 分派到对应实现的 `append`。 |
| `lib/tools/resume.js` | 导出 `resume` 命名空间（`resume.createResumeTool` / `resume.render`）：入口选择记录（省略 `commissionIds` 只取 `in_progress`，显式点名也接受 `completed`）；按记录的 `implementation` 分派并汇总 resumed 行。 |
| `lib/tools/report.js` | 导出 `report` 命名空间（`report.createReportTool` / `report.render`）：入口参数/记录校验；按 commissionAgent 记录的 `implementation` 分派到对应实现的 `report`。 |

委托/会话状态转换见 [lifecycle.md](../lifecycle.md)；模块划分与状态模型见
[architecture.md](../architecture.md)。
