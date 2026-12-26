/**
 * Workspace guild: publish a commission in one DSH workspace to a fresh
 * ordinary Session that belongs to another workspace, keep it in a rebuildable
 * in-memory cache, and let the agent report back so the client can continue.
 *
 * This entry point owns the composition:
 * - `createRuntime` wires the shared helpers once per plugin instance.
 * - `lib/tools/*.js` holds the public entry tool definitions; each one dispatches
 *   through the implementation registry in `lib/contracts/`.
 * - `lib/shared/*` holds the dependencies those implementations share.
 * - `lib/tools/register.js` owns the tool set and its registration lifecycle.
 * - `lib/runtime/skills.js` owns the bundled skills (`guild-workflow`, `guild-p2p`,
 *   `guild-server`, `guild-receive`): they ship inside this package and are registered on
 *   `ctx.skills` at apply time, so installing the plugin installs the guidance
 *   and disabling it removes the guidance again.
 * - `lib/shared/models.js` owns per-commission model selection (Agent-level first, the
 *   deployment-default-rewriting `selectModel` only as a reported fallback).
 * - `lib/contracts/` owns implementation registration, dispatch lookup and the public
 *   `sessionGuild` service; `local`, `p2p` and `server` are the three
 *   bundled extensions registered there.
 * - `lib/p2p/*` is the direct plugin↔plugin implementation (routes, ledger,
 *   receiver); `lib/guild-server/*` is the guild-api implementation; HTTP/SSE
 *   transport, push inbox and auth/policy live in `lib/runtime/*`.
 * - `lib/tools/register.js` owns the tool set and the mount/event subscriptions.
 *
 * State model (see docs/architecture.md):
 * - The plugin persists no commission state, with two exceptions: a receiver keeps a
 *   tiny `commissionId -> sessionId` idempotency ledger so a retried remote publish
 *   cannot create a second Session, and a direct p2p node keeps a durable,
 *   commission-scoped content-addressed blob store
 *   (`$DSH_HOME/session-guild/blobs/<commissionId>/<sha256>`) for file bytes that
 *   must survive between the two requests a peer transfer needs. The Session's derived messages remain the
 *   source of truth: the `guild_publish_commission` / `guild_append` results
 *   carry structured `guild.commission` blocks (with `implementation`, `round`, `jobId`, `delivery`,
 *   and `selection` when a local commission named a model), `guild_report` carries a
 *   `guild.report` block with the round and summary, and only a legacy
 *   `prompt`-delivered report is also a `report:<commissionId>` (or `:r<n>`) user
 *   message. Rebuild folds these blocks in message order.
 * - `lib/runtime/cache.js` keeps the records in memory and rebuilds them on demand
 *   after a restart from `Session.deriveMessages()` — no log scan.
 * - Commission status is independent of the agent Session's state: `in_progress`
 *   until the agent's model calls `guild_report`, even when it is
 *   idle, waiting for permission, interrupted, or archived.
 * - Nothing resumes on startup. `guild_resume` restores an archived agent
 *   with `unarchiveSession` (never a new Session) and wakes it.
 *
 * The plugin is dependency free (Node builtins only). It touches host services
 * through soft lookups so a deployment that composes only some of them still
 * loads: `workspaceRegistry`, `sessionController`,
 * `permissionPresets`, `sessionTitle`, `approval`, `workingDirectory`,
 * `sandboxPolicy`, `sessions`, `agents`, `jobs`, `llm`.
 *
 * The host contract (permission catalog, working directory, live state, archive
 * restore, archive events) lives in `./lib/shared/compat.js`; the runtime and
 * tools call those helpers directly.
 *
 * @module dsh-session-guild
 */

import { compat } from './lib/shared/compat.js'
import { config as runtimeConfig } from './lib/runtime/config.js'
import { models as runtimeModels } from './lib/shared/models.js'
import { permissions as runtimePermissions } from './lib/runtime/permissions.js'
import { register } from './lib/tools/register.js'
import { lifecycle as localLifecycle } from './lib/local/lifecycle.js'
import { sessions as runtimeSessions } from './lib/shared/sessions.js'
import { skills } from './lib/runtime/skills.js'
import { cache as runtimeCache } from './lib/runtime/cache.js'
import { inbox as runtimeInbox } from './lib/runtime/inbox.js'
import { keys } from './lib/shared/keys.js'
import { blobs as p2pBlobs } from './lib/p2p/blobs.js'
import { P2PCommissionLedger, ledger as p2pLedger } from './lib/p2p/ledger.js'
import { SignedRequestAuth } from './lib/runtime/auth.js'
import { policy as runtimePolicy } from './lib/runtime/policy.js'
import { receiver as runtimeReceiver } from './lib/p2p/receiver.js'
import { commissionJobs as runtimeCommissionJobs } from './lib/runtime/commission-jobs.js'
import { workspaces as runtimeWorkspaces } from './lib/runtime/workspaces.js'
import { signals } from './lib/shared/signals.js'
import { registry } from './lib/contracts/registry.js'
import { nodes as nodeDirectory } from './lib/contracts/nodes.js'
import { implementationContext, fileProtocolContext } from './lib/contracts/context.js'
import { fileProtocols as runtimeFileProtocols } from './lib/contracts/file-protocols.js'
import { fileBuiltins } from './lib/contracts/file-builtins.js'
import { builtins } from './lib/contracts/builtins.js'

/** @typedef {import('./types/domain.js').GuildRuntime} GuildRuntime */
/** @typedef {import('./types/domain.js').ImplementationRegistry} ImplementationRegistry */
/** @typedef {import('./types/domain.js').NormalizedConfig} NormalizedConfig */

/**
 * Composition-root runtime after the dynamic wiring in `createRuntime`.
 * @typedef {GuildRuntime & {
 *   inbox?: ReturnType<typeof import('./lib/runtime/inbox.js').inbox.createPeerInbox>
 * }} Runtime
 */

/** @type {readonly ('configErrors' | 'remoteErrors' | 'guildServerErrors' | 'receiverErrors')[]} */
const ERROR_SECTIONS = Object.freeze(['configErrors', 'remoteErrors', 'guildServerErrors', 'receiverErrors'])

/** Application-root slot holding live report-job settlement handles across HMR reloads. */
const RECEIVERS = Symbol.for('dsh-session-guild.receivers')

/** Cordis exposes the application root through this symbol; test contexts fall back to themselves. */
const ROOT = Symbol.for('cordis.root')

/**
 * Resolve the application root scope, which outlives every plugin instance.
 * @param {any} ctx - plugin context.
 * @returns {any}
 */
function rootScopeOf(ctx) {
  try {
    return ctx?.[ROOT] ?? ctx
  } catch {
    return ctx
  }
}

/**
 * The commissionId → settlement-handle map shared by every plugin instance
 * under one application root. Keeping it on the root lets an HMR reload's new
 * instance settle a job its predecessor registered.
 * @param {any} ctx - plugin context.
 * @returns {Map<string, any>}
 */
function reportReceiversOf(ctx) {
  const scope = rootScopeOf(ctx)
  if (scope === null || (typeof scope !== 'object' && typeof scope !== 'function')) return new Map()
  const existing = scope[RECEIVERS]
  if (existing !== undefined) return existing
  const created = new Map()
  scope[RECEIVERS] = created
  return created
}

export const name = 'session-guild'

/**
 * `tools` and the DSH permission-presets service are required. The Session
 * services are probed at execute time, so the plugin still loads without them.
 */
export const inject = ['tools', 'permissionPresets']

/**
 * Wire the shared helpers once per plugin instance.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {NormalizedConfig} settings - Normalized row config.
 * @returns {Runtime}
 */
function createRuntime(ctx, settings) {
  const logger = ctx.logger
  const workspaceRegistry = ctx.get('workspaceRegistry')
  const sessionController = ctx.get('sessionController')
  const permissionPresets = ctx.get('permissionPresets')
  const approval = ctx.get('approval')
  const workingDirectory = ctx.get('workingDirectory')
  const sandboxPolicy = ctx.get('sandboxPolicy')
  const sessionTitle = ctx.get('sessionTitle')
  const sessionsService = ctx.get('sessions')
  const agents = ctx.get('agents')
  const jobs = ctx.get('jobs')
  const llm = ctx.get('llm')
  const attachments = ctx.get('attachments')
  const fileUploads = ctx.get('fileUploads')
  const fs = ctx.get('fs')
  const webServer = ctx.get('webServer')
  const workspaces = runtimeWorkspaces.createWorkspaces({ registry: workspaceRegistry, workingDirectory })
  const sessions = runtimeSessions.createSessions({ sessions: sessionsService, agents, sessionTitle })
  const permissions = runtimePermissions.createPermissions({
    settings,
    permissionPresets,
    approval,
    sandboxPolicy,
    logger,
  })
  const models = runtimeModels.createModels({
    controller: sessionController,
    llm,
    agents,
    logger,
  })
  const cache = runtimeCache.createCommissionCache()
  const receiver = settings.receiver
  // Outbound identity: one private key (Ed25519 or RSA per the top-level
  // `auth`). The key is loaded even when the receiver route is off, because
  // this node may still call implementations.
  let identity
  // No key is created on a profile that uses neither side of the remote link,
  // nor on one whose `auth` failed validation (settings.auth === null): an
  // unusable algorithm must disable remote features, not fall back quietly.
  const hasTargets = (settings.remote?.length ?? 0) + (settings.guildServer?.length ?? 0) > 0
  if ((receiver?.enabled === true || hasTargets) && settings.auth !== null) {
    try {
      const key = keys.loadOrCreateIdentity({
        file: receiver.privateKeyFile,
        algorithm: settings.auth,
        logger,
      })
      identity = {
        algorithm: key.algorithm,
        nodeId: receiver.nodeId,
        privateKey: key.privateKey,
        publicKey: key.publicKey,
        publicKeyBase64: key.publicKeyBase64,
        fingerprint: key.fingerprint,
      }
    } catch (error) {
      logger?.warn?.(`session-guild: 签名身份不可用，远端委托已停用：${String(error)}`)
    }
  }
  // Direct-p2p file storage only. The receiver holds bytes a direct peer staged
  // before the commission is accepted, and an agent keeps report files for the
  // initiating peer to fetch. Local commissions need no store, and Guild Server
  // attachments stay in the server's cache (the node streams them to a temp file
  // while staging). Files are commission-scoped and never expire in the plugin.
  const p2pInbound = receiver?.enabled === true && (receiver.trustedNodes?.length ?? 0) > 0
  const blobs = p2pInbound
    ? p2pBlobs.createBlobStore({
        root: receiver.blobDir ?? p2pBlobs.defaultBlobDir(),
        maxFileBytes: receiver.maxFileBytes,
        maxBytesPerCommission: receiver.maxBlobBytesPerCommission,
        maxTotalBytes: receiver.maxBlobBytesTotal,
        logger,
      })
    : undefined
  // Receiver-side pieces exist only when the receiver route is enabled; the
  // publisher side (`remote`/`guildServer`) works without them.
  const ledger = receiver?.enabled === true
    ? new P2PCommissionLedger({
        file: receiver.ledgerFile ?? p2pLedger.defaultLedgerFile(),
        ttlMs: receiver.ledgerTtlMs,
        logger,
      })
    : undefined
  let auth
  if (receiver?.enabled === true) {
    try {
      auth = new SignedRequestAuth({
        nodes: /** @type {Array<{ id: string, name: string, publicKey?: string, publicKeyFile?: string }>} */ (
          receiver.trustedNodes ?? []
        ),
      })
    } catch (error) {
      logger?.warn?.(`session-guild: 请求认证不可用，接收端路由保持禁用：${String(error)}`)
    }
  }
  const policy = receiver?.enabled === true
    ? runtimePolicy.createPermissionPolicy({
        catalog: () => permissions.presetCatalog(),
        defaultPermissionPreset: settings.defaultPermissionPreset,
      })
    : undefined
  // File locations are protocol-shaped from the start. The registry is
  // assembled before the peer link/receiver because both pull from it when a
  // commission or report arrives.
  /** @type {Runtime} */
  const runtime = {
    settings,
    logger,
    workspaceRegistry,
    sessionController,
    approval,
    workingDirectory,
    jobs,
    attachments,
    fileUploads,
    fs,
    webServer,
    workspaces,
    sessions,
    permissions,
    models,
    cache,
    blobs,
    identity,
    ledger,
    auth,
    policy,
  }
  const nodes = nodeDirectory.createNodeDirectory({ runtime })
  const fileProtocols = runtimeFileProtocols.createFileProtocolRegistry({
    logger,
    contextFactory: entry => fileProtocolContext.createFileProtocolContext({ runtime, entry }),
  })
  runtime.fileProtocols = fileProtocols
  ctx.effect(() => fileBuiltins.registerBuiltinFileProtocols({ registry: fileProtocols, runtime }))
  // The receiving side of a guild-server commission uses the same session-creation
  // path as the direct receiver: the Guild Server pushes `commission.assigned` over the
  // outbound event link and this control applies it locally.
  const serverControl = receiver?.enabled === true && auth !== undefined && ledger !== undefined && policy !== undefined
    ? runtimeReceiver.createRemoteControl(
        /** @type {Parameters<typeof runtimeReceiver.createRemoteControl>[0]} */ (
          /** @type {unknown} */ ({
            settings,
            logger,
            controller: sessionController,
            registry: workspaceRegistry,
            fileUploads,
            attachments,
            fs,
            webServer,
            workspaces,
            sessions,
            permissions,
            cache,
            ledger,
            auth,
            policy,
            blobs,
            identity,
            fileProtocols,
          })
        ),
      )
    : undefined
  const commissionJobs = runtimeCommissionJobs.createCommissionJobs({
    jobs,
    controller: sessionController,
    logger,
    settings,
    cache,
    receivers: reportReceiversOf(ctx),
  })
  const inbox = runtimeInbox.createPeerInbox({
    logger,
    controller: sessionController,
    fileUploads,
    attachments,
    fs,
    settings,
    nodes,
    cache,
    commissionJobs,
    fileProtocols,
  })
  /**
   * Observation only; it never changes commission state.
   * @param {string} sessionId
   * @returns {Promise<{ archived: boolean, running: boolean, active: boolean, live: boolean }>}
   */
  const observeCommissionSession = async sessionId => {
    const archived = workspaces.archivedIds().includes(sessionId)
    const state = await compat.sessionState(sessionController, sessionId, signals.commitSignal())
    const live = await sessions.liveSession(sessionId)
    return { archived, running: state?.running === true, active: state?.active === true, live: live !== undefined }
  }

  runtime.commissionJobs = commissionJobs
  runtime.inbox = inbox
  runtime.serverControl = serverControl
  runtime.observeCommissionSession = observeCommissionSession
  return runtime
}

/**
 * Register the guild tools for the lifetime of the plugin.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {Record<string, unknown>} [config] - Raw row config (no schema is declared).
 */
export function apply(ctx, config = {}) {
  const settings = runtimeConfig.normalizeConfig(runtimeConfig.prepareNodeIdentity(config, ctx.logger))
  for (const section of ERROR_SECTIONS) {
    for (const message of settings[section] ?? []) ctx.logger?.warn?.(`session-guild: ${message}`)
  }
  const runtime = createRuntime(ctx, settings)
  // Implementations are registered before the tools mount. The public
  // service only exposes registration and metadata; dispatch stays internal.
  const implementations = registry.createImplementationRegistry({
    logger: ctx.logger,
    contextFactory: entry => implementationContext.createImplementationContext({
      runtime: /** @type {import('./lib/contracts/context.js').ContextRuntime} */ (runtime),
      entry,
    }),
  })
  runtime.implementations = implementations
  const disposeBuiltins = builtins.registerBuiltinImplementations({ registry: implementations, runtime })
  ctx.effect(() => disposeBuiltins)
  const implementationService = registry.createImplementationService(implementations, runtime.fileProtocols)
  if (typeof ctx.provide === 'function') {
    ctx.provide('sessionGuild', implementationService)
  } else {
    // Plain test/mock contexts may not implement Cordis provisioning.
    ctx.sessionGuild = implementationService
  }
  // Bundled guidance follows the plugin's own lifecycle: registering the
  // provider is enough, nothing is copied into a skills directory. A profile
  // without the skill registry keeps working (the mount only warns).
  skills.mountGuildSkills(ctx)
  // `tools` is the plugin's only hard dependency; the Guild tools are
  // registered below for the lifetime of the plugin.
  const registration = register.createRegistration({ ctx, runtime })

  // The peer event links run for the plugin's lifetime. They are what turns a
  // reported commission into a job settlement without polling.
  ctx.effect(() => {
    runtime.inbox.start()
    return () => runtime.inbox.close()
  })

  // Receiver side. A configured `receiver.listen` always opens its own port
  // (desktop hosts expose only a loopback web server); otherwise the route is
  // registered on the host web server. `webServer` stays optional, so the
  // plugin never hard-depends on it.
  if (runtime.settings.receiver?.enabled === true) {
    if (runtime.settings.receiver.listen !== undefined) {
      runtimeReceiver.mountRemoteControl({ ctx, scope: ctx, runtime })
    } else if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], scope => runtimeReceiver.mountRemoteControl({ ctx, scope, runtime }))
    } else {
      runtimeReceiver.mountRemoteControl({ ctx, scope: ctx, runtime })
    }
  }

  // Registration needs only the implementation registry. Each tool resolves the
  // Session services it needs at execute time, so a profile without
  // `sessionController` still gets the full tool set: discovery works, while the
  // commission tools report the missing service with their own message.
  register.mountCommissionTools({ ctx, scope: ctx, runtime, registration })
  localLifecycle.mountLocalLifecycle({ ctx, scope: ctx, runtime })
}
