# ADR-0009: 协议版本只由路径前缀携带，保留直连方言兼容已部署节点

- 状态：已采纳
- 日期：2026-12

## 背景
跨机协议如何演进；已部署的直连插件节点如何处理。

## 决策
- 协议版本只由路径前缀（默认 `/guild/v1`、Guild Server `/guild-remote/v1`）携带，请求/响应体不含 `protocol` 字段；不兼容版本用新前缀。
- 保留直连方言与 Guild Server 方言两种 wire 形式；直连方言只为兼容已部署的插件节点。
- 旧格式（`/quests`、`guild.quest`、`server: true`、`static` 凭据等）直接废弃，不做兼容读取；两端需同版升级。

## 理由
公测期不做协议兼容包袱；直连方言暂时保留是为了不打破已有部署。

## 否掉的方案
- 请求体 `protocol` 字段与 feature 协商。
- 旧资源名/字段名的兼容读取层。

## 关联
- 对应正文：`docs/remote.md`（5. HTTP 协议）、`docs/conventions.md`（协议与兼容）
