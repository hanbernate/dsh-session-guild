# 生命周期

一次委托有两条独立的生命周期：**委托记录**（从 Session log 重建的内存状态）和**commissionSession**（普通会话，
可能空闲、执行中、暂停或归档）。把两者分开是本插件的核心设计规则。

## 委托状态

| 状态 | 何时写入 | 含义 |
|---|---|---|
| `in_progress` | 投递前保存记录；`guild_append` 重开一轮时 | 当前轮（`round`）还没有回报；`ask`/`accepted` 不改变这个状态 |
| `completed` | commissionSession 调用 `guild_report(outcome: "completed")` | 该轮摘要已记录：job 投递由 commissionClient `job_output` 读取，旧式 prompt 投递则是消息已送达。终态只结算一次 |
| `declined` | commissionSession 调用 `guild_report(outcome: "declined")` | 接收方拒绝该轮；commissionClient 回报任务以失败结算并带原因；可带 `suggestedWorkspace` / `workspaceDescriptionUpdatedAt`。同一轮不再接受回报 |
| `cancelled` | commissionClient 的 `guild-commission` 任务被终止（`job_kill`、owner 释放） | commissionClient 不再等待；本地委托的当前 turn 会被尽力停止，远端委托只标记本地记录（p2p 与 Guild Server 一致） |
| `failed` | 需求投递失败 | 会话可能存在，但委托从未开始 |

commissionSession 执行中报错不会产生 `failed`。只有 commissionSession 主动回报，commissionClient 会话才知道；否则
需要去读 commissionSession。

每轮的**接受状态**独立于委托状态，只保存 `pending | accepted`（不保存 `asked`）：新轮从 `pending` 开始，
`guild_report(outcome: "accepted")` 把它改为 `accepted`（每轮最多一次）；`guild_report(outcome: "ask")`
只在记录上设置/更新一个待回答问题 `question: { text, askedAt }`（同一时刻只有一个），不改变委托状态或接受状态。
问题时回答走 `guild_append`（同一 `round`，不新开轮次）并清空 `question`。`question` 与 `acceptance` 出现在
`Commission` 视图、`guild_collect` 和 `guild_list_commissions` 中。`guild_report` 的 `ask`/`accepted` 不结算
后台 job，只有终态 `completed`/`declined` 才结算；每轮内插件维护单调递增的 `reportSeq`，
同一 `(commissionId, round, reportSeq)` 幂等，终态只结算一次。

实时观测不是委托状态：

| 观测 | 数据来源 | 对委托的影响 |
|---|---|---|
| `running` / `active` | `sessionController.state` | 无 |
| `archived` | `workspaceRegistry.archivedSessionIds` | 无 |
| `live` | sessions/agents 服务 | 无 |

空闲、等权限、被中断、被归档的 commissionSession，委托仍是 `in_progress`。只有回报会完成
委托；跨机委托的远端链路断开也不会改变状态（只追加 `notes` 提示），恢复后由推送/对账补上。

## 委托流程

1. 解析 commissionAgent 目标。当前工作区也是合法目标：委托会在同一个工作区里开一个并列子会话。
   目标也可以是 `nodeId/workspaceId`：远端在自己的 `sessionController` 里创建普通会话，
   权限由远端目录核定（永不继承 commissionClient 权限），报告通过 Guild Server 的常驻 SSE，或 p2p 的状态轮询/一次对账收回。
2. 解析初始权限（显式参数、配置默认值，或继承调用方权限）。
3. 仅本地实现可选地请求审批（`requireApproval: true`）；远端实现不弹插件确认卡，由模型先与用户交互选定目标并携带 `routingReason` / `routingSource`。
4. 在 commissionAgent 工作区创建普通会话。
5. 等待会话 live，写入权限。
6. 可选（仅本地委托）：把发布时指定的 `provider` / `model` / `reasoningEffort` 只写到该会话
   （`agents.get(sessionId).model.select`）。可用性在这之前确认，不可用就在投递前
   失败；宿主没有 Agent 级选择时才退回 `sessionController.selectModel`（会改写部署
   默认模型，`notes` 里明说）。
7. 重命名会话。
8. 登记回报载体：默认在 commissionClient 会话名下开一个 `guild-commission` 后台任务（宿主没有
   `jobs` 服务时退化为消息投递），把 `jobId` / `delivery` / `round`（本地委托带模型
   时 `selection` 放在 `extra` 中）写进委托记录和 `guild.commission` 块。
9. 用全新的、永不中止的信号投递需求原文；回报默认先在本会话确认，只有 `commission` 明确授权
   跳过确认（例如写「无需确认，直接回报」）时才直接回报。插件不追加回报纪律。
10. 写入 `deliveredAt`；失败则结算任务为 failed、置为 `failed` 并返回 session id。

先保存后投递是刻意的：在第 4 步和第 8 步之间崩溃时，会留下一条可见记录和一个
可识别的会话，而不是一个被静默遗弃的会话。

## 回报

commissionSession 按委托正文里的要求调用 `guild_report(summary, outcome)`。`outcome` 可为
`ask`/`accepted`/`declined`/`completed`；远端流程要求评估后先 `ask` 或 `accepted`/`declined`，不能直接
`completed`，本地实现保留直接终态的既有行为。`ask`/`accepted` 不结算，`completed` 默认（`delivery: "job"`）：

1. 用摘要结算 commissionClient 会话的 `guild-commission` 任务：`JobOutcome.result = summary`。
2. 记录置为 `completed`，写入 `reportedAt`、`reportSeq` 与 `summary`，清空待回答 `question`。

本地实现的 `ask`/`accepted` 通过现有消息通道投递一条带 `guild.report` 块的消息（不改状态、不结算 job）；
p2p 通过状态查询/对账、Guild Server 通过 `commission.reported`/查询把 `acceptance`、`question` 与
`reportSeq` 带回归档到本地记录。

文件（`guild_report` 的 `files`）不会随摘要或 `JobOutcome` 传字节：插件先把每个文件导出成一个
位置引用并写进 `guild.report` 块及记录；接收方按文件协议注册表拿到位置后主动拉取并暂存。
直连 p2p 的字节由委托级 blob 存储持有（不按节点、不设 TTL）；Guild Server 的字节留在
服务端缓存，节点拉到临时目录后再 stage。位置只有 `{ protocol, extra? }` 一个，协议特有
数据在 `extra`，工具不校验；多备份由协议实现处理。

commissionClient 会话**不会**收到 `user/message`，也不会因为等待而进入 running：任务注册后
publish 立即返回，turn 正常结束；结果就绪时 Host 投递一条 notice（`form: "notice"`）
唤醒会话，模型用 `job_output` 读到工具结果。若模型当时正 `job_output(wait)`，
Host 会跳过 notice，结果由那次工具调用返回。

接收任务找不到结算句柄时（重启、owner 释放、被终止，或来自旧版本/其他应用根的记录），
第一步退化为"只记录"：状态与摘要写进 cache 和
commissionSession 工具结果里的 `guild.report` 块，不推送任何消息；commissionClient 之后用
`guild_collect` 读取（live 会话走派生消息，冷会话走历史页）。工具结果里 `commission.notes` 会区分
「任务仍在运行、只是句柄丢了」（名额仍被占用，可 `job_kill` 释放）与「任务已不存在/
已终止」。HMR 热重载会重建插件实例，但 receiver map 存放在应用根上下文中、跨实例
共享，重载后的新实例仍能结算重载前登记的任务；只有句柄确实不在时这类委托才走上面的
“只记录 + `guild_collect` 补读”路径。

`reportDelivery: "prompt"` 保留旧行为：摘要作为 queue 模式的用户消息投递到 commissionClient
会话，请求身份是 `report:<commissionId>`（第 1 轮）或 `report:<commissionId>:r<n>`（第 n 轮），
cache 重建时用它和 `guild.report` 块（含 `round`）按轮次判定 `completed`，块里的
`artifacts`/`files` 也会恢复。摘要不截断，长度由模型决定。**一轮只能回报一次**：同一轮重复回报被拒绝；下一轮用
`guild_append` 打开。

## 追加指令与轮次

`guild_append` 用新指令唤醒 commissionSession。它使用工具调用自己的信号，所以中止 commissionClient turn
会取消追加指令。行为取决于当前状态：

- `in_progress`：当前轮还开着，只投递（steering）。不登记新任务、`round` 不变；若当前有待回答的 `question`，
  这次追加同时回答它并清空 `question`（不改变 `acceptance` / `reportSeq`）；commissionAgent 会话这一轮的回报照旧结算原来那个 `guild-commission` 任务。
- `completed`：开第 N+1 轮。顺序是**先**登记新的 `guild-commission` 后台任务（owner 仍是
  commissionClient 会话），把记录改回 `in_progress`（带 `round` 与新 `jobId`），**再**投递追加
  消息；消息里附 `guild.commission` 块（含 `round` / `jobId`）。因此 commissionClient 的 `job_output`
  能在新一轮报告后
  拿到新摘要。
  - 登记不了新任务时，投递前就失败，记录保持 `completed`（不会留下一个没人能结算的
    开放轮次）。
  - 投递失败时回滚到上一轮的 `completed` 状态（与新任务被结算为 `failed`）；这一轮
    从未在日志里落过 `guild.commission` 块，所以冷重建也不会出现它。
- `cancelled` / `failed` / `declined`：拒绝（没有可继续的开放轮次，`guild_resume` 也不会选中它们），提示新开一条委托。

同一轮不能回报两次；`guild_append` 开出的下一轮可以再报一次（见上）。

## 停止、重启、归档与恢复

- **用户停止 commissionClient turn。** 只取消这一轮；commissionSession 继续跑。投递使用的是不可取消
  信号，所以委托仍会送达。commissionClient 的工具结果可能被标记为 aborted，但委托仍是
  `in_progress`。
- **DSH 重启。** 插件启动时不扫描、不唤醒、不重放任何东西。委托保持
  `in_progress`；用户明确要求后，`guild_resume` 才逐个恢复。
- **commissionClient 会话被归档。** 插件订阅两个归档事件（`workspace/session-archived` 与
  `workspace/session-stop`），把该 commissionClient 的 commissionSession 用 `{ stopActivity: true }`
  一起归档。
- **commissionSession 被归档。** `guild_resume` 用 `compat.unarchiveSession` 恢复原会话并唤醒，
  绝不新建替代会话。
- **已结委托的 commissionSession 被归档。** `guild_append` 会拒绝并给出可执行路径：
  `guild_resume` 带上该委托的 `commissionIds` 可以恢复它——`completed` 的记录只有被
  显式点名时才会被 resume，且只做恢复与唤醒（唤醒消息注明等待下一轮追加），状态、
  轮次与回报任务都不变；随后的 `guild_append` 才开第 N+1 轮。省略 `commissionIds` 的
  resume 行为不变，只处理 `in_progress`。
- **commissionSession 已在执行。** `guild_resume` 跳过它，而不是排队重复的继续消息。
- **工具调用未执行。** Host 报 `ABORTED_BEFORE_DISPATCH`，没有副作用。

## 会话类型

委托使用普通会话，不用 subagent；原因见 [ADR-0002](adrs/0002-normal-session-not-subagent.md)。

## 权限

- 默认 `read-only`：执行计划由 commissionSession 负责；需要写权限时由用户在那个会话里放权。
- `defaultPermissionPreset: null` 恢复“继承调用方权限”。
- 权限只在创建时写入一次；插件之后不会监控或回滚你的修改。
- 权限目录由 `permissionPresets.catalog()` 读出；`lib/shared/compat.js` 的 `compat.catalogPresetOptions` 统一成
  `{ value, name, sandbox, approval }`。

## 状态与缓存

- 插件不写委托状态存储；插件侧以 Session log 为事实来源。Guild Server 实现下，
  Guild Server 另持久化一份委托状态；接收端的幂等账本只是传输幂等记录，直连 blob 存储是
  按委托归属的持久交付存储（见
  [architecture.md](architecture.md)）。
- client 会话保存 `guild_publish_commission` / `guild_append` 结果里的 `guild.commission` 块
  （含 `round`、`jobId`、`delivery`、`extra`，远端 `extra.routing = { reason, source }`；本地委托带模型时 `selection` 在 `extra` 中），以及旧式 prompt
  投递产生的 `report:<commissionId>`（或 `:r<n>`）+ `guild.report` 用户消息；agent
  会话保存每轮投递消息里的 `guild.commission` 块和 `guild_report` 结果里的 `guild.report`
  块（含 `round`、`outcome`、`summary`、`artifacts`、`files`，这是重启后补读的来源）。
- 冷重建**按消息顺序折叠**：commission 块把该轮置为 `in_progress`（新轮 `acceptance: "pending"`、清空
  `question`/`reportSeq`/旧报告），report 块按 `outcome`/`reportSeq` 折叠 `ask`/`accepted` 轮内事件和
  `completed`/`declined` 终态；同一 round 的 append/steer 清空待回答 `question`；更高轮次的 commission
  块重开委托。折叠对轮次单调：同轮的 commission 块不会把
  `completed` 降级（被 compaction 遮掉的 report 不会让旧轮复活），旧轮 report 也不会
  结算新开的轮次。`publish → report → append → report` 重建后就是 `completed` 第 2 轮。
- 进程内只保留一个可重建的 cache；DSH 重启后 cache 为空，第一次访问某个 Session
  时从它的 `deriveMessages()`（模型可见 surface）重建，不扫事件日志。
- 被 compaction 遮蔽的旧委托不会重建；模型同样看不到它们。
- 不追加自定义 Session 事件。外部插件写入未标记的新事件类型，会让该会话在
  重启后拒绝加载（`unknown event type ... refusing to interpret the log`）。
- 改名前的 `dsh-workspace-guild@0.0.2` 及更早版本写下的 `presentationMeta` 不再被读取，那些旧委托无法重建。

模块划分与状态模型见 [architecture.md](architecture.md)，各模块的代码文件清单
见其模块文档；每个工具的具体行为见 [modules/tools.md](modules/tools.md)。
