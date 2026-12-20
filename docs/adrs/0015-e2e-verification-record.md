# ADR-0015: 双实例 E2E 与 LAN 部署验证记录（2026-12-12，协议收敛前）

- 状态：历史归档（证据留存，不代表当前工具结果形状）
- 日期：2026-12-12

## 背景
真实双实例与桌面端配对验证发生在公开 `{ commission }` 形状与请求签名收敛之前。
本记录只留结论；具体步骤与临时路径已删除。

## 结论
- 直连插件↔插件在隔离 `DSH_HOME` 上跑通：receiver 路由、鉴权、普通会话创建、标题、
  权限写入、模型执行、`guild_report`（含 artifacts）、状态查询与 commissionClient 回收。
- LAN 真实部署用请求签名（顶层 `auth` 默认 `ed25519`，可选 `rsa`）验证：出站四头、入站
  按节点公钥验签、bodyhash/时间窗/nonce 防重放；四种故意坏掉的签名实测被拒。
- 桌面端（Windows）密钥权限：Node 在 Windows 上不执行 `mode`，私钥文件继承 ACL，需用
  `icacls` 收紧；备份/加钥/验证/回滚步骤见 `docs/remote.md` 的 runbook。
- 当前签名/验签、篡改、重放、时钟偏差、公钥配对、p2p 轮询与快速回报竞态由 `node --test`
  覆盖。

## 说明
当时示例中的顶层 `commissionSessionId`、`node`/`nodeName`、`path` 与扁平 `status`/`round`
是旧工具结果形状；当前 `commissionSessionId` 只在内部记录，节点信息在 `commission.extra`。

## 关联
- 对应正文：`docs/remote.md`（14. 部署自检 `guild-doctor`）
