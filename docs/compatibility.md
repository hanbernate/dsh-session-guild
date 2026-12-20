# DSH 宿主契约

本插件**只支持 DSH 0.3.0-rc.1 及以上**（Node.js ≥ 24.22.3）。宿主契约按**运行时能力探测**
使用，不读取版本字符串；只挂载了部分服务的 profile 也会得到真实降级。

> 本页的 `capabilities` 是 `lib/shared/compat.js` 的 `compat` 命名空间对本机 DSH 宿主服务的探测结果（例如
> `sessionController`、`permissionPresets`、`workingDirectory`、`workspaceRegistry`），
> **不是远端 wire 字段**。远端协议只带 `description` 字符串，没有 `capabilities` 对象。

## 宿主契约

插件使用以下 0.3.0-rc.1+ 宿主契约：

- `sessionController.create/prompt/state`（以及可选的 `modelCatalog` / `selectModel`）；
- `permissionPresets.catalog`；
- `workingDirectory.get`；
- `workspaceRegistry.archiveSession` / `unarchiveSession`；
- 双归档事件 `workspace/session-archived` 与 `workspace/session-stop`。

## 选择与挂载

- `permissionPresets` 是插件级 `inject` 的硬依赖；`permissionPresets.catalog()` 提供权限目录，
  由 `lib/shared/compat.js` 的 `compat.catalogPresetOptions` 统一归一化为 `{ value, name, sandbox, approval }`。
- 7 个工具（含 `guild_list_workspaces`）都在 `apply` 时注册并常驻
  （DSH 0.3.0 没有按 step 的 `when`），每个工具在 `execute()` 内
  做归属检查，误用会被拒绝。
- `workspaceRegistry` 不再是硬依赖：headless/远端 commissionClient 可以没有本机 registry，远端发布照常，
  本机发布会给出明确错误。
- 其余宿主服务按能力探测：`sessionController.state`、`workingDirectory.get`、
  `workspaceRegistry.archiveSession` / `unarchiveSession` 等缺失时返回安全的降级值，
  而不是抛错。
- Agent 级的 `agents.get(sessionId).model.select` 按会话单独探测（见
  `lib/shared/models.js`）。两个归档事件都订阅，任一触发即级联归档。

## 跨机委托

- **接收端**需要 `ctx.webServer`（`@deepseek-ai/dsh-host-webserver`）来注册
  `/guild/v1` receiver 端点（默认前缀，可用 `receiver.paths` 逐端点覆盖），**或**配置 `receiver.listen` 让插件自己开一个 HTTP(S)
  监听器。桌面版宿主有自己的 web server，但它绑在 loopback，必须走 `receiver.listen`；
  headless/纯 `file://` 两者都没有，接收端禁用。
- **commissionClient**需要 `sessionController` 来创建并投递 commissionSession；shipped `headless` profile
  默认不挂载它，因此不能作为 commissionClient。本机 `workspaceRegistry` 不是远端发布的硬依赖：
  `guild_list_workspaces` 的本机项返回空列表并照常列节点；`guild_publish_commission` 的
  远端工作区引用不读本机 registry，本机实现仍需要它。
- **`jobs`** 是回报的通知载体：缺失时 `reportDelivery: "auto"` 退回 prompt 消息投递，
  远端委托在 `"job"` 下降级为 collect-only（不回滚已经被节点接收的委托），本机 `"job"`
  发布失败。
- **鉴权/权限**：控制路由只接受 Ed25519/RSA 请求签名（`X-Guild-Node` + `X-Guild-Auth` + `X-Guild-Nonce` + `X-Guild-Signature`），
  由直接导出的 `SignedRequestAuth` / `RemoteCatalogPolicy` 类（配合 `auth.nodeIdOf`、
  `policy.createPermissionPolicy`）处理，与 DSH 浏览器 owner Cookie 无关。
  官方远程鉴权接入时新增一个满足 `name` / `perNode` / `authenticate` 的认证实现即可，见 [docs/remote.md](remote.md)。

## 预期降级

- **权限服务缺失。** `permissionPresets` 是硬依赖，缺失时插件不挂载；`catalog()` 读不出可用
  项时，权限目录为空，`guild_publish_commission` 的 `sandboxPermission` 枚举也不列出值。
- **没有 `sessionController`。** 不能创建或投递 commissionSession；shipped `headless` profile
  默认如此。工具仍全部注册，工作区发现可用，其余调用在执行时报明确错误。
- **没有本机 `workspaceRegistry`。** 远端发布照常，本机发布报明确错误；归档级联与恢复
  不可用。
- **没有 `sessionController.state`。** 委托列表不显示实时 `running`；不影响委托状态本身。
- **没有 `workingDirectory.get`。** cwd 退回持久的会话头。
- **`jobs` 缺失。** 与上文相同：`auto` 退回 prompt 消息投递，远端 `"job"` 降级为
  collect-only，本机 `"job"` 发布失败。
- **工具常驻。** 7 个工具在所有会话都可见；每个 `execute()` 内的归属检查仍会
  拒绝误用，代价是少量提示词上下文。
- **模型选择按能力降级。** 优先 Agent 级 `agents.get(sessionId).model.select`，只影响该会话；
  没有它时退回 `sessionController.selectModel`，该调用会把新模型同时保存为部署默认模型，
  结果 `notes` 里会写明；两者都没有时，带模型的发布在投递前失败，不会静默跑默认模型。
  可用性预检优先用 `sessionController.modelCatalog()`，没有时用 `llm.resolveCallConfig()`；
  两者都没有则记 `notes` 后继续（无法预检）。

0.3.0-rc.1 / rc.2 的实测记录、证据路径与复现命令见
[COMPATIBILITY.md](../COMPATIBILITY.md)。

用户可见的后果见 [limitations.md](limitations.md)。

## 协议与工具契约（0.0.3 远程委托）

- **远端选目标**：`guild_publish_commission` 远端必须提供 `routingReason` 与
  `routingSource`（`user_selected | model_inferred`，默认 `model_inferred`）；持久化在
  `extra.routing` 并展示在接收端投递文案。没有确定性路由规则、`rule`、`confirmedByUser`
  或 `confirmRemoteTarget` 配置；p2p / guild-server 不调用插件确认卡，`requireApproval`
  只保留给本地实现。模型先用 `guild_list_workspaces` 与用户交互选定目标（见 `guild-workflow`）。
- **描述时间戳**：workspace 发现/注册/`guild_list_workspaces` 行可带
  `descriptionUpdatedAt`（UTC ISO-8601）与 `description` 并列；publish 请求不携带
  workspace 的 `descriptionUpdatedAt`。`guild_report(declined)` 可带
  `workspaceDescriptionUpdatedAt` 提醒发起方重新 `guild_list_workspaces`；描述写入由
  外部描述提供方负责，本仓库只读取/透传。
- **report 四态**：`guild_report` 的 `outcome` 为 `ask | accepted | declined | completed`。
  `ask` 只设置待回答问题（同一时刻一个，`guild_append` 回答且不新开 round），不改变
  委托状态或接受状态；`accepted` 把接受状态从 `pending` 改为 `accepted`（每轮最多一次）；
  `completed`/`declined` 是终态，只有 `completed` 支持 `artifacts`/`files`，`declined` 可带
  `suggestedWorkspace`/`workspaceDescriptionUpdatedAt`。`reportSeq` 在同一
  `(commissionId, round)` 内单调递增，重复到达幂等，终态只成功一次；没有 `reportId`
  或 `accept_with_conditions` / `asked` 状态。远端流程要求先 `ask` 或
  `accepted`/`declined`，不能直接 `completed`（本地保留直接终态）。
- **Guild Server 最小契约**：publish 携带 `routing: { reason, source }`；workspace 注册/
  发现返回 `descriptionUpdatedAt`；`POST /commissions/{commissionId}/report` 请求体带
  `round`/`reportSeq`/`summary` 与四态 `status`；事件/查询返回 `acceptance`、`question`
  与最新报告字段（`status`/`outcome`/`reportSeq`/`summary`/`artifacts`/`files`/
  `suggestedWorkspace`/`workspaceDescriptionUpdatedAt`）；不要求保存完整历史报告列表。
  本仓库只定义客户端/类型/协议文档与 mock 契约，未实现独立 Guild Server 服务。
