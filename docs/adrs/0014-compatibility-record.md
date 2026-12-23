# ADR-0014: 术语/协议改名、0.0.3 字段变更与 rc.1 阻断修复记录

- 状态：历史归档（旧格式已废弃，不代表当前实现）
- 日期：2026-12

## 背景
0.0.x 公测期做了破坏性改名与协议收敛；以下记录说明**为什么**当前 wire 长这样。
当前事实以 `docs/remote.md`、`docs/compatibility.md` 为准。

## 决策与变更

### 术语改名（quest → commission）
工具 `guild_publish_quest` → `guild_publish_commission` 等；结构化块 kind、wire 资源
`/quests` → `/commissions`、事件 `quest.*` → `commission.*`、后台任务 kind 同时改名。
不做兼容读取，需两端同版升级；协议版本仍 v1。原因：统一概念，避免两套术语并存。

### 0.0.3 协议变更
- `routingReason` / `routingSource` 进入记录（见 ADR-0011）。
- workspace 发现返回 `descriptionUpdatedAt`，publish 请求不带该字段；`guild_report(declined)`
  可带 `suggestedWorkspace` / `workspaceDescriptionUpdatedAt` 提示重新列工作区。
- report 四态 `ask | accepted | declined | completed`；`ask`/`accepted` 为轮内事件不结算，
  `reportSeq` 单调递增、同一 `(commissionId, round, reportSeq)` 幂等；不新增 `reportId`。
- Guild Server 最小契约同步上述字段，不要求完整历史报告列表。

### 0.3.0-rc.1 阻断与修复
现象：插件激活失败（`cannot get property "root" without inject`），7 个工具未注册。根因：
rc.1 把 vendored Cordis 升到 4.0.0-rc.12，根上下文只经 `Symbol.for('cordis.root')` 暴露。
当时用 `rootScopeOf()` 读取该符号做最小修复；该修复曾在后续重构中移除，当前重新在应用根
上下文上共享 report-job receiver `Map`，HMR 重载后的新实例仍能结算旧任务。宿主同时删除了 `tools.resolve/executable` 与按
step 的工具可见性，7 个工具改为 `apply` 时统一常驻注册；`modelCatalog` 删除后回退到
`llm.resolveCallConfig`。

## 关联
- 对应正文：`COMPATIBILITY.md`（运行矩阵）、`docs/remote.md`
