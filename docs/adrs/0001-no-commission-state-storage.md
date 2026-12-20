# ADR-0001: 不自建委托状态存储，以 Session log 为事实来源

- 状态：已采纳
- 日期：2026-12

## 背景
委托需要在进程重启后仍能列出、查看状态与回报。是否要写一份插件自己的持久化状态。

## 决策
插件不写委托状态存储。所有委托事实来自 Session 派生的模型可见消息；进程内只保留一个
可从 `Session.deriveMessages()` 重建的内存 cache。磁盘上的两个文件（接收端幂等账本、
直连 p2p 的委托级 blob 存储）属于传输事实，不是委托状态。Guild Server 实现下，委托状态
由 Guild Server 持久化，插件侧仍不复制。

## 理由
- DSH 的 Session log 已经是可回放的持久事实；再维护一份 `storageDomain` 只会带来重复状态、
  迁移和版本兼容问题。
- 委托元数据放在 `guild_publish_commission` / `guild_append` 结果的结构化 `guild.commission`
  块里，完成证据是 `guild.report` 块；重启后按需重建，不扫事件日志、不用已弃用的同步历史
  读 API、不做文本正则。
- 两个磁盘例外都是传输需要：幂等账本防止响应丢失重试时创建第二个会话；blob 存储因为上传与
  发布是两次请求、字节必须落一次盘。

## 否掉的方案
- 自建 `storageDomain` 持久化委托状态：重复状态与迁移负担。
- 扫描事件日志 / 正则解析文本：脆弱且不跟随 surface 投影。

## 后果
- 只能看到当前 surface：被 compaction 遮蔽的旧委托不会重建（模型同样看不到）。
- 不再保留「委托时间」，列表只按消息顺序排列。
- 改名前的 `dsh-workspace-guild@0.0.2` 及更早版本写下的 `presentationMeta` 不再被读取。

## 关联
- 对应正文：`docs/architecture.md`（状态模型）、`docs/lifecycle.md`（状态与缓存）
