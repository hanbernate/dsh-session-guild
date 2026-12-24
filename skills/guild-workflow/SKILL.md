---
name: guild-workflow
description: dsh-session-guild 各工具的配合方式——发布、等待 commissionAgent、收集回报、追加一轮、重启后恢复，以及工作流如何把单个步骤委派出去。当需要协调多个 guild 工具，或不确定委托处于哪一步时加载。
whenToUse: 要串起发布、等待、收集、续轮、恢复，规划并行委托，或不确定某封委托现在处于哪一步、该用哪个 guild 工具。
---

# 委托工作流：工具之间怎么配合

单个工具的入参、出参和错误看工具自身说明。本 skill 只讲**跨工具**的时序、状态和分工。

## 委托是什么

委托 = 把**目标与需求**交给另一个有能力的智能，并约定怎么回报。commissionClient 不规定执行细节，
只交代要什么、做到什么算完成、以及边界条件。

commissionAgent 是一个人、一个 agent，或者同一个会话里的人和 agent 协作——commissionClient 不关心是哪一种，
只关心它能不能做、做完了没有、结果是什么。委托正文、验收标准、回报纪律是这个会话的
共同上下文，人打开会话就能接手、插话或改权限。

**工作区、机器这些区别只回答一个问题：谁有能力执行。**

- 本工作区：就地有上下文、有权限的人或 agent 能做。
- 跨工作区：那边的工作区才有要用的代码、数据或人。
- 跨机器：只有那台机器上的人和 agent 能接触到所需的资源。

它们不是三种委托类型，而是同一个委托在不同可达面上的落点。同一个 `guild_publish_commission`
对三种落点的语义完全一样：建会话、写入权限、投递需求、等回报。

## 两个角色，一份状态

- **commissionClient 会话**：调用 `guild_publish_commission` 的那一侧。它持有 commission 记录，负责收报告、续轮、恢复。
- **commissionAgent（agent）**：接收委托的智能。落点是目标工作区里新建的普通 Session；会话里的
  agent、会话里的人，或两者协作来完成任务。它只看到投递过去的委托正文（回报要求也写在
  正文里），
  看不到 commissionClient 的对话、文件或会话状态。
- 每个 commission 都投影成同一个公开 `Commission` 结构：必有 `commissionId`、`title`、`workspace`、`status`、`round`，
  可带 `acceptance`（`pending` / `accepted`）、`question`（当前待回答的问题 `{ text, askedAt }`）、
  `implementation`、`files`、`jobId`、`delivery`、`notes`、`suggestedWorkspace`、`workspaceDescriptionUpdatedAt` 等；
  实现自己的数据（模型选择、ACL、远端拓扑、`routing` 等）在 `extra` 中。
  所有工具都用 `commissionId` 定位委托，`commissionSessionId` 是内部句柄，不会出现在公开结果里。
  常见状态有 `in_progress`（还没有回报）、`completed`（已回报）、`declined`（被拒收）、`cancelled` 与 `failed`。
  **接受状态**与委托状态分开：每轮从 `pending` 开始，`guild_report(outcome: "accepted")` 后变为 `accepted`；
  `ask` 只设置/清空待回答问题，不改变委托状态，也不保存 `asked` 这种接受状态。
- **commission 状态与 commissionSession 自身的状态解耦**：会话 idle、等审批、被中断、甚至被归档，commission 仍是
  `in_progress`；只有 commissionAgent 调用 `guild_report` 才会变成 `completed`。

## 工具地图

| 工具 | 谁调 | 在流程里的位置 |
|---|---|---|
| `guild_list_workspaces` | commissionClient | 开始前：发现本机工作区与远端节点的 `nodeId/workspaceId` |
| `guild_publish_commission` | commissionClient | 第一步：建 commissionSession、写入权限、投递需求，返回 `{ commission }`（其中含 `commissionId`、`status`、`round`；模型/ACL/远端目标信息等实现数据都在 `commission.extra`） |
| `guild_list_commissions` | commissionClient | 任何时候：返回 `{ commissions: Commission[] }`，列本会话的 commission 与状态 |
| `job_output` | commissionClient | **首选**：用 `commission.jobId` 直接读取后台回报任务的结果（任务已就绪时读取；需要等待时可传 `wait: true`） |
| `guild_collect` | commissionClient | **降级/补读**：`job_output` 拿不到结果时（job 已消失、没有 job、插件重载、用户事后询问）返回 `{ commission, report? }`，也可对账远端 |
| `guild_append` | commissionClient | 用 `commissionId` 追加：进行中是 steering，已完成则开新一轮 |
| `guild_resume` | commissionClient | 重启/归档后：恢复 commissionSession 并唤醒，不新建会话 |
| `guild_report` | agent 端 | 收尾：完成或拒收，一轮一次 |

## 远端目标选择：模型与用户交互，插件不弹确认卡

远端实现（`p2p`、`guild-server`）**不会弹插件审批卡**；目标由模型先与用户交互选定，插件只负责
校验和携带 `routingReason` / `routingSource`。本地实现仍保留现有的 `requireApproval` 行为。

首次向远端投递前：

1. 先调用 `guild_list_workspaces`，读每个远端节点/工作区的 `title`、`description`、`descriptionUpdatedAt`
   和归属（`node` / `implementation` / `routingId`）。
2. 把候选节点和工作区做成**带说明的选项卡**（使用宿主的提问/选项卡工具，例如 `ask_user_question`），
   说明每个候选能做什么、为什么适合。允许用户多轮追问、换候选、调整需求；用户在选定前不要调用
   `guild_publish_commission`。在选项卡上给自己推荐的选项加上“推荐”标记。
3. 用户选定后调用 `guild_publish_commission`：
   - `routingReason`：**远端必填**，说明为什么投递到这台用户机/这个工作区；本地委托可选。
   - `routingSource`：`user_selected | model_inferred`，默认 `model_inferred`。
     - `user_selected`：用户自己指定目标，或从候选中选择了**非模型推荐**项。
     - `model_inferred`：用户选择了模型标为“推荐”的选项，或明确让模型决定。
   - 插件无法验证来源，由本 skill 约束写法；没有确定性的路由规则，也不要写 `rule` 或
     `confirmedByUser` 之类的字段。
4. 不要把插件不存在的“远端确认配置”写进 profile；不要尝试用 `requireApproval` 让远端弹卡。

`routingReason` / `routingSource` 会进入委托记录（`extra.routing`）并展示在接收端的投递文案中，
供接收端判断与审计。

`guild_publish_commission`、`guild_append`、`guild_collect`、`guild_resume` 的委托结果都是紧凑的结构化 JSON，
都使用同一个公开 `Commission` 结构（`guild_append` 另带 `delivered`，`guild_resume` 的每项另带
`restored`/`delivered`），插件不生成用户向的自然语言回执。
调用成功后，由你在回复中用**用户当前使用的语言**说明结果：委托 id、目标工作区、随委托投递的文件、
是否登记了后台回报任务（`commission.jobId`；有就优先用 `job_output` 直接读取该 job 的结果，没有 job
才走消息投递或 `guild_collect`），以及 `commission.notes` 提醒；
不要直接把 JSON 原样贴给用户，也不要假设用户能读懂 `notes` 的原始语言。

## 计划：先拆并行，再排串行

委托之间天然独立：各有会话、记录、`round` 和回报 job，一封的进度不会推进或阻塞另一封。
所以做计划时默认先问「哪些块能同时做」，而不是排成一条队：

- 按依赖画图：目标不同、输入不同、互不引用结果的工作块放在同一层；同层的委托一次
  `guild_publish_commission` 全部发出去，不要发一封等一封。
- 只有下一封的正文必须用上一封的结论或产物时，才让它等上一封；拿不准就按独立处理，
  后面用 `guild_append` 补要求。
- 发完就结束回合。报告经 background job 回来：收到通知后按各自的 `jobId` 逐封用 `job_output` 读取结果；
  只有 job 拿不到结果时，才按 `commissionId` 用 `guild_collect` 补读。
- 并行有边界：同一台机器、同一个 checkout 上的并行委托会写同一批文件，把并行块按目录或
  文件切开，或分到不同工作区、不同机器。并行也不等于重复：同一件事只 publish 一次。
- workflow 编排同理：先按依赖分层，同层并行；委托只是某一层的执行载体，不要因为「要等回报」
  就把整张图串起来。

## 序列 A：本工作区子会话

用户要一个“能看见、能对话”的会话（通常意味着要有人接手或参与），或当前会话已经太长：

1. `guild_publish_commission`，`workspace` 写当前工作区，`commission` 写目标 + 验收标准。
2. 立刻结束这一轮：报告会以 background job 的形式回来，**不要**轮询。
3. 收到 job 通知时用 `job_output` 读取该 job 的结果；如果 job 已消失、插件重载，或用户事后才问，
   再用 `guild_collect` 按该委托的 `commissionId` 补读 `report.summary` 与 `report.artifacts`。
4. 要补要求就 `guild_append`；要收尾就基于报告回复用户。

当前工作区的子会话与本会话共享同一份 checkout；不要让它和本会话同时修改同一批文件。

## 序列 B：跨工作区

同上，区别是 `workspace` 指向另一个工作区——选它是因为那边才有能执行的人或 agent。
两件事必须先确认：

- 不要用 shell / 读 / 写工具去碰那个工作区——委托出去，让那边的人或 agent 做。
- 同一台机器上的并行任务共享 checkout：明确告诉用户，或改用不同工作区。

## 序列 C：远端节点

`workspace` 写 `nodeId/workspaceId`——选它是因为只有那台机器上的人和 agent 能接触到所需资源。
首次向远端投递前先按上一节交互式选目标，再携带 `routingReason` / `routingSource` 发布。
首次发起远端委托前按实现加载 `guild-p2p` 或 `guild-server` skill；差异只有三点：

- commissionAgent 在**另一台机器**上，权限由那台机器的策略核定，`sandboxPermission` 省略时用它的默认值。
- 报告由 commissionClient 取回：Guild Server 通过 SSE 推送，p2p 通过状态轮询（默认 60 秒，可配置 `pollIntervalMs`）或 `guild_collect`；节点离线时 commission 保持 `in_progress` 并附说明，**不会自动判失败**。
- `guild_list_workspaces` 的 workspace 行会带 `descriptionUpdatedAt`（与 `description` 并列）。
  接收端可能根据实际能力/职责更新本机描述，并在 `declined` 里返回新的 `workspaceDescriptionUpdatedAt`；
  看到该字段就重新调用 `guild_list_workspaces` 再决定下一步。
- `files` 是文件传输层，工具只传文件位置（一个 `{ protocol, extra? }`），接收方按文件协议拉取；
  `artifacts` 只保存 `{ file, description? }`，`file` 指向同一报告 `files` 数组的下标。
  内置协议覆盖本机、直连 p2p 的委托级 blob 与 Guild Server 服务端缓存；多备份和特殊返回由协议实现
  放进 `extra`。`artifacts` 入参仍是本机路径，这些路径会自动并入 `files`。

## 轮内事件：ask / accepted / declined / completed

`guild_report` 的 `outcome` 有四种；`ask` 与 `accepted` 是**轮内事件**，`completed` 与 `declined` 是
当前轮的**终态**：

- `ask`：接收端需要 commissionClient 或用户决定时，把问题写在 `summary`。它只设置一个待回答问题
  （同一时刻一个），**不改变委托状态，也不改变接受状态**，不结算回报任务；`ask` 可在 `accepted` 之前或之后。
  回答由 commissionClient 调用 `guild_append` 投递——**不新开 round**、不新登记 job；回答后待回答问题清空。
- `accepted`：接收端确认接受当前轮，把接受状态从 `pending` 改为 `accepted`，每轮最多一次；
  接受后仍可 `ask`。远端流程要求评估后先 `ask` 或 `accepted`/`declined`，不能直接 `completed`；
  本地委托保留直接 `completed` 的现有行为。
- `declined`：拒绝当前轮，`summary` 写原因；可带 `suggestedWorkspace`（建议改投的工作区 ref）与
  `workspaceDescriptionUpdatedAt`（接收端确实更新了描述时），不支持 `artifacts`/`files`。
- `completed`：完成当前轮，支持 `artifacts`/`files`。只有终态会结算本轮及其后台任务；同一轮内
  插件维护单调递增的 `reportSeq`，同一 `(commissionId, round, reportSeq)` 幂等，终态只能成功一次。

`guild_collect`、`guild_list_commissions` 与 `Commission` 视图会显示 `acceptance` 和待回答的 `question`；
收到 `ask` 后按问题内容用 `guild_append` 回答（或用户直接回答），收到 `accepted` 后继续等待终态，
不要在 `in_progress` 时重复发布或把非终态当成失败。

## 等待与收集

- 回报优先用 `job_output` 直接读取：`commission.jobId` 是任务 id，收到完成通知后读它即可。
  `guild_collect` 是**降级/对账入口，不是轮询器**：不阻塞、不轮询、不开回合；只在 job 已消失
  （重启、插件重载、owner 释放）、没有 job（消息投递）、用户事后询问或需要远端对账时使用。
- `in_progress` 是正常等待态。委托可能正在执行，也可能在等节点用户确认、正在 `ask` 等回答或已经 `accepted`；
  看 `commission.acceptance` / `commission.question` 判断下一步，别据此重发。若 `question` 有值，用
  `guild_append` 回答（进行中追加只投递，不新开 round）。
- 结果里如果提示某个已完成 commission 的 job 还没结算，按它给出的清理动作处理，不要把这条委托当成失败。
- 报告默认经 background job 送达（`reportDelivery: auto`）；宿主没有 jobs 时退回消息投递，
  远端委托则降级为 collect-only——节点已经接了，不会回滚。
- 产物：`artifacts` 只保存对 `files` 的引用（`{ file, description? }`）；文件本体由
  `files` 的位置引用交付，commissionClient 收到只读附件前按协议主动拉取。
  文本报告本身不落聊天消息。

## 续轮、恢复与收尾

- **续轮**：`guild_append`。进行中只投递（steering），不新开 round、不新登记 job；已完成则开下一轮，
  重新登记一个回报 job，commissionAgent 对新 round 再报一次。进行中的 `guild_append` 还负责回答
  当前待回答的问题（清空 `question`），保持 `acceptance`、`reportSeq` 与当前轮不变。
- **恢复**：重启后 commissionSession 若被归档，先 `guild_resume`。它只恢复并唤醒已有会话，绝不新建；
  对已完成的 commission 传 id 只做恢复，不改状态、round 或 job，用来给后面的 append 铺路。
- **归档级联**：commissionClient 会话被归档时，它的 commissionSession 会一起归档（宿主支持归档事件时）。
- **收尾**：确认报告、产物引用和用户要的下一步都齐了再回话；没有必要时不要留一堆 `in_progress`。

## publish、subagent 与 workflow 是不同层，不互斥

- **workflow** 编排的是**步骤**：顺序、依赖、并行、聚合。
- **谁执行某一步**是另一个问题：一次普通工具调用、一个 subagent、或一封委托（`guild_publish_commission`）。
- 所以 `guild_publish_commission` 不是 workflow 的替代品，而是 workflow 里某一步的执行载体。
  同一个工作流完全可以：自己读文件 → 把“需要人拍板的设计”委托给设计工作区的会话 →
  把“批量验证”交给 subagent → 汇总。反过来，一封委托的 commissionAgent 内部也可能跑自己的 workflow。

按**这一步的需要**选载体：

| 这一步需要 | 载体 |
|---|---|
| 几个工具调用就能确定性完成 | 直接调工具 |
| 聚焦、自包含、不需要人看过程 | subagent |
| 有人要参与/拍板，或要落到别的工作区、另一台机器，或用户要一个能打开的子会话 | 委托 |
| 多步、有依赖或要并行聚合 | workflow 编排，每步再按上面三行选 |

回报默认先在本会话与用户确认再回报：只有你要让 commissionSession 跳过确认时，才在
`commission` 里明确授权跳过确认（例如写「无需确认，直接回报」）。其他回报要求也写在 `commission` 里；插件不会
自动追加或解释回报模式。

**唯一的组合约束是异步**：委托的结果是异步回来的（`guild_collect` 刻意不阻塞）。
所以 workflow 可以**发起**一步委托，但不要在同一次编排里死等它完成——发起后先把这一轮结束，
结果在后续轮次回收，或由 commissionSession 里的人推进。需要“同步等结果”的步骤，用 subagent 或直接调工具，
不要用委托。

## 常见误区

- 同一任务重复 publish：先 `guild_list_commissions`，已有委托就 append，不要新建。
- 报告没到就 append 追问进度：那只是又一条消息；进度看 `guild_list_commissions`、`guild_collect` 和 commissionSession 本身。
- 把 `guild_report` 当聊天回复：它不向 commissionClient 发消息，只结算 round 和 job。
- 并发几封委托却只读一封：每封委托都登记了自己的回报 job，应按各自的 `jobId` 逐个使用 `job_output`；
  需要补读时才按各自的 `commissionId` 使用 `guild_collect`。
- 把 commission 正文写成执行计划：commissionAgent 自己决定做法，给它目标和验收标准即可。
- 远端发布不先和用户确认目标、不写 `routingReason`，或把用户自己指定的目标写成 `model_inferred`：
  都违反本 skill 的选目标约定；插件不会替模型弹确认卡。
