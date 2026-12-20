# 架构决策记录（ADR）

本目录保存**决策与理由**；`docs/` 下的其他文档只描述当前结果与事实，不放历史取舍。
一篇 ADR 只记一个决策；决策被推翻时新增一篇并标记旧篇「已被取代」，不删旧记录。

| 编号 | 决策 | 状态 |
|---|---|---|
| [0001](0001-no-commission-state-storage.md) | 不自建委托状态存储，以 Session log 为事实来源 | 已采纳 |
| [0002](0002-normal-session-not-subagent.md) | 委托使用普通会话，不用 subagent | 已采纳 |
| [0003](0003-no-custom-session-events.md) | 不新增自定义 Session 事件类型 | 已采纳 |
| [0004](0004-no-capability-negotiation.md) | 远端 wire 不做 capabilities / 能力探测与协议协商 | 已采纳 |
| [0005](0005-request-signing.md) | 远端鉴权用请求签名，不用共享 token / 静态凭据 | 已采纳 |
| [0006](0006-auth-policy-decoupled-from-transport.md) | 鉴权与权限判定独立于传输，认证实现可替换 | 已采纳 |
| [0007](0007-receive-decision-in-skill.md) | 接收判断交给 guild-receive skill，控制面代码不拒收 | 已采纳 |
| [0008](0008-single-tool-set.md) | 收发两端共用一套工具，不新增 accept/decline/pair 工具 | 已采纳 |
| [0009](0009-version-in-path-prefix.md) | 协议版本只由路径前缀携带，保留直连方言兼容已部署节点 | 已采纳 |
| [0010](0010-dependency-policy.md) | 依赖政策：优先维护良好的外部包，但协议/鉴权/状态机自实现 | 已采纳 |
| [0011](0011-no-deterministic-routing.md) | 远端目标无确定性路由规则、无确认卡，由模型先与用户交互选定 | 已采纳 |
| [0012](0012-server-side-report-and-attachments.md) | 报告正文由接收侧生成；Guild Server 是附件唯一持久缓存 | 已采纳 |
| [0013](0013-outbound-connection-and-offline-semantics.md) | 节点保持出站长连接；离线委托不自动失败、远端无 cancel | 已采纳 |
| [0014](0014-compatibility-record.md) | 术语/协议改名、0.0.3 字段变更与 rc.1 阻断修复记录 | 历史归档 |
| [0015](0015-e2e-verification-record.md) | 双实例 E2E 与 LAN 部署验证记录（2026-12-12，协议收敛前） | 历史归档 |

模板见 [template.md](template.md)。
