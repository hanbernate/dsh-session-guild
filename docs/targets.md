# 目标扩展

`guild_publish_quest` 的 `target`、后续工具的目标分派，都由一个进程内的目标注册表决定。`local`、`remote`、`server` 是插件自带的三个扩展，但它们与第三方扩展走同一套注册、校验和调用路径；工具入口不再直接 import 某个目标实现。

本页面向想增加新目标的插件作者，以及维护目标分派的开发者。

## 注册方式

插件通过 Cordis 服务 `sessionGuild` 注册目标：

```js
// 第三方插件
export const name = 'acme-guild-target'
export const inject = ['sessionGuild']

export function apply(ctx) {
  ctx.effect(() => ctx.sessionGuild.registerTarget({
    kind: 'acme',
    label: 'acme',
    description: 'Acme 构建集群',
    listWorkspaces,
    publish,
    observe,
    refresh,
    append,
    resume,
    report,
  }))
}
```

服务形态：

```js
ctx.sessionGuild = {
  apiVersion: 1,
  registerTarget(descriptor), // 返回 disposer
  listTargets(),              // [{ kind, label, description, capabilities }]
}
```

- 注册表属于单个 `session-guild` 插件实例；服务卸载时注册全部失效。第三方插件应在 `apply()` 中通过 `ctx.effect()` 持有返回的 disposer，不要保存服务对象，也不要使用全局注册表。
- `kind` 是稳定标识，会写进委托记录（`targetKind`），也会随 Session 日志持久化；发布后不要改名。`label` 是模型在 `target` 参数里使用的值，可变但必须全局唯一。
- 内置保留 `local`、`remote`、`server` 三个 kind，以及 `local`、`remote`、`guild-server` 三个 label。第三方不能占用它们，也不能覆盖内置扩展。
- 同一时间不允许两个扩展使用相同的 kind 或 label；先撤销旧注册再注册新值。
- 至少提供一个下面的操作。`guild_publish_quest` 的 `target` 枚举只列出实现了 `publish` 的扩展；`guild_list_workspaces` 只查询实现了 `listWorkspaces` 的扩展。

## 操作契约

每个操作接收 `(request, context)`。缺少某项操作时，对应工具会给出“该目标不支持此操作”的错误，不会静默改走其他目标。

| 操作 | `request` | 对应工具步骤 |
|---|---|---|
| `listWorkspaces` | `{ args, exec }` | `guild_list_workspaces` 中该目标的发现 |
| `publish` | `{ args, exec }` | `guild_publish_quest` |
| `observe` | `{ record, exec }` | `guild_list_quests` 的实时观测 |
| `refresh` | `{ record, exec }` | `guild_collect` 的状态补读 |
| `append` | `{ record, args, exec }` | `guild_append` |
| `resume` | `{ record, exec }` | `guild_resume` |
| `report` | `{ record, args, exec }` | 受托端的 `guild_report`；只有本节点会接收该目标的委托时才需要 |

返回值沿用现有工具结果的结构。模型可见文本、输出 schema 和渲染仍由 core 负责；扩展不要返回自定义的渲染结果，目标特有说明放在 `note` 字段里。`publish` 的结果由 core 自动补上 `targetKind`，扩展不需要自己伪造目标归属。

`listWorkspaces` 返回 `{ workspaces, peers?, localError?, error? }`；其中 `workspaces` 的每项至少有 `{ id, title, current }`。core 会合并所有目标的结果，并为每行标上来源目标的 `target` 标签。

## 执行上下文

`context` 是插件提供的受支持 API，不是内部 `runtime`：

| 成员 | 说明 |
|---|---|
| `kind` / `label` | 当前扩展的稳定标识与模型标签 |
| `host` | 宿主服务软查询（与内置实现使用同一套宿主契约） |
| `workspaces` / `sessions` / `permissions` / `models` | 共享的工作区、会话、权限、模型辅助能力 |
| `quests` | 委托记录操作：`get` / `all` / `byClient` / `byContractor` / `ensureClient` / `ensureContractor` / `add` / `patch` / `replace` |
| `questJobs` | 后台回报任务桥 |
| `signals` | `commit`（永不中止）与 `turn`（跟随调用方 turn） |
| `files` | 文件源解析与 staging 辅助：`resolveSources`、`stageSources`、`fileLimitsOf`、`filesSummary`、`fallbackFileLines` |
| `records` | 结构化记录构造与读取：`questLabel`、`questRecord`、`recordBlock`、`reportRecord`、`machineRecord`、`remoteRecord` |
| `observeContractor` | 本机受托会话的归档/运行观测 |
| `logger` | 插件日志 |

`quests.add`、`quests.patch`、`quests.replace` 会把当前扩展的 `kind` 写进记录；扩展不能借这些入口修改成其他目标的记录，也不能直接访问内部 cache。`context` 不提供 peer 配置、私钥或另一个扩展的状态；需要鉴权/发现时由扩展自己的插件配置和传输层负责。

## 记录与生命周期

`guild.quest` 块增加 `targetKind`，缓存与 Session 重建都保留该字段。新记录在发起端由 core 在分派时写入，在受托端由接收扩展登记记录时写入。内置 `local`、`remote`、`server` 的发布、接收和追加路径都会写这个字段。

没有 `targetKind` 的旧记录仍按原规则推断：无 `remote` 视为 `local`；受托端有 `remote.guild` 等标记视为 `server`，否则 `remote`；发起端按已配置 peer 推断。推断不出的旧记录不会猜测目标。

目标扩展卸载后：

- 已存在的委托仍留在 Session 日志和 cache 中；
- `guild_collect` / `guild_list_quests` 保留记录，并以 `note` 说明目标不可用；
- `guild_append` / `guild_resume` / `guild_report` 在产生副作用前失败；
- 重新安装扩展后，同一 `kind` 的委托重新可用，不会回退到其他目标。

跨节点委托需要受托端也安装同一扩展，或由该扩展把收到的委托转换成内置目标。否则受托端的 `guild_report` 找不到对应的目标实现。

## 内置扩展

| kind | label | 模块 | 能力 |
|---|---|---|---|
| `local` | `local` | `lib/local` | 本机工作区发布与生命周期 |
| `remote` | `remote` | `lib/remote` | 直连插件↔插件对端 |
| `server` | `guild-server` | `lib/guild-server` | guild-server hub |

内置扩展由 `lib/targets/builtins.js` 注册，仍可通过闭包使用插件内部的 peer 配置、身份与 receiver 基础设施；注册表只负责工具侧的目标分派，工具入口不再按目录 import 三个实现。第三方扩展只能使用上面的 `context`，拿不到这些内部对象。

## 第一阶段不做的

- 不支持目标自定义 `guild_publish_quest` 参数或自定义工具名；目标特有配置放在扩展自己的插件 Config 中。
- 不支持目标自定义模型可见渲染或输出 schema；目标特有信息使用 `note`。
- 注册表不管理目标自己的接收路由、SSE 链路或凭据；这些由扩展的插件生命周期负责。
