# ADR-0005: 远端鉴权用请求签名，不用共享 token / 静态凭据

- 状态：已采纳
- 日期：2026-12

## 背景
跨机委托需要证明请求来自受信任节点，且请求体未被篡改。

## 决策
用请求签名（Ed25519 默认，可选 RSA-PSS/SHA-256），私钥只在本地
（`$DSH_HOME/session-guild/node-key.pem`，0600），公钥写在 profile 的 `remote[]` 条目中。
出站带 `X-Guild-Node` / `X-Guild-Auth`（method.path.bodyhash.timestamp）/ `X-Guild-Nonce` /
`X-Guild-Signature`；入站按节点公钥类型分派验签，校验时间窗（±5 分钟）与 nonce 防重放。
wire 上没有算法字段。签名用 Node 内置 `node:crypto`，不手写算法。

## 理由
- 没有共享 secret 需要传递；公钥可公开，私钥不出本机。
- 按节点公钥自身类型分派，两端可选不同算法，wire 无需算法协商。
- `node:crypto` 与 DSH 同源，避免自实现加密算法的风险。

## 否掉的方案
- 共享 token / 静态凭据：需传递秘密，泄露即为全局冒用；已移除，不能降级回退。
- 动态信任库：改为 profile 中静态配置公钥。
- 手写签名算法：用 Node 内置能力。

## 后果
- 只支持 node:crypto 推荐的 Ed25519 与 RSA；其他值（如 `ec`）解析时直接拒绝，配置错误整体禁用远端功能（不静默降级）。
- 时间窗与 nonce 要求两端时钟大致同步；签名保证身份与完整性，不加密，只应在受信 LAN/VPN 使用。

## 关联
- 对应正文：`docs/remote.md`（2.0 认证方式、安全说明）
