# ADR-0011: 远端目标无确定性路由规则、无确认卡，由模型先与用户交互选定

- 状态：已采纳
- 日期：2026-12（0.0.3）

## 背景
远端发布时如何决定目标节点/工作区，是否由插件弹确认卡。

## 决策
`guild_publish_commission` 远端参数必填 `routingReason`，枚举 `routingSource`
（`user_selected` / `model_inferred`，默认后者），保存在 `extra.routing` 并显示在投递文案。
没有 `rule` / `confirmedByUser` / `confirmRemoteTarget` 配置；p2p 与 guild-server 不调用插件
确认卡（`confirmPublishCommission` 只保留本地 `requireApproval`）。目标由模型先通过
`guild-workflow` skill 与用户交互选定。

## 理由
把选择交给对话上下文中的模型与用户，而非插件里写死规则。

## 否掉的方案
- 确定性路由规则与字段。
- 远端发布走插件确认卡。

## 关联
- 对应正文：`docs/remote.md`（5.4 发布）、`COMPATIBILITY.md`（协议变更）
