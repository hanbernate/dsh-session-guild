# ADR-0002: 委托使用普通会话，不用 subagent

- 状态：已采纳
- 日期：2026-12

## 背景
委托需要在目标工作区执行。可选方案是标准 subagent 或普通 DSH 会话。

## 决策
`local` 实现创建普通会话（commissionSession），不用 subagent。

## 理由
subagent 不出现在普通侧栏，且委派时审批策略被固定为 `never`。这让预期工作流无法成立：
无法像普通会话那样先只读、再由用户在对话中途放权。普通会话出现在侧栏、可接管、权限可改。

## 否掉的方案
- subagent：无侧栏、审批策略固定，无法中途提权。

## 后果
默认 `read-only`，需要写权限时由 commissionSession 里的用户放权；`defaultPermissionPreset: null`
恢复「继承调用方权限」。

## 关联
- 对应正文：`docs/lifecycle.md`、`README.md`（Standard subagent vs. commission sub-session）
