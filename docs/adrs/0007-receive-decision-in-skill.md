# ADR-0007: 接收判断交给 guild-receive skill，控制面代码不拒收

- 状态：已采纳
- 日期：2026-12

## 背景
远端委托到达后，谁决定「这个节点接不接这个任务」。

## 决策
接收端代码只做鉴权、workspace 存在性、默认权限解析、协议与限额校验（失败返回
400/401/403/413/503）。「接不接」由 commissionSession 按随包 `guild-receive` skill 判断：
先读 `routingReason` / `routingSource` 与目标工作区上下文，再决定是否接收；用
`guild_report(outcome=ask|accepted|declined)` 表达。旧 `allowedPermissions` 已删除。
`receiver.allowedWorkspaces` 只是**暴露范围**，不是接收规则。

## 理由
把智能判断留给会话中的 agent，代码里不放「太贵/太慢/不像本机能做」之类启发式，
也不自动拒收；这样规则可随 skill 更新且可审计。

## 否掉的方案
- 代码内启发式拒收或权限上限。
- 用 `allowedWorkspaces` 直接拒收 publish（它只管暴露范围）。

## 后果
覆盖 skill 后本机不再跟随插件默认规则更新，升级后需复核；因此覆盖时只换对应关系表、
保留判断规则。

## 关联
- 对应正文：`docs/remote.md`（3. 会话、标题与权限）
