# 项目规范

本规范适用于 `dsh-session-guild` 的 `0.0.x` 公测期，是术语、模块、工具契约、兼容策略与验证流程的统一口径。新代码、测试、文档、commit message 和对外说明都按本页执行。决策理由另见 [docs/adrs/](adrs/README.md)；本页只写当前约定。

## 术语

| 概念 | 英文标识 | 说明 |
|---|---|---|
| 委托任务 | **commission** / `commissionId` | 一次委托任务（**不是“佣金”**）；不再使用 `quest` 作为任务名词 |
| commissionClient | **commissionClient**，简称 **client** | 发起委托的会话；其会话 id 是 `clientSessionId` |
| commissionAgent | **commissionAgent**，简称 **agent** | 处理委托的 agent；内置远端实现 `extra.remote.role` 的值是 `"agent"`，不是 `"contractor"` |
| commissionSession | **commissionSession** / `commissionSessionId` | commissionAgent 工作的普通会话 |
| implementation | **implementation** | 提供某个操作契约的实现，例如 local / p2p / guild-server |
| contracts 模块 | **contracts** | 代码目录是 `lib/contracts/`；不再是 `lib/targets/` |
| Guild Server | **Guild Server** | 文档与对外说明一律写 Guild Server，不写 Hub |

`commission` 在本项目中一律指“委托 / 委托任务”，不是“佣金”“手续费”或“提成”。中文文档、工具说明和回复一律译作“委托”，英文规范名与标识符保留 `commission`。

命名边界：

- `target` 只表示“目标工作区 / 目标节点 / 目标机器”这类目的地；不要用它指代 implementation。
- `guild-server` 是模型可见的 implementation label/kind，保留小写连字符；`guildServer[]` 是配置键。
- `p2p` 是直连插件↔插件的内置实现（kind 与 label 都是 `p2p`）；`remote[]` 配置表、`remote.*` 记录字段、`delivery: 'remote'` 与默认 `/guild/v1` 协议路径保持；每个端点可通过 `receiver.paths` / `remote[].paths` 单独覆盖。
- 节点 id 示例（如 `guild-hub`、`hub-dev`）是配置值，不是服务名；中文/英文说明仍写 Guild Server。
- 禁止的旧名：`questClient`、`questAgent`、`子 agent`、`guild.quest`、`guild_publish_quest`、`guild_list_quests`、`questId`、`questIds`、`contractor`、`contractorSessionId`、`targetKind`、`target` 参数、`registerTarget()`、`listTargets()`、`lib/targets/`。
- 专业术语使用英文规范名：`commissionClient`、`commissionAgent`、`commissionSession`、`implementation`、`subagent` 等；不写成“子 agent”这类中英混合形式，也不翻译成中文后与英文标识混用。

## 模块与契约

- `lib/contracts/` 是 contracts 模块：实现注册表、操作契约、执行上下文、内置实现适配。
- `lib/tools/` 只做入口定义、参数校验、记录归属校验、分派与 output 渲染，不直接 import 某个实现的具体实现。
- `lib/local/`、`lib/p2p/`、`lib/guild-server/` 是三个内置实现。
- 对外服务：

```js
ctx.sessionGuild.registerImplementation(descriptor)
ctx.sessionGuild.listImplementations()
ctx.sessionGuild.registerFileProtocol(descriptor)
ctx.sessionGuild.listFileProtocols()
```

- 实现描述符的 `kind` 是稳定标识，写进委托记录；`label` 是模型可见的 `implementation` 参数值；两者都必须全局唯一。
- 新增实现或新增操作时，同步更新输出 schema、`output.render`、文档与测试；不要在工具入口写目标专属分支。

## 导出约定

- 相关函数和常量作为一组对外能力时，放进一个**命名空间对象**整体导出（例如 `example.js` 导出 `export const example = Object.freeze({ ... })`），调用方通过 `example.run(...)` 使用；不要逐个导出顶层函数（`export function run` 或分别导出的 `export { run }`）。
- 命名空间对象默认与文件名一致（去掉 `.js`，kebab-case 转为 camelCase，例如 `publish-commission.js` 使用 `publishCommission`）；只有同一文件需要多个命名空间对象、或与调用方已有绑定重名时，才使用带职责/前缀的消歧名。
- 一个文件可以按职责导出多个命名空间对象；只在模块内部使用的 helper 保持私有，不放进命名空间对象。
- import 时同样导入命名空间对象，不要逐个 import 函数或对命名空间对象做函数解构：写 `import { example } from './example.js'` 后调用 `example.run(...)`，不要写 `import { run } from './example.js'` 或 `const { run } = example`。
- 有状态的类仍按类导出；DSH 插件的入口协议 `name` / `inject` / `apply` 保持直接导出，不受命名空间对象约定限制。

## 工具输入输出

工具名：

- `guild_list_workspaces`
- `guild_publish_commission`
- `guild_list_commissions`
- `guild_collect`
- `guild_append`
- `guild_resume`
- `guild_report`

参数约定：

- `guild_publish_commission` 的 `implementation` 可选，默认 `local`；枚举来自已注册且实现 `publish` 的实现。其他参数：`workspace`、`commission`、`title`、`sandboxPermission`、`files`、`provider` / `model` / `reasoningEffort`、`group` / `access`。
- `guild_append` 只用 `commissionId` 定位委托，参数：`commissionId`、`message`、`files`；不再接受 `sessionId`。
- `guild_collect` 用必填的 `commissionId`，一次读取一条委托；`guild_resume` 用 `commissionIds`。
- `guild_list_workspaces` 每行带 `implementation`，汇总数组是 `implementations`。

公开返回（commissionClient 可见）：

- 所有返回委托信息的工具都使用同一个独立的 `Commission` 对象：
  - `guild_publish_commission`：`{ commission }`。
  - `guild_list_commissions`：`{ commissions: Commission[] }`。
  - `guild_collect`：`{ commission, report? }`。
  - `guild_append`：`{ commission, delivered }`。
  - `guild_resume`：`{ resumed: [{ commission, restored, delivered }] }`。
- `guild_report` 的结果仍是 agent 侧的动作回执（`delivered`、`delivery`、`settled`、`to`、`commissionId`、`round`、`outcome`，可选 `note`、`jobId`、`files`、`artifacts`），不是 `Commission` 包装。
- `Commission` 的必有字段是 `commissionId`、`title`、`workspace`、`status`、`round`；可选字段是 `implementation`、`sandboxPermission`、`files`、`jobId`、`delivery`、`archived`、`running`、`notes` 与 `extra`。
- `notes` 是字符串数组；`archived` / `running` 是实时观测字段：只有实际完成观测的工具才携带它们，观测不可用或失败时省略，不用 `false` 表示未知。
- `extra` 是实现特有的不透明对象，工具和输出 schema 不定义其内部字段、不做校验、原样透传。实现自己的数据（例如 local 的 `selection`，远端实现的 `remote` 拓扑信息、`group` / `access`）都放在 `extra` 里，不占用公共顶层字段。
- `implementation` 是稳定 kind；`commissionSessionId` 是内部句柄，不进入公开 `Commission` 和任何工具结果；所有委托交互都用 `commissionId` 定位。`clientSessionId`、`workspacePath` 等内部字段同样不公开。
- `guild-server` 实现无法得知实际授予的沙箱权限，因此不把请求的 `sandboxPermission` 当作已授予值返回。
- 文件引用只有一个 `location: { protocol, extra? }`；`extra` 由文件协议实现自行定义，工具不校验。多备份、路由和失败处理都在协议实现内部完成。
- 发布结果同样包含 `status` 与 `round`；幂等重放的状态写在 `notes`。
- 结果 JSON 包含公开结果的全部字段；持久化记录块（`guild.commission` / `guild.report`）不属于结果 JSON，由 `projectContent` 在渲染结果之后追加，不在 `output.schema` 中，供 Session 重建 cache。用户向说明由模型按用户语言生成。

### 结果渲染（`output.render`）

`output.render(args, value)` 只呈现已校验的公开结果，返回固定顺序的最多两个块：

- **结果 JSON 文本块（必须）**：`{ type: 'text', text: JSON.stringify(value) }`。`value` 是通过 `output.schema` 校验的公开结果；模型直接消费这份 JSON，插件不得在结果里生成 JSON 字段的自然语言翻译、摘要、状态符号或回执。
- **提示文本块（可选）**：位于 JSON 块之前，只用于 JSON 本身无法直接表达的模型提示，例如下一步动作、风险或限制说明、远端资源不可本地访问。不得把 JSON 字段改写成自然语言，也不得复述 JSON 已表达的事实；没有这类提示时省略。

固定顺序为 `[提示文本块?, 结果 JSON 块]`。持久化记录块由 `projectContent` 追加在 `render` 的结果之后，不计入上述两个块，也不进入 `output.schema`。工具结果文本会同时进入模型上下文和 UI 卡片，因此这里的 JSON 是用户可见的权威结果；用户向摘要由模型生成。

每个工具的 `render` 与工具定义放在同一个文件，并可作为模块内导出供包内测试按相对路径 import；`package.json` 的 `exports` 不暴露 `lib/tools/` 子路径，外部消费者不能通过包名导入这些函数。不要把 `render` 从包根重新导出。

持久化记录：

- 块类型是 `guild.commission` / `guild.report`。
- `guild.commission` 块字段包括 `commissionId`、`commissionSessionId`、`implementation`、`workspace`、`workspacePath`、`sandboxPermission`、`delivery`、`round`、`jobId`、`extra`、`files`（文件引用，含 `location`）；`guild.report` 块也可携带 `implementation` 与当前的 `extra` 快照。`extra` 是唯一的实现数据槽，cache 重建原样保留。

## 协议与兼容

- 公测期直连协议路径默认 **`/guild/v1`**，每个端点可用 `paths` 单独覆盖；不升级 v2。
- 资源与事件使用新名：`/commissions`、`/commissions/{commissionId}/...`、`commission.assigned|appended|reported|resumed`、`blob.uploaded`。
- 改名不保留旧名兼容：不提供 `/quests`、`guild.quest`、`contractor*`、`targetKind`、旧工具名或旧参数名；旧节点 / 旧记录必须升级或重新发布。
- 记录必须带 `implementation`；缺少该字段不参与分派。
- 插件与 `guild-server-community` 需要同版本升级；协议不一致时在协议校验或路由处明确失败。
- commit/发布说明里如果提到破坏性改名，使用 `!`（例如 `refactor!:`）并列出新旧对应关系。

## 文档与写作

- 语言：除由 i18n 管理的面向用户文案（`locale/*.json`、带 `zh`/`en` 的审批提示等本地化结构）外，所有不直接面向用户的文本一律使用中文，包括工具描述与参数说明、实现描述、skill 的 `description` 等模型提示词、错误信息、工具结果中的 `note` / `notes`、注入会话的提示文案、日志与告警。字段名、枚举值、协议标记、命令、代码标识符与专有名词（如 `commissionId`、`in_progress`、Guild Server）保持原文；代码注释不在此约束内。
- `docs/` 保持中文；`README.md` 与 `README.zh-CN.md` 的术语和字段要保持同步。
- 术语表：commission、commissionClient/client、commissionAgent/agent、commissionSession、implementation、subagent、Guild Server。
- 文档中不要用“目标扩展”“目标注册表”“Hub”指代 implementation 或 Guild Server；需要表达目的地时再用“目标工作区 / 目标节点”。
- 每个模块文档的 `lib/...` 路径、函数名、字段名必须与代码一致；改名时全项目搜索并清理链接。
- 文档不记录临时验证目录或路径；一次性验证报告写进测试 checkout 的临时目录并删除，正式结论写入 `COMPATIBILITY.md` 或模块文档。

## 验证与发布

```bash
cd <repo>/0.0.x
npm ci
npm run check
npm run typecheck
npm test
```

- 类型约束由 TypeScript 在 `allowJs`/`checkJs` 模式下检查（`tsconfig.json`、`types/**/*.d.ts`、JSDoc 注解）。`npm run typecheck` 必须通过；它不产出构建产物，也不新增运行时依赖。测试仍是纯 `.mjs`，暂不纳入首轮类型检查图；共享的宿主与领域声明放在 `types/`。
- 改插件代码后在独立测试 checkout（`$DSH_TEST_CHECKOUT`，默认 `~/deepseek-harness-test`；见全局 skill `dsh-plugin-work-in-test-checkout`）的隔离 `DSH_HOME`、非生产 Web 端口启动实例验证；不要直接改生产 checkout 或生产 profile。
- 改动涉及插件热加载 / 热重载（HMR，例如 `lib/` 被 watch 后重载条目）时，必须先在 `$DSH_TEST_CHECKOUT` 的独立实例上验证热加载后插件仍能激活、工具仍注册；不要在运行中的生产服务（默认 3080）上直接触发热加载验证。热加载失败时先在测试 checkout 复现和修复，确认后再合回。
- 用真实宿主验证至少覆盖：插件激活、公开的 `GET /guild/v1/identity` 与 `/guild/v1/health`、签名 `GET /guild/v1/workspaces`。
- 验证通过并得到用户确认后，再由 `plugin_manager` 重新启用 `include:session-guild` 让当前服务加载新插件；不要重启生产服务进程。
- 每次验证的临时实例、端口、临时文件与辅助脚本目录在收尾时停止/删除。
- 当前 DSH 层仍需满足 `COMPATIBILITY.md` 记录的宿主版本约束；host 契约探测失败应降级而不是抛异常。
