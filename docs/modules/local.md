# local 模块

`lib/local/tools/` 实现 local 内置实现（本机工作区）的工具步骤；每个工具文件导出与文件同名的命名空间对象，`lib/local/localTool.js` 的 `localTool` 聚合这些操作供 `lib/contracts/builtins.js` 调用。委托落在本机 DSH 的一个新普通会话里：创建会话、写入权限、选择模型、把文件导出成本机 `local` 位置引用再由接收方（同一进程）拉取暂存、登记回报任务、唤醒与归档恢复。入口工具层负责参数与记录解析，本目录负责本机生命周期检查与轮次语义。

`lib/local/lifecycle.js` 拥有本机生命周期：commissionClient 会话归档时把**本机**commissionSession 一起归档
（远端/guild-server 的 commissionSession 在别的节点，不由这里的归档事件处理）。宿主契约
（`lib/shared/compat.js` 的 `compat` 命名空间，含两个归档事件）只在具体实现里使用，工具层不读取。


本目录的工具实现由 `lib/contracts/builtins.js` 注册为内置实现（kind `local`），通过 `lib/contracts/` 的统一契约被入口工具分派。

## 文件

| 文件 | 用途 |
|---|---|
| `lib/local/localTool.js` | 导出 `localTool` 聚合命名空间：`localTool.append` / `.collect` / `.listCommissions` / `.listWorkspaces` / `.publish` / `.report` / `.resume`，分别映射到各工具命名空间的成员。 |
| `lib/local/lifecycle.js` | 导出 `lifecycle` 命名空间：`lifecycle.mountLocalLifecycle` 订阅 `workspace/session-archived` 与 `workspace/session-stop`；commissionClient 会话归档时由 `lifecycle.cascadeArchive` 用 `{ stopActivity: true }` 级联归档其本机 commissionSession，远端/guild-server 记录跳过。 |
| `lib/local/tools/list-workspaces.js` | 导出 `listWorkspaces` 命名空间（`listWorkspaces.listLocalWorkspaces`）：本机已注册工作区，标出调用会话的当前工作区；headless/remote-only 宿主可能没有本地 registry，此时返回空列表，不设置 `localError`。 |
| `lib/local/tools/publish.js` | 导出 `publish` 命名空间（`publish.publishLocalCommission`）：在本机工作区创建 commissionSession，写入权限、选择模型、导出并拉取文件位置、cache 委托并投递需求。 |
| `lib/local/tools/list-commissions.js` | 导出 `listCommissions` 命名空间（`listCommissions.observeLocalCommission`）：从 live commissionSession 刷新 cache 并报告 live 的归档/运行事实；不改变委托状态。 |
| `lib/local/tools/collect.js` | 导出 `collect` 命名空间（`collect.refreshLocalCommission`）：从 live 或冷 commissionSession 补读 cache 尚未见过的报告；缺失/过旧报告写入 `commission.notes`，不是挂起。 |
| `lib/local/tools/append.js` | 导出 `append` 命名空间（`append.appendLocalCommission`）：追加指令到本机 commissionSession；负责归档、controller、审批、文件位置等生命周期检查与轮次语义（`in_progress` 只 steering，`completed` 重开新一轮）。 |
| `lib/local/tools/resume.js` | 导出 `resume` 命名空间（`resume.resumeLocalCommission`）：用原 Session 恢复归档 commissionSession 并在原地唤醒；不重开轮次、不改状态、不登记回报任务。 |
| `lib/local/tools/report.js` | 导出 `report` 命名空间（`report.reportLocalCommission`）：本机 commissionSession 把本轮摘要与文件位置（本机 `local` 协议）回报给本地 client 会话，并结算该轮后台任务；`ask`/`accepted` 通过消息通道投递 `guild.report` 轮内事件且不结算 job；终态 `completed`/`declined` 只成功一次（`reportSeq` 幂等），`declined` 可带 `suggestedWorkspace`/`workspaceDescriptionUpdatedAt`；文件由接收方拉取暂存。 |
