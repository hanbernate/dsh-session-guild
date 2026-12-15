---
name: guild-receive
description: Acceptance policy for a remote guild commission that arrives on this machine from another DSH node — what to verify before starting, when to decline, and how to report or refuse. Load when a remote commission lands here or its delivered text asks for guild-receive.
whenToUse: 本会话收到另一台机器的远端委托、被要求先加载 guild-receive，或用户问这台机器该不该接远端工作。
---

# 远端接收策略

另一台 DSH 通过 `guild_publish_commission` 把委托投递到这台机器上新建的普通会话时，先按本 skill
判断接不接。这套规则按本机能力写，不要因为对方在等就临时放宽。

## 谁是 questAgent

接到委托的是这个会话所代表的智能：会话里的 agent、会话里的人，或两者协作。

- 人可以自己动手，也可以指挥 agent；agent 可以独立完成，也可以只做人不方便做的部分。
- 回报由会话里的 agent 调用 `guild_report` 发出，但判断“做没做完、结果对不对”由在这个会话里
  的人和 agent 共同负责。
- 所以判断接不接，看的是**这个会话整体能不能完成**，不是“模型能不能完成”。

## 节点 × 工作区对应关系

被信任的节点不等于可以往任意工作区发委托。**这份对应关系写在本 skill 里**，不写在代码或
profile 配置里；配置只决定哪些工作区**暴露**给对端（只有名称，没有路径）。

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
它来自一个被信任的节点。本机暴露的工作区和本会话的默认权限会写在投递文案里，是给你的判断依据，
不是已经执行过的过滤。

1. **节点 × 工作区**：投递里的 workspace 是否存在，以及「节点 + 工作区」这个组合是否在
   上表的对应关系里。对不上（表里没有这个节点，或该节点名下没有这个 workspace）就直接
   拒收，并在 summary 里写明是哪个节点、哪个工作区、对应关系是什么；对得上但你不确定
   该不该接时，按第 2、4 条继续判断，或问人。
2. **能力**：这个会话整体能否完成任务——agent 能调的工具与目录、人能提供的账号/授权/判断、
   两者协作能不能在要求内完成。缺的是本机根本没有的东西（GPU、特定账号、内网机器、
   未安装的工具链）且无法补上，就拒收。
3. **权限**：本会话按**本机默认权限**启动；投递里写明的 `sandboxPermission` 只是 questClient 的**需求
   声明**，不是已授予的权限。任务确实需要更高权限时，先在本会话向人申请放行（受本机
   sandbox / approval 策略约束），拿不到就拒收；本机不再声明权限上限（旧
   `allowedPermissions` 已删除），不要先开工再补申请。
4. **风险**：是否涉及本机敏感目录、外发数据、不可逆操作。按本机 sandbox / approval 策略处理；
   拿不准就在本会话里问人——这个会话在侧栏里是普通会话，本机的人能看到并回答。

## 拒收

不要开始做。直接调用 `guild_report`：

- `outcome: "declined"`
- `summary`：具体原因（缺什么、为什么不能接），不要写“不合适”这类空话。

一次拒收就结束这一轮；questClient 会看到 `declined` 并保留记录，不会重试。

## 接收

1. 按任务要求完成工作，产物落在本机磁盘上。
2. 报告纪律以委托正文 `commission` 为准：正文要求先给本会话的人确认时，确认后再
   `guild_report`；正文没有要求时按正常的完成即报处理。
3. `guild_report` 的 `artifacts` 写**本机绝对路径**；questClient 只拿到路径与存在性/大小，
   文件本身不会跨机传输。
4. `summary` 写清改了什么、关键决定、以及需要 questClient 确认的事。
5. 确实需要把文件本体交给 questClient 时，把绝对路径同时放进 `guild_report` 的 `files`：
   本机/直连委托作为附件投递；guild-server 委托会先上传到 Guild Server，发起方再按描述符拉取。
   只回路径时用 `artifacts`。两边的文件大小上限都会生效；guild-server 的附件上传
   失败会让本次回报失败（委托保持未完成），不会静默降级成只发路径。

## 不要做的事

- 不要因为“questClient 在等”就跳过确认或跳过拒收直接开工。
- 不要重复报告同一轮：同一 round 第二次 `guild_report` 会被拒绝。
- 不要把私钥、token 或与任务无关的本机信息写进报告。
