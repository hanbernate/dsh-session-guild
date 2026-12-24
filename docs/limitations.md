# 限制

README 汇总了用户在生产环境依赖本插件前必须知道的限制；本页保留与版本无关的详细
限制。

## 委托状态

- 只有 commissionSession 调用 `guild_report`，委托才会变为终态 `completed`/`declined`；`ask`/`accepted` 只是轮内事件，不改变委托状态、不结算 job（空闲、等用户确认、
  等权限、turn 被暂停、turn 被中断、commissionSession 被归档，都不算完成）。
- commissionSession 做完了但没有回报，委托会一直是 `in_progress`。
- 投递失败会把 cache 记录置为 `failed`；重启后失败记录不会重建。commissionSession 执行过程
  中的报错不会反映到委托状态，需要 commissionSession 自己回报。
- **一轮只有一个终态回报。** 同一轮重复终态回报被拒绝；`ask`/`accepted` 是轮内事件（不结算，回答由
  `guild_append` 进行，不新开 round）。`guild_append` 在 `in_progress` 时只
  steering（不新开任务、轮次不变，同时回答待回答问题）；在 `completed` 时开下一轮并登记新的回报任务，所以
  下一个需要追踪的结果可以追加在同一会话里。`cancelled` / `failed` / `declined` 的委托
  不能追加（没有可继续的开放轮次，`guild_resume` 也不会选中它们），需要新开一条委托。
- 委托状态来自 Session log 的派生消息，进程内 cache 可重建。重启后没有东西会自动续跑；
  被 compaction 遮蔽的旧委托，以及改名前的 `dsh-workspace-guild@0.0.2` 之前写下的旧记录，无法重建。

## 回报载体

- 默认（`reportDelivery: "auto"`/`"job"`）回报不产生用户消息：它结算 commissionClient 会话的
  `guild-commission` 后台任务，结果由 `job_output` 一次性交出，`guild_collect` 可补读。
- 任务归属于 commissionClient 会话，因此：该会话必须存活才能登记任务；会话被释放或宿主重启会
  取消任务（回报改走 `guild_collect`）；任务计入该会话的后台任务并发上限（默认
  10 个，与 bash 后台任务共用）；有未结算任务时该会话不可归档（Host 的归档准入）。
- 插件代码经 HMR 热重载（`hmr.root` 指向本插件 `lib/`）会重建插件实例，但结算句柄
  （receiver map）放在应用根上下文中、跨插件实例共享：重载前登记的任务仍由重载后的
  新实例结算，完成通知也照常发出。只有旧版本遗留或来自其他应用根的记录找不到结算
  句柄时，回报才只会被记录、任务停在 `running`，形成**僵尸任务**——委托已
  `completed`、任务却仍 `running`：结算从未发生，因此完成通知也从未发出。
  识别：`guild_collect` 会在这种记录的 `notes` 里点名仍处 `running` 的任务；
  清理：commissionClient `job_kill` 该任务是安全的——结算只向 commissionClient 会话日志写 `job/settled`
  事件，不会改动决定 `completed` 的 `guild.commission` / `guild.report` 块（cancel 回调
  只写释放前实例自己的内存 cache，当前视图由会话消息重建），代价是给 commissionClient 会话发
  一条 killed 通知。不清理则该名额一直被占，直到 commissionClient 会话销毁时被自动取消。
- 任务结算时若模型没有 `job_output(wait)`，Host 会投递一条 notice 唤醒会话。这
  不是用户消息，但仍是一条 fold 起来的会话行；不想要唤醒可在 tool-jobs 配置
  `completionDelivery: "quiet"`，代价是会话只有下次输入时才知道结果。
- 宿主要提供 `jobs` 服务（`@deepseek-ai/dsh-jobs` + `@deepseek-ai/dsh-tool-jobs`）；
  缺失时 `auto` 退回旧的消息投递，`job` 会让发布失败。
- `reportDelivery: "prompt"` 保留旧行为：摘要是用户消息（`kind: 'user'`），除了
  `[guild report ...]` 标记外和用户自己输入的消息没有区别。

## 模型选择

- `guild_publish_commission` 的 `provider` / `model` / `reasoningEffort` 只作用于 commissionSession：
  优先 `agents.get(sessionId).model.select`，不改部署默认模型。
- 模型参数只适用于**本地委托**；远端 publish 会拒绝它们，固定使用目标节点的部署默认
  模型，wire 上不带 `selection`。
- 宿主没有 Agent 级选择时才退回 `sessionController.selectModel`；该调用会把新模型
  同时保存为部署默认模型，`notes` 里会写明。部署若不允许改默认模型，请不要在只支持
  这条路径的宿主上使用模型参数。
- 投递前会用 `sessionController.modelCatalog()`（或 `llm.resolveCallConfig`）确认路由
  可用；两者都没有的宿主无法预检，会记录"无法确认可用性"的 `notes` 后继续。
- 宿主既没有 `model.select` 也没有 `selectModel` 时，带模型的发布**直接失败**（错误带
  session id，需求不投递），不会静默跑默认模型。
- `reasoningEffort` 必须在该模型广告的 effort 列表里；模型不广告 reasoning 时不能
  指定 effort。

## 消息与可见性

- 回报文本刻意使用纯文本。`dsh-session:` URI 是会话引用：裸 id 会让接收 turn
  解析失败，规范化 URI 会让 commissionSession 的 surface 被反复注入 commissionClient 会话的后续 turn。
- 7 个工具在所有会话都出现，即使当前会话用不上，也会增加提示词
  成本；每个 `execute()` 内的归属检查会拒绝误用。

## 权限与审批

- commissionSession 默认只读。需要写文件的工作要等用户在 commissionSession 里切换权限。
- `defaultPermissionPreset` 和显式 `sandboxPermission` 参数只在创建时写入一次；插件
  不会监控或回滚之后的权限变更。
- 默认不弹确认卡，也没有按工作区的白名单。任何已注册工作区都可以作为目标，除非
  部署显式设置 `requireApproval: true`（仅本地实现；远端发布不弹插件确认卡，由模型按
  `guild-workflow` 与用户交互选定目标）。
- `requireApproval: true` 时，commissionClient 会话的审批策略为 `never` 会拒绝本地委托（无法弹
  卡）。请为该 profile 设置 `requireApproval: false`，或把会话切到 `ask`。
- 插件不会绕过沙箱或审批策略。它只写入初始权限，其余交给 Host。

## 归档与恢复

- 启动时不扫描、不唤醒、不重放。用户必须明确要求继续未完成的委托。
- 归档 commissionClient 会话会级联归档它的 commissionSession：插件订阅 `workspace/session-archived` 与
  `workspace/session-stop`，并用 `{ stopActivity: true }` 归档 commissionSession。
- `guild_resume` 用 `unarchiveSession` 取消归档并唤醒原会话；插件绝不会新建替代会话。
- `guild_append` 拒绝已归档的 commissionSession，并提示改用 `guild_resume`（带 `commissionIds`）。
- `guild_resume` 默认只恢复 `in_progress` 的委托；**显式传 `commissionIds` 时也接受
  `completed` 的委托**：只做归档恢复与唤醒（唤醒消息注明等待下一轮追加），不改状态、
  不开轮次、不登记回报任务。这打通了「completed + 归档 → append 开下一轮」的路径——
  append 要求先 resume，而 resume 此前只认未结轮次、未结轮次又只能由 append 打开，
  形成循环依赖。
- `guild_resume` 跳过已在执行的 commissionSession，避免排队重复的继续消息。
- 停止 commissionClient turn 不会停止 commissionSession。投递和回报使用不可取消信号；追加指令和继续操作
  使用工具调用自己的信号。

## 跨机委托

- **文件只传位置，接收方主动拉取。** 工具里只有文件引用 `{ name, bytes?, sha256?, location }`，
  `location` 只有一个 `{ protocol, extra? }`，不带字节；`artifacts` 只保存指向同一报告
  `files` 下标的 `{ file, description? }`。接收方按协议注册表拉取：内置协议包括
  本机 `local`、直连的接收方/发送方委托级 blob 与 Guild Server 服务端文件缓存；第三方可以注册自己的协议，
  一个位置的多备份由协议实现自己处理。限额只来自各自本机的 `receiver.maxFileBytes` /
  `maxFilesPerSet` / `maxFileSetBytes` 与 `fileTimeoutMs`：发送端预检、接收端再校验，
  拉取失败会作为 `notes`/错误出现，不会静默丢文件；本地客户端没有 `fileUploads` 时保留文件位置
  并降级为只读路径清单。直连 p2p 的委托级 blob 存储另有 `receiver.maxBlobBytesPerCommission`
  与全局 `receiver.maxBlobBytesTotal`（正整数，默认 8 GiB）配额。
- **一次发布一个实现。** `remote[]`/`guildServer[]` 可以有很多，但当前没有“广播给多个远端、谁先接受谁做”
  或竞价语义；这属于未来的公会服务。
- **直连需要网络可达。** commissionClient 只做出站 HTTP，因此 commissionClient 在 NAT 后没问题；远端在
  NAT 后且没有端口转发时，需要 VPN/Tailscale/`ssh -L` 或未来的服务中继。控制路由默认
  明文 HTTP；公网使用必须配 TLS 或反代。
- **接收端需要 `ctx.webServer` 或 `receiver.listen`。** `dsh web` 复用它的 HTTP 监听器；
  桌面版宿主自带的 web server 只在 loopback，必须配 `receiver.listen` 让插件新开一个固定
  LAN 端口；两者都没有的 headless/纯 `file://` 组合会记录不可用并禁用接收端。
- **commissionClient 需要 `sessionController`。** 没有 Session 服务的宿主不能发起或接收委托
  （发现仍可用）；shipped `headless` profile 默认不挂载该服务，因此不能作为 commissionClient。
  本机没有 `workspaceRegistry` 时，远端发布照常工作，本机发布会给出明确错误。
- **离线不自动判失败。** 链路断开期间委托保持 `in_progress` 并带“远端离线/重连中”
  的 `notes`；远端恢复后推送或对账才置为 completed。只有鉴权/协议/配置错误立即终态。
  如果用户希望主动放弃，`job_kill` 会尽力通知远端取消当前 turn；远端不可达时本地仍
  完成取消。
- **节点密钥是 1 私钥 + n 公钥，不是 per-pair。** 每个节点一个私钥（ed25519 或 rsa，
  由顶层 `auth` 决定），所有信任它的节点保存同一个公钥；私钥泄露时生成新 keypair 并在
  所有节点更新。per-pair 密钥未实现。
- **签名不加密正文。** 签名（Ed25519/RSA）只保证身份/完整性；委托正文、报告仍依赖
  TLS/VPN。端到端 payload 加密未实现。
- **时钟偏差 > 5 分钟会拒绝签名。** 需要 NTP；错误会指出 timestamp。
- **官方远程鉴权尚未接入。** 当前唯一实现是直接导出的 `SignedRequestAuth`（ed25519/rsa）；顶层
  `auth` 配其他值会明确报错并禁用远端功能。权限契约在 `lib/runtime/contracts.js` 的 `PermissionPolicy` 与 `contracts` 命名空间独立，
  接入官方实现时替换认证实现即可，不需要改工具或协议。
- **SSE 使用签名头。** 浏览器原生 `EventSource` 不能设置请求头，当前链路由 Node
  端发起；未来 Web 客户端需要服务端短期凭据或 WebSocket 载体。
- **公会服务、价格、能力评价未实现。** 插件只预留 `requirements/reward` 的扩展位置；
  中继、撮合、托管、评价属于服务侧，不在本包范围内。

## 宿主与部署

- 跨会话委托依赖 `sessionController` 与 `permissionPresets`；本机发布还需要
  `workspaceRegistry`。`permissionPresets` 是硬依赖；没有它插件不会挂载。缺少
  `sessionController` 时委托工具会明确报错（发现仍可用）；缺少本机
  `workspaceRegistry` 时远端发布照常，本机发布会报错。

## 数据与打包

- 委托文本与回报摘要没有插件层长度上限，长度由模型自行决定；宿主自身的工具输出
  策略仍会限制单次工具结果展示给模型的大小。
- 需求留在 commissionSession 日志里；摘要在 job 投递下留在 commissionSession 的 `guild_report` 工具结果
  里（prompt 投递下留在 commissionClient 会话的日志里）；委托元数据、`round`、`jobId` 与本地
  委托的 `selection`（放在 `extra` 中）来自 `guild_publish_commission` / `guild_append` 结果里的结构化
  `guild.commission` 块（经派生消息读取）。磁盘上只有两个受控本地存储：接收端的幂等账本与
  直连 p2p 的委托级 blob 存储（内容寻址、按 `commissionId` 归属、无 TTL、无插件清理，
  受 `receiver.maxBlobBytesPerCommission` 与 `receiver.maxBlobBytesTotal` 约束），
  都不承载委托状态。
- 插件不追加自定义 Session 事件。未标记的事件类型会让会话在重启后拒绝加载。
- 插件没有网络请求，只用 Node 内置模块。
- 禁用插件不会删除 commissionSession 或委托记录。commissionSession 是普通会话，会保留自己的状态；但
  插件禁用期间，公会的委托列表不可用。

## 范围

- 同工作区委托会开出与调用方并列的子会话，共用同一份 checkout：两边的修改互相可见，
  插件不做文件级冲突检测，并发改同一批文件时会互相覆盖。
- 只有已注册工作区可以作为目标；未知名字会报错并列出可用工作区。
- 一条记录对应一次委托，可以有多轮（`round`）。多个独立任务请创建多条委托；它们可以
  并发执行。
