# ADR-0004: 远端 wire 不做 capabilities / 能力探测与协议协商

- 状态：已采纳
- 日期：2026-12

## 背景
远端节点之间是否交换能力对象、协商协议版本、按对方能力调整文件限额。

## 决策
- 远端协议不带 `capabilities` 对象；wire 上只有 `description` 字符串。
- `compat` 探测的是**本机** DSH 宿主服务，不是远端字段，不随协议改名。
- 文件限额按本机 `receiver` 配置在双端各自校验；没有「节点能力探测」。
- 不匹配的版本用新路径前缀处理，不做 feature 协商。

## 理由
避免能力协商带来的状态与兼容负担；本机配置足以表达暴露范围与限额。

## 否掉的方案
- wire 带 capabilities / 版本协商字段。
- 用远端 capabilities 推断可用功能或动态限额。

## 关联
- 对应正文：`docs/compatibility.md`（capabilities 说明）、`docs/remote.md`（配置与协议）
