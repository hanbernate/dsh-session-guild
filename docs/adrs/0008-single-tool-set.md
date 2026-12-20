# ADR-0008: 收发两端共用一套工具，不新增 accept/decline/pair 工具

- 状态：已采纳
- 日期：2026-12

## 背景
是否需要为接收侧提供专门的工具（接受、拒绝、配对）。

## 决策
没有 `guild_accept_commission` / `guild_decline_commission` / `guild_pair`。接收侧与发起侧
使用同一套工具；「是否接收」是 skill 判断，「拒绝」只是 `guild_report` 的 `declined` outcome，
「配对」只是两边 profile 写对方公钥加第一封委托验证联通。

## 理由
减少工具面，把决策表达统一到委托回报而非控制面。

## 否掉的方案
- 单独的接收/拒绝/配对工具。

## 关联
- 对应正文：`docs/remote.md`（8. 工具对应）、`docs/modules/tools.md`
