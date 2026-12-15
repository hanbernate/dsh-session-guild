/**
 * Workspace guild: publish a quest in one DSH workspace to a fresh
 * ordinary Session that belongs to another workspace, keep it in a rebuildable
 * in-memory cache, and let the contractor report back so the client can continue.
 *
 * This entry point owns the composition:
 * - `createHost` exposes the optional Cordis services lazily.
 * - `createRuntime` wires the shared helpers once per plugin instance.
 * - `lib/register.js` owns the tool set and its registration lifecycle.
 * - `lib/tools/*.js` holds one tool per file.
 * - `lib/models.js` owns per-quest model selection (Agent-level first, the
 *   deployment-default-rewriting `selectModel` only as a reported fallback).
 * - `lib/remote/*` owns cross-machine quests: the initiator's peer registry,
 *   HTTP/SSE transport and push inbox, and the receiver's authenticated control
 *   route. Auth and permission decisions are separate contracts in
 *   `lib/remote/contracts.js`.
 * - `lib/register.js` owns the tool set and the mount/event subscriptions.
 *
 * State model (see docs/architecture.md):
 * - The plugin persists no quest state, with one exception: a receiver keeps a
 *   tiny `questId -> sessionId` idempotency ledger so a retried remote publish
 *   cannot create a second Session. The Session's derived messages remain the
 *   source of truth: the `guild_publish_quest` / `guild_append` results
 *   carry structured `guild.quest` blocks (with `round`, `jobId`, `delivery`,
 *   `mode`, and `selection` when a model was named), `guild_report` carries a
 *   `guild.report` block with the round and summary, and only a legacy
 *   `prompt`-delivered report is also a `report:<questId>` (or `:r<n>`) user
 *   message. Rebuild folds these blocks in message order.
 * - `lib/cache.js` keeps the records in memory and rebuilds them on demand
 *   after a restart from `Session.deriveMessages()` — no log scan.
 * - Quest status is independent of the contractor Session's state: `in_progress`
 *   until the contractor's model calls `guild_report`, even when it is
 *   idle, waiting for permission, interrupted, or archived.
 * - Nothing resumes on startup. `guild_resume` restores an archived contractor
 *   with `unarchiveSession` (never a new Session) and wakes it.
 *
 * The plugin is dependency free (Node builtins only). It touches host services
 * through soft lookups so a deployment that composes only some of them still
 * loads: `workspaceRegistry`, `sessionController`,
 * `permissionPresets`, `sessionTitle`, `approval`, `workingDirectory`,
 * `sandboxPolicy`, `sessions`, `agents`, `jobs`, `llm`.
 *
 * Every rc-generation difference (permission catalog shape, working directory,
 * live state, archive restore, archive events, per-step tool visibility) lives
 * in `./lib/compat.js`; the runtime and tools only call the selected adapter.
 *
 * @module dsh-session-guild
 */

import { detectCapabilities, selectAdapter } from './lib/compat.js'
import { normalizeConfig } from './lib/config.js'
import { createModels } from './lib/models.js'
import { createPermissions } from './lib/permissions.js'
import { createRegistration, mountQuestTools } from './lib/register.js'
import { createSessions } from './lib/sessions.js'
import { createQuestCache } from './lib/cache.js'
import { createEventBus } from './lib/remote/bus.js'
import { createPeerInbox } from './lib/remote/inbox.js'
import { loadOrCreateIdentity } from './lib/remote/keys.js'
import { RemoteQuestLedger, defaultLedgerFile } from './lib/remote/ledger.js'
import { createPeers } from './lib/remote/peers.js'
import { createAuthProvider } from './lib/remote/auth.js'
import { createPermissionPolicy } from './lib/remote/policy.js'
import { mountRemoteControl } from './lib/remote/server.js'
import { createQuestJobs } from './lib/quest-jobs.js'
import { createListWorkspacesTool } from './lib/tools/list-workspaces.js'
import { createWorkspaces } from './lib/workspaces.js'
import { commitSignal } from './lib/signals.js'

export const name = 'session-guild'

/**
 * `tools` and the DSH permission-presets service are required. The Session
 * services are injected separately before the quest tools mount.
 */
export const inject = ['tools', 'permissionPresets']

/**
 * Build the host facade shared by every tool and helper.
 *
 * Only `tools` is a hard dependency, so every other service is looked up at
 * call time. Adapter selection is deferred until `sessionController` is
 * mounted; until then `adapter()` keeps probing and returns the degraded
 * read-only adapter without pinning the plugin to it.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 */
function createHost(ctx) {
  /** Selected once the Session services are live. */
  let adapter

  return {
    ctx,

    /**
     * The selected adapter. Retries selection until `sessionController` is
     * mounted; the read-only fallback is never cached, so a late mount can
     * still upgrade the plugin.
     */
    adapter() {
      if (adapter !== undefined) return adapter
      const selected = selectAdapter(detectCapabilities(ctx))
      if (selected.available) adapter = selected
      return selected
    },

    /** Pin the adapter chosen by the lifecycle mount. */
    pin(selected) {
      adapter = selected
    },

    registry: () => ctx.get('workspaceRegistry'),
    controller: () => ctx.get('sessionController'),
    presets: () => ctx.get('permissionPresets'),
    titles: () => ctx.get('sessionTitle'),
    approvals: () => ctx.get('approval'),
    workingDirectory: () => ctx.get('workingDirectory'),
    sandboxPolicy: () => ctx.get('sandboxPolicy'),
    sessions: () => ctx.get('sessions'),
    agents: () => ctx.get('agents'),
    jobs: () => ctx.get('jobs'),
    llm: () => ctx.get('llm'),
  }
}

/**
 * Wire the shared helpers once per plugin instance.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {import('./lib/config.js').DEFAULTS} settings - Normalized row config.
 */
function createRuntime(ctx, settings) {
  const host = createHost(ctx)
  const workspaces = createWorkspaces({ host })
  const sessions = createSessions({ host })
  const permissions = createPermissions({ ctx, settings, host })
  const models = createModels({ host, ctx })
  const cache = createQuestCache()
  const bus = createEventBus()
  const control = settings.control
  // Outbound identity: one private key for ed25519, or the local token for the
  // static fallback. The key is loaded even when the receiver route is off,
  // because this node may still call peers.
  let identity
  if (control?.auth === 'ed25519') {
    try {
      const key = loadOrCreateIdentity({ file: control.privateKeyFile, logger: ctx.logger })
      identity = {
        mode: 'ed25519',
        nodeId: control.nodeId,
        privateKey: key.privateKey,
        publicKey: key.publicKey,
        publicKeyBase64: key.publicKeyBase64,
        fingerprint: key.fingerprint,
      }
    } catch (error) {
      ctx.logger?.warn?.(`session-guild: Ed25519 identity is unavailable; remote quests are disabled: ${String(error)}`)
    }
  } else if (control !== undefined) {
    identity = { mode: 'static', nodeId: control.nodeId, token: control.token }
  }
  const peers = createPeers({ settings, workspaces, identity })
  // Receiver-side pieces exist only when the control route is enabled; the
  // initiator side (`peers`) works without them.
  const ledger = control?.enabled === true
    ? new RemoteQuestLedger({
        file: control.ledgerFile ?? defaultLedgerFile(),
        ttlMs: control.ledgerTtlMs,
        logger: ctx.logger,
      })
    : undefined
  let auth
  if (control?.enabled === true) {
    try {
      auth = createAuthProvider(control)
    } catch (error) {
      ctx.logger?.warn?.(`session-guild: control auth is unavailable; the receiver route stays disabled: ${String(error)}`)
    }
  }
  const policy = control?.enabled === true
    ? createPermissionPolicy({
        catalog: () => permissions.presetCatalog(),
        defaultPermissionPreset: settings.defaultPermissionPreset,
        control,
      })
    : undefined
  const questJobs = createQuestJobs({
    ctx,
    host,
    settings,
    cache,
    // A cancelled remote quest must ask the peer to stop its turn; the local
    // controller has no session with that id.
    cancelRemote: record => {
      const peer = peers.peerOfRecord(record)
      return peers.cancel(peer, { questId: record.id, sessionId: record.contractorSessionId })
    },
  })
  const inbox = createPeerInbox({ ctx, settings, peers, cache, questJobs, identity })
  /** Observation only; it never changes quest state. */
  const observeContractor = async sessionId => {
    const archived = workspaces.archivedIds().includes(sessionId)
    const state = await host.adapter().state(host.controller(), sessionId, commitSignal())
    const live = await sessions.liveSession(sessionId)
    return { archived, running: state?.running === true, active: state?.active === true, live: live !== undefined }
  }

  return {
    // Cordis 插件上下文本身，供需要原始 ctx 的挂载/注入逻辑使用。
    ctx,
    // 归一化后的插件配置（默认值 + 校验 + 错误列表），各组件据此调整行为。
    settings,
    // 宿主门面：懒加载可选 Cordis 服务并按能力选择代际适配器，工具不直接访问 ctx.get。
    host,
    // 工作区辅助：发现工作区、匹配目标、解析当前目录与归档 id。
    workspaces,
    // 会话辅助：查找 live 会话、等待会话就绪、读写/生成会话标题。
    sessions,
    // 权限辅助：依赖 permissionPresets，提供权限目录、解析、写入与审批确认。
    permissions,
    // 模型选择辅助：发布时预检模型可用性、只作用于目标会话的选择与降级路径。
    models,
    // 内存委托 cache：按需从 Session.deriveMessages() 的结构化块重建，不持久化。
    cache,
    // 后台任务桥：登记/结算 guild-quest 任务，并把结算句柄放在应用根上下文以承受 HMR。
    questJobs,
    // 发起端 peer 注册表：发现合并、目标解析，以及远程发布/状态/追加/恢复/取消。
    peers,
    // 跨机收件箱：维护每个 peer 的常驻 SSE、重连、事件应用与对账。
    inbox,
    // 本机出站身份：Ed25519 私钥/公钥指纹，或静态 token 回退；仅发起端也需要的身份信息。
    identity,
    // 接收端幂等账本（questId → sessionId，磁盘持久化）；接收端未启用时为 undefined。
    ledger,
    // 接收端鉴权提供者（验证入站签名/token）；接收端未启用或无有效配置时为 undefined。
    auth,
    // 接收端权限策略：远端目录、默认权限、上限与 workspace 白名单；接收端未启用时为 undefined。
    policy,
    // 报告事件总线：把 guild_report 推送给本机 SSE 订阅者（跨机回报）。
    bus,
    // 只读观测函数：汇总受托会话的归档/运行/活跃/live 状态，不改变委托状态。
    observeContractor,
  }
}

/**
 * Register the guild tools for the lifetime of the plugin.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {Record<string, unknown>} [config] - Raw row config (no schema is declared).
 */
export function apply(ctx, config = {}) {
  const settings = normalizeConfig(config)
  for (const message of settings.peersErrors ?? []) ctx.logger?.warn?.(`session-guild: ${message}`)
  for (const message of settings.controlErrors ?? []) ctx.logger?.warn?.(`session-guild: ${message}`)
  const runtime = createRuntime(ctx, settings)
  // `tools` is the plugin's only hard dependency; per-step visibility is a
  // property of the tools service alone (0.2.2-rc.1+), so it can be decided
  // before the optional Session services mount.
  const perStepVisibility = detectCapabilities(ctx).toolWhen
  const registration = createRegistration({ ctx, runtime, perStepVisibility })

  // The peer event links run for the plugin's lifetime. They are what turns a
  // reported quest into a job settlement without polling.
  ctx.effect(() => {
    runtime.inbox.start()
    return () => runtime.inbox.close()
  })

  // Receiver side. A configured `control.listen` always opens its own port
  // (desktop hosts expose only a loopback web server); otherwise the route is
  // registered on the host web server. `webServer` stays optional, so the
  // plugin never hard-depends on it.
  if (runtime.settings.control?.enabled === true) {
    if (runtime.settings.control.listen !== undefined) {
      mountRemoteControl({ ctx, scope: ctx, runtime })
    } else if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], scope => mountRemoteControl({ ctx, scope, runtime }))
    } else {
      mountRemoteControl({ ctx, scope: ctx, runtime })
    }
  }

  // Discovery is always available, including on hosts older than 0.1.2.
  // `guild_list_workspaces` is registered once at apply time; the Session-backed
  // tools are registered by the registration mount below.
  ctx.effect(() => {
    const dispose = ctx.tools.register(createListWorkspacesTool(runtime))
    return () => dispose()
  })

  // The quest tools need the Session services. Waiting for them here (rather
  // than selecting an adapter during apply) keeps a slow service from pinning
  // the plugin to the read-only fallback, and leaves < 0.1.2 with discovery.
  // Only the Session controller is required to mount the quest tools: a
  // headless/remote-only initiator may compose no local workspace registry, and
  // remote publishing must still work. A local publish then fails inside its
  // own `workspaceRegistry is not mounted` message, which is the truthful
  // degradation.
  const dependencies = ['sessionController']
  if (typeof ctx.inject === 'function') {
    ctx.inject(dependencies, scope => mountQuestTools({
      ctx,
      scope,
      runtime,
      registration,
    }))
  } else {
    mountQuestTools({ ctx, scope: ctx, runtime, registration })
  }
}
