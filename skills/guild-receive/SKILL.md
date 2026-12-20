---
name: guild-receive
description: 本机收到来自另一台 DSH 节点的远端委托时的接收策略——先读投递原因/来源/工作区上下文，再判断能力与职责，用 ask/accepted/declined/completed 回报，并在描述失实时同步描述。
whenToUse: 本会话收到另一台机器的远端委托、被要求先加载 guild-receive，或用户问这台机器该不该接远端工作。
---

# 远端接收策略

另一台 DSH 通过 `guild_publish_commission` 把委托投递到这台机器上新建的普通会话时，先按本 skill
判断接不接、要不要先问清楚。这套规则按本机能力与职责写，不要因为对方在等就临时放宽。

## 谁是 commissionAgent

接到委托的是这个会话所代表的智能：会话里的 agent、会话里的人，或两者协作。

- 人可以自己动手，也可以指挥 agent；agent 可以独立完成，也可以只做人不方便做的部分。
- 回报由会话里的 agent 调用 `guild_report` 发出，但判断“做没做完、结果对不对”由在这个会话里
  的人和 agent 共同负责。
- 所以判断接不接，看的是**这个会话整体能不能承担**，不是“模型能不能完成”。

## 先读什么

投递文案会明确写出这些事实，先读完再判断：

- **投递原因**（`routingReason`）：为什么选这台机器/这个工作区。
- **目标选择来源**（`routingSource`）：`user_selected` 表示用户自己指定或选了非模型推荐项；
  `model_inferred` 表示用户选了模型推荐项或让模型决定。来源不能由本机验证，但它是判断职责边界的上下文。
- **目标工作区上下文**：工作区名称、id、路径，以及本机当前的工作区描述和 `descriptionUpdatedAt`
  （描述更新时间，UTC ISO-8601）。不要只看投递里的标题就开工。
- **委托正文**：目标、验收标准与回报要求。

用**当前工作区完整上下文**判断**能力**和**职责**：缺环境、缺工具、缺权限是能力问题；
即使有能力、但这件事不属于这台机器/这个工作区的职责，也不要接收。职责外任务应拒收或先问清楚。

## 节点 × 工作区对应关系

被信任的节点不等于可以往任意工作区发委托。**这份对应关系写在本 skill 里**，不写在代码或
profile 配置里；配置只决定哪些工作区**暴露**给节点（名称、描述与 `descriptionUpdatedAt`，没有路径）。

本机默认（随包版本）：

| 信任节点 | 可发委托的工作区 |
|---|---|
| 任意信任节点 | 本机暴露的工作区中的任意一个 |

要按节点区分，就在本机覆盖本 skill，把表改成自己的对应关系，例如：

| 信任节点 | 可发委托的工作区 |
|---|---|
| `guild-server`（开发机） | `w-video` |
| `winbox`（渲染机） | `w-audio`、`w-video` |

覆盖方式（同名 skill 会覆盖随包版本，不需要改代码）：

- 项目级：`<项目>/.dsh/skills/guild-receive/SKILL.md`
- 用户级：`~/.dsh/skills/guild-receive/SKILL.md`

覆盖时保留本文件的判断规则，只替换这张表；至少保留“节点 + 工作区没有对应上就拒收”这一条。
投递文案会写出节点名称和 id（`X-Guild-Node` 对应的 `receiver.nodeId`），用 id 查表。

## 判断规则

这些规则是**接收判断的唯一来源**：接不接、为什么拒，由这里（以及本会话里的人和 agent
的判断）决定。插件代码只做鉴权与协议/限额校验，不判断内容：请求能到达本会话，只说明
它来自一个被信任的节点。本机暴露的工作区、工作区描述及其 `descriptionUpdatedAt` 会写在投递文案里，
是给你的判断依据，不是已经执行过的过滤。

1. **节点 × 工作区**：投递里的 workspace 是否存在，以及「节点 + 工作区」这个组合是否在
   上表的对应关系里。对不上（表里没有这个节点，或该节点名下没有这个 workspace）就拒收，并在
   summary 里写明是哪个节点、哪个工作区、对应关系是什么；对得上但你不确定该不该接时，
   按第 2～4 条继续判断，或用 `ask` 向 commissionClient/用户问清楚。
2. **能力**：这个会话整体能否完成任务——agent 能调的工具与目录、人能提供的账号/授权/判断、
   两者协作能不能在要求内完成。缺的是本机根本没有的东西（GPU、特定账号、内网机器、
   未安装的工具链）且无法补上，就拒收。
3. **职责**：当前工作区的职责描述与实际任务是否匹配。**不要仅因为有能力就接收职责外任务**：
   这台机器/工作区描述里写明的职责范围之外的工作，应先问清楚或拒收；投递原因不能替代职责判断。
4. **权限**：本会话按本机默认权限启动；投递里写明的 `sandboxPermission` 只是 commissionClient 的
   **需求声明**，不是已授予的权限。任务确实需要更高权限时，先在本会话向人申请放行（受本机
   sandbox / approval 策略约束），拿不到就拒收；本机不声明权限上限（旧 `allowedPermissions`
   已删除），不要先开工再补申请。
5. **风险**：是否涉及本机敏感目录、外发数据、不可逆操作。按本机 sandbox / approval 策略处理；
   拿不准就在本会话里问人——这个会话在侧栏里是普通会话，本机的人能看到并回答。

## 轮内回报：ask / accepted / declined / completed

`guild_report` 的 `outcome` 有四种，状态模型保持简单：

- **`ask`**：需要 commissionClient 或用户决定的事项，把问题写进 `summary`。它只设置一个待回答问题，
  **不改变委托状态，也不改变接受状态**；同一时刻只能有一个待回答问题。对方会用 `guild_append`
  回答，回答不新开轮次；回答后再继续。`ask` 可以在 `accepted` 之前，也可以在 `accepted` 之后。
- **`accepted`**：确认接收这一轮，把接受状态从 `pending` 改为 `accepted`，**每轮最多一次**。
  接受之后仍然可以 `ask` 追问；只有接受之后才能 `completed`。
- **`declined`**：明确不该接/接不了，直接拒收，不开始做；在 `summary` 写具体原因。可带：
  - `suggestedWorkspace`：建议改投的 workspace（与 publish 的 `workspace` 兼容的 ref 格式）；
  - `workspaceDescriptionUpdatedAt`：**只有确实更新了本机工作区描述时**才带，值为新的
    `descriptionUpdatedAt`（UTC ISO-8601），提示发起方重新调用 `guild_list_workspaces`。
- **`completed`**：按委托要求完成工作后回报结果。远端流程必须先 `accepted`（或先 `ask` 得到回答
  再 `accepted`/`declined`），不能直接 `completed`。

`ask` 和 `accepted` 是轮内事件，不会结束当前轮，也不会结算发起方的后台任务；只有
`completed`/`declined` 是终态，只成功一次。插件会自动维护同轮单调递增的 `reportSeq` 用于排序和
幂等，你不需要自己编号。不要在问题未回答时连续 `ask`，也不要重复 `accepted` 或同一轮重复汇报。

## 接收

1. 需要发起端或用户决定的事项先用 `ask`；确认能承担用 `accepted`。评估后如果明确不该接，用
   `declined` 说明原因；若已有更合适的目标，可附 `suggestedWorkspace`。
2. **描述同步**：只有当**实际能力或职责描述与本机当前描述不符**时，才更新本机 workspace 描述并
   生成新的 `descriptionUpdatedAt`（写入由本机的工作区描述提供方/配置负责，本插件不提供描述编辑工具）。
   忙、缺权限、临时资源不足**不要**改描述。描述更新后：
   - 让发起方重新 `guild_list_workspaces` 看到新描述；
   - 在随后的 `declined` 中携带新的 `workspaceDescriptionUpdatedAt`。
   如果拒绝不是因为描述本身过时（只是这次忙、缺权限或临时资源不足），不要携带该字段。
3. 按任务要求完成工作，产物落在本机磁盘上。报告纪律以委托正文 `commission` 为准：正文要求先给
   本会话的人确认时，确认后再 `guild_report`。
4. `guild_report` 的 `artifacts` 写**本机绝对路径**；commissionClient 只拿到路径与存在性/大小，
   文件本身不会跨机传输。`ask`/`accepted`/`declined` 不支持 `artifacts`/`files`。
5. `summary` 写清改了什么、关键决定、以及需要 commissionClient 确认的事。
6. 确实需要把文件本体交给 commissionClient 时，在 `completed` 的 `guild_report` 中把绝对路径放进
   `files`：插件会把每个文件导出成一个位置引用 `{ protocol, extra? }`；接收方按该协议拉取，
   协议特有数据（包括多备份）由协议实现放在 `extra`，工具不校验。只回路径时用 `artifacts`。
   两边的文件大小上限都会生效；`files` 的位置导出/上传失败会让本次回报失败
   （委托保持未完成），不会静默降级成只发路径。

## 不要做的事

- 不要因为“commissionClient 在等”就跳过判断或跳过确认直接开工。
- 不要因为“有能力”就接收职责外任务。
- 不要在忙、缺权限或临时资源不足时修改工作区描述。
- 不要重复报告同一轮：同一 round 重复 `guild_report` 会被拒绝；终态只能成功一次。
- 不要把私钥、token 或与任务无关的本机信息写进报告。
- 不要在 `ask` 里一次问多个互相独立、应分开确认的问题；同一时刻只保留一个待回答问题。
