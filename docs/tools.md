# 工具参考

本页面向维护者，以及想确切知道“助手到底能做什么”的用户。包 README 只描述
工作方式，不罗列工具名。

## 工具集合

| 工具 | 调用方 | 注册时机 | 作用 |
|---|---|---|---|
| `guild_list_workspaces` | 任意会话 | `apply` 时始终注册 | 列出本机与 peer 的工作区，标出当前工作区与远端 `ref` |
| `guild_publish_quest` | 委托人 | Session 服务就绪后 | 新建本机或远端受托会话、写入初始权限、按需选模型、保存委托、投递任务 |
| `guild_list_quests` | 委托人 | Session 服务就绪后 | 查看委托状态、peer 与（本机）受托会话实时观测 |
| `guild_collect` | 委托人 | Session 服务就绪后 | 不等待地读取委托回报（含重启/远端离线后的对账） |
| `guild_append` | 委托人 | Session 服务就绪后 | 投递追加指令（本机或远端）；已完成时开下一轮并登记新的回报任务 |
| `guild_resume` | 委托人 | Session 服务就绪后 | 用户要求后恢复/唤醒受托会话（本机或远端；显式指定 questIds 时含已结委托，供追加） |
| `guild_report` | 被委托人 | Session 服务就绪后 | 回报本轮摘要/拒绝与产物：结算该轮的后台任务或写入远端报告，并把该轮置为 completed/declined |

`guild_list_workspaces` 是唯一在 Session 服务挂载前就可用的工具；0.1.2 之前的宿主
上，它也是唯一注册的工具。

## 可见性

`guild_list_workspaces` 和 `guild_publish_quest` 在每个会话都可见。

其余四个工具在 DSH 0.2.2-rc.1+ 上按 step 准入，使用
`ToolRegistrationOptions.when`，由从 `Session.deriveMessages()` 重建的内存 cache 决定：

- 发布过委托的会话能看到 `guild_list_quests`、`guild_collect`、`guild_append`、`guild_resume`；
- 收到过委托的会话能看到 `guild_report`。投递的 `guild.quest` 块随需求进入消息，
  所以受托会话从第一步就能看到它。

Session log 只追加、不删除，cache 重建后工具仍然可见。这里没有角色层；cache 是
内存的，可随时从派生消息重建。工具从隐藏变为可见时，Host 会用 `tool-addition`
开发者消息告知模型。

0.2.1 及更早没有 `when`，七个 Session 相关工具在每个会话都注册。每个 `execute()` 内的归属检查
仍然生效，误用会被拒绝，只是省不下提示词。

## `guild_list_workspaces`

- 输入：可选的 `group`（guild-server 节点组过滤；直连对端没有组，不受影响）。
- 输出：`{ workspaces: [{ id, title, path, current, peer?, peerName?, nodeId?, nodeName?, nodeGroups?, ref? }], peers? }`。
  未配置 `remote[]`/`guildServer[]` 时与旧版完全一致（只有 `workspaces`）。
- 本机项 `current` 会在解析 symlink 后比较工作区路径与调用会话的目录。目录优先来自
  `workingDirectory.get`，不可用时退回会话头里的 cwd。
- 配了 peer 时，远端项带 `peer`/`peerName`/`ref`（`peerId/workspaceId`）；guild-server
  的 workspace id 本身是 `nodeId/remoteId`，所以 ref 形如
  `peerId/nodeId/remoteId`。它可直接作为 `guild_publish_quest` 的 `workspace`。
  guild-server 节点还会带 `nodeGroups`，`peers[].groups` 是节点组的并集。单个 peer
  失败只出现在 `peers[].ok=false` + `error`，不影响本机和其他 peer。
- `workspaceRegistry` 未挂载时：没有 peer 仍然报错；配了 peer 时本机列表为空，并在
  `localError` 中说明，远端发现照常工作。

## `guild_publish_quest`

- 输入：`workspace`（必填）、`quest`（必填）、`title`（必填）、`permission`（可选）、
  `provider` / `model` / `reasoning_effort`（可选，仅本地委托的模型选择）、`files`
  （可选，绝对路径清单；省略时自动转发触发消息里的附件，`[]` 表示不带）、`group`
  （可选 ACL 组）、`access`（可选 ACL 位）。`quest` 是
  目标与验收标准，不应包含执行计划；回报纪律需要时直接写进 `quest`，插件不追加。
  `title` 是这次委托的名字：受托会话在侧边栏里用它、`guild_list_quests`
  也用它作为条目名，所以写成短标题（几个词，中文约 12 字以内），不要句子、不要复述需求、
  不带句末标点。旧调用只带 `description` 时仍按标签处理，重启重建也能还原。
- 标题按 UTF-8 字节预算组装（`titleMaxBytes`，默认 80）：放不下时先截断
  ` (from <来源工作区>)` 这一层——剩余空间够就保留缩短后的工作区名，不够就整个去掉——
  标题本身最后才截，截断处补 `…`。
- 工作区解析顺序：精确 id、大小写不敏感的标题、路径 basename、symlink 感知的
  绝对路径。找不到时错误信息会列出可用工作区。
- **跨机目标**：`workspace` 可写 `peerId/workspaceId`（或 peer 显示名），此时在远端
  创建普通会话；裸名字先按本机规则匹配，失败后再在所有在线 peer 中找唯一匹配，多个
  匹配会报歧义并列出 `ref`。远端权限语义见下一条和 [docs/remote.md](remote.md)。
- 允许当前工作区：目标就是调用方所在工作区时，在同一个工作区里新开一个与调用方并列的
  子会话，用来承接长任务、让主会话只留下目标和结果。子会话共用同一份 checkout，插件
  不做文件级冲突检测。
- 只拒绝空委托；文本长度不设上限，由模型自行决定。
- **ACL 与 sandbox 权限是两套概念。** `group` 是接收 ACL 组（可省略；server 解析为
  owner 主 group，响应/状态返回有效值；owner 无主 group 或歧义时由 server 要求显式
  指定）。`access` 默认 750（owner rwx / 有效 group r-x / other ---）；直连没有 group，
  group bits 为空。`permission` 仍是目标会话的 sandbox preset，不受 `access` 影响。
- **没有回报模式参数。** 投递的需求正文就是 `quest` 原文；需要「先确认再回报」这类
  纪律时，由调用方写进 `quest`。
- 本机权限解析顺序：
  1. 显式 `permission` 参数，并按宿主权限目录校验；
  2. `defaultPermissionPreset`（配置值不存在时退回 `read-only` 或目录第一项）；
  3. `null` 表示继承调用方当前权限，包括自定义的沙箱/审批策略。
- **远端权限解析顺序**（与上面不同，且永不继承）：
  1. 受托会话一律用**远端**的 `defaultPermissionPreset` 启动；远端为 `null` 时回落
     `read-only`（没有调用方会话可继承）；
  2. 显式 `permission` 只是**需求声明**：写进投递文案，由接收会话按 `guild-receive` 判断；
      它不改变起始权限，也不会被某个“声明的权限上限”拒绝（本机已不再声明权限上限，
      旧 `allowedPermissions` 配置键已删除，接收侧按 `guild-receive` skill 判断）；
  3. 远端 sandbox/approval 策略照常生效，需要更高权限时由那个会话里的人放行。
- `requireApproval: true` 时，在创建任何东西之前先弹确认卡。委托人会话的审批策略
  为 `never` 时，委托会被拒绝，而不是未经确认就启动。
- 在投递需求之前登记回报载体：`reportDelivery` 为 `auto`（默认）时，宿主有 `jobs`
  服务就用一个归属于调用方会话的后台任务（`guild-quest`），否则退回消息投递；
  `job` 强制后台任务（宿主不支持时发布失败），`prompt` 强制旧的消息投递。
- 工具结果带 `jobId`：结果就绪后由 `job_output` 读取，`guild_report` 不会往委托人
  会话投递用户消息，也不会因为等待委托而占用委托人会话的 turn。回报对插件代码的
  HMR 热重载免疫（结算句柄跨实例存活）；万一 completed 的委托其任务从未结算，
  `guild_collect` 会点名该任务并给出释放名额的 `job_kill` 动作。
- 模型选择（可选）：
  - 仅适用于**本地委托**。远端目标会直接拒绝 `provider` / `model` /
    `reasoning_effort`，固定使用目标节点的部署默认模型，wire 上不带 `selection`。
  - `provider` 与 `model` 必须同时给出或同时省略；`reasoning_effort` 需要两者。
    只给一半会在创建会话之前失败，避免静默退回部署默认模型。
  - 顺序固定：创建会话 → 等 live → 写权限 → **选模型** → 重命名 → 登记回报任务 →
    投递。因此受托会话的第一个模型步就用该模型。
  - 可用性在投递前确认：优先 `sessionController.modelCatalog()`，没有它时用
    `llm.resolveCallConfig()`（`selectModel` 内部做的是同一项校验）。不可用时抛错，
    错误带 session id，需求不会投递，也就不会出现"跑了错误模型"的委托。
  - 设置优先用 `agents.get(sessionId).model.select(selection)`：只影响该会话，
    **不改部署默认模型**。宿主没有 Agent 级选择时才退回
    `sessionController.selectModel`，此时 `notes` 会明说该调用同时改写了部署默认模型。
  - 两者都没有时，带模型的发布直接失败（不静默降级）；目录与 `llm` 服务都没有时
    无法预检，会在 `notes` 里注明"无法确认可用性"后继续。
  - 选择会写进 `guild.quest` 块的 `selection` 字段、工具结果和委托记录；
    `guild_list_quests` 会显示模型。
- 本机目标用 `sessionController.create({ workspaceId })` 创建会话，短暂等待它变为 live，
  写入一次权限，按需选模型，重命名会话，写入内存 cache，最后才投递需求。
- 远端目标走 `lib/remote/tools`（direct）或 `lib/guild-server/tools`（guild-api）：由对端创建普通会话并投递；发起端记录
  `remote: { role: "client", peer, peerName, questId }`，并打开/复用该 peer 的 SSE
  链路。guild-server 的 `questId` 是唯一标识，wire 上没有受托会话 `sessionId`，因此
  记录的 `contractorSessionId` 为空，后续用 `questId` 追加/继续。远端回报通过推送或
  `guild_collect` 对账写回；本机没有 `jobs` 时降级为 collect-only（对端已经接收，不能
  回滚发布）。
- 投递使用全新的、永不中止的信号：停止委托人 turn 不会取消一个已经创建了会话的
  委托。
- 投递失败时 cache 记录变为 `failed`（重启后不会重建失败记录），工具抛出带
  session id 的错误，方便手动清理空会话。
- 归档委托人会话时，`guild_publish_quest` 导出的 `cascadeArchive` 会级联归档该委托人的受托会话。

投递的提示词包含任务原文（目标/验收标准）和一个结构化的 `guild.quest` 块（委托 id、
委托人/受托会话 id、工作区、路径、权限、轮次、回报载体；本地委托带模型时还有
`selection`）；不包含执行计划、方案或步骤。怎么执行、什么时候回报由委托正文和受托
会话自己决定，插件不再追加回报纪律。

## `guild_list_quests`

- 输入：无。
- 输出：`{ quests: [...] }`，包含调用方创建过的每条记录，按消息顺序（委托先后）排列。
- `status` 是委托状态：`in_progress`、`completed`、`declined`、`failed` 或 `cancelled`。
  远端记录额外带 `peer`/`peerName`；链路离线/鉴权失败会作为 `note` 出现，不改变状态。重建时 report 用户
  消息（`report:<questId>` / `report:<questId>:r<n>` / `guild.report` 块）会按轮次把记录置为
  `completed`。
- `round` 是当前轮次（publish 为 1，每次重开加 1）；`model` 是发布时指定的模型
  （`provider/model (effort)`），未指定时没有该字段。
- `group` / `access` 是 ACL 元数据；server-mode 的有效值从 `POST /quests` 的
  `Quest.group` / `Quest.access` 读取（publish 响应不再回显）。
- `archived` 和 `running` 只是实时观测。宿主没有 `sessionController.state` 时，
  `running` 恒为 `false`。
- 投递或权限警告会放在 `note` 里。

## `guild_append`

- 输入：`message`（必填）、`files`（可选，绝对路径清单；省略时自动转发触发消息里的
  附件，`[]` 表示不带），以及 `sessionId`（直连/本机委托用）或 `questId`（guild-server
  委托用）。二者至少给一个；guild-server 的响应不再回传 `sessionId`，请直接用
  `guild_publish_quest` 返回的 `questId`。
- 只有该委托的委托人会话可以发送。
- 受托会话已归档时拒绝，错误信息给出可执行路径：
  `call guild_resume with questIds ["<questId>"] to restore it, then append again`
  （0.1.5 等没有 `unarchiveSession` 的宿主会另外说明该路径不通，只能原地唤醒）。
- `approveAppend: true` 时，投递前先请求审批。
- 追加消息作为用户消息投递，并在受托会话里开始一轮。
- `in_progress`：只投递（steering），不新开任务、轮次不变；受托会话这一轮的回报照旧
  结算原有的后台任务。
- `completed`：开第 N+1 轮。**先**登记新的 `guild-quest` 后台任务（owner 仍是委托方），
  把记录改回 `in_progress`（带 `round` 与新 `jobId`），**再**投递；投递的消息附
  `guild.quest` 块（含 `round` / `jobId`）。登记不了新任务时在投递前失败，记录保持
  `completed`；投递失败则回滚到上一轮的 `completed` 状态并结算失败的新任务。
- `cancelled` / `failed`：拒绝，提示新开一条委托。
- 追加消息就是调用方给的 `message`；插件不再按模式注入回报句，`guild.quest` 块也不带
  `mode`。
- 返回 `{ delivered, running, round, jobId? }`；guild-server 目标不返回 `sessionId`，
  append 响应 `data` 为 `{}`，轮次以本地记录为准。

## `guild_resume`

- 输入：可选的 `questIds`；省略表示所有**未完成**（`in_progress`）委托。
- 显式给出 `questIds` 时，`completed` 的委托也接受：只做归档恢复与唤醒（唤醒消息
  注明「等待 `guild_append` 追加下一轮、不要主动回报」），**不改状态、不开轮次、
  不登记回报任务**——轮次与回报任务仍由随后的 `guild_append` 决定。省略 `questIds`
  永远不碰 `completed` 的委托，行为与旧版一致。这条路径解决了
  「append 要求先 resume、resume 只认未结轮次、未结轮次只能由 append 打开」的循环依赖。
- 受托会话已归档且宿主支持时，用 `workspaceRegistry.unarchiveSession` 恢复原会话，
  再投递“继续”消息。绝不会新建会话。
- 唤醒语只要求接着上一轮继续；是否回报、何时回报由委托正文决定，插件不注入模式文案。
- 0.1.5 没有 `unarchiveSession`：适配器原地唤醒受托会话，并在结果里注明它仍在
  归档列表中。
- 已在执行的受托会话会被跳过，避免重复投递。
- 成功唤醒会更新 `resumedAt` 并递增 `resumeCount`（`completed` 记录同样只追加这两个
  元数据字段，状态保持 `completed`）。

## `guild_report`

- 输入：`summary`（必填，不能为空）、`outcome`（可选，`completed`/`declined`，默认
  `completed`）、`artifacts`（可选，`[{ path, description? }]`，路径元数据）、
  `files`（可选，绝对路径清单，传输文件本体）。本机委托作为只读附件 staging；直连
  远端走对端 blob 路由；guild-server 先 `POST /blobs` 上传，report 里带
  `{digest,name,bytes}`，发起方按 `GET /quests/{questId}/blobs/{digest}` 拉取。
  **文本/摘要/产物位置走 SSE，附件字节走拉取**。
- 只有收到过委托的受托会话可以回报。
- **一轮一次**：同一轮重复回报会被拒绝。`guild_append` 开的下一轮可以再报一次。
- **按委托正文的回报要求执行。** 如果 `quest` 要求先给用户确认，就把摘要与待确认事项
  发在受托会话里，问用户是否发送并等回答，确认后再调用；如果正文没有要求，直接回报。
  回报结算本轮且不可重发（委托方要 `guild_append` 才开下一轮）：晚报只多一个往返，
  早报不可撤销；用户没回应时本轮保持 `in_progress` 是正常状态，不是失败。
- 后台任务投递（`delivery: "job"`）：用摘要结算委托人会话的 `guild-quest` 任务
  （`JobOutcome.result`），并把记录置为 `completed`。`job_output` 会一次性交出该
  结果；正在 `job_output(wait)` 上的等待者会让 Host 跳过完成通知。整个过程不产生
  `user/message`，委托人会话不会因为等待而处于 running。
- 接收任务找不到结算句柄时只记录状态与摘要，不投递消息；委托人之后用
  `guild_collect` 读取。工具结果会带一条 `note` 区分两种情况：任务仍 `running`
  只是句柄丢了（插件热重载会重建实例；名额仍被占用，委托方可 `job_kill` 释放），
  或任务已不存在/已终止（重启、owner 释放、被终止）。工具描述要求受托会话把这类
  警告一并写进摘要，委托方从回执里就能看到。旧的 `prompt` 委托保持原来的消息投递。
- 回报文本（仅 `prompt` 模式）是纯文本，刻意避免 Host 的 `dsh-session:` 引用形式：
  裸 id 会让接收 turn 解析失败，而规范化 URI 会让受托会话的 surface 被反复注入
  委托人会话的后续 turn。
- 摘要不截断（长度由模型决定），并写进 `guild.report` 记录块（受托会话自己的工具
  结果里，含 `round`、`outcome`、`artifacts`），作为重启后的补读来源。prompt 投递的
  请求身份按轮次区分：第 1 轮是 `report:<questId>`，第 n 轮是 `report:<questId>:r<n>`。
- `artifacts` 在**产出机器**上 `stat`，记录 `exists/bytes/isDirectory`；要回传文件本体，
  把路径也写进 `files`：本机客户端作为附件投递，远端走 blob 传输。
- 跨机受托会话（`remote.role === "contractor"`）不向本地委托人投递：它写入本会话的
  `guild.report` 块与内存 cache，并通过进程内事件总线通知接收端的 SSE 订阅者。发起端
  从推送或 `guild_collect` 对账读到摘要/拒绝与产物。
- `outcome: "declined"` 是接收方拒绝委托的唯一表达：同一轮关闭为 `declined`，发起端
  的回报任务以失败结算并带原因；不需要 `guild_decline_quest` 之类的专用工具。

## `guild_collect`

- 输入：`questId`（可选；省略表示本会话的全部委托）。
- 不等待、不轮询、不开启 turn：`completed` 的委托返回摘要，`in_progress` 表示
  本轮回报还没到；受托会话在执行或等确认时也是 `in_progress`，这是正常状态，不是失败。
  结果含 `round`，`jobId` 是当前轮的回报任务。
- 冷读历史页时按轮次取最新一条 `guild.report`；只有旧轮回报时不会把新轮置为
  `completed`，而是返回说明性 `note`。
- 摘要来源按顺序：内存 cache（`guild_report` 写入）→ live 受托会话的派生消息 →
  冷读受托会话的历史页（`sessionController.events`，找 `guild.report` 块）。
- 记录已 `completed` 但本轮回报任务仍处 `running`（结算句柄因热重载丢失的僵尸任务）
  时，`note` 会点名该任务并给出清理动作：`job_kill` 释放名额——它只结算任务本身，
  不会改动这条已完成的委托记录。
- 解释性 `note` 会说明受托会话未加载、历史读取失败等无法确认的情况。
- 远端记录：未完成时向 peer 做**一次**状态对账（不是周期轮询）。成功则写入
  `completed`/`declined`、摘要与 `artifacts`；peer 不可达时返回
  “暂时不可达、仍保持 in_progress、恢复后自动对账”的 `note`，不把委托判失败。
  输出额外带 `peer`/`peerName`/`outcome`/`artifacts`；有 ACL 时带 `group`/`access`。

## 注册细节

- `guild_list_workspaces` 在 `apply` 里用 `ctx.effect` 注册，随插件一起释放。
- `permissionPresets` 由插件级 `inject` 保证；六个 Session 相关工具再等待
  `sessionController` 就绪后注册（`workspaceRegistry` 不再是硬依赖：headless/远端
  发起端可以没有本机 registry，本机发布时会给出明确错误）。
- `permission-presets/catalog-changed` 事件会触发重新注册，让
  `guild_publish_quest` 的权限 enum 与实时目录一致。
- 注销只释放最近一次注册创建的定义。

委托/会话状态转换见 [lifecycle.md](lifecycle.md)；代码文件用途见
[architecture.md](architecture.md)。
