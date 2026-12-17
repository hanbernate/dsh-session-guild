/**
 * Workspace guild: publish a commission in one DSH workspace to a fresh
 * ordinary Session that belongs to another workspace, keep it in a rebuildable
 * in-memory cache, and let the agent report back so the client can continue.
 *
 * This entry point owns the composition:
 * - `createHost` exposes the optional Cordis services lazily.
 * - `createRuntime` wires the shared helpers once per plugin instance.
 * - `lib/tools/*.js` holds the public entry tool definitions; each one dispatches
 *   through the implementation registry in `lib/contracts/`.
 * - `lib/shared/*` holds the dependencies those implementations share.
 * - `lib/tools/register.js` owns the tool set and its registration lifecycle.
 * - `lib/runtime/skills.js` owns the bundled skills (`guild-workflow`, `guild-remote`,
 *   `guild-receive`): they ship inside this package and are registered on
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
 *   cannot create a second Session, and a bounded, content-addressed blob cache
 *   (`$DSH_HOME/session-guild/blobs`) carries file bytes between the two
 *   requests a peer transfer needs. The Session's derived messages remain the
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

import { sessionState } from './lib/shared/compat.js'
import { normalizeConfig } from './lib/runtime/config.js'
import { createModels } from './lib/shared/models.js'
import { createPermissions } from './lib/runtime/permissions.js'
import { createRegistration, mountQuestTools } from './lib/tools/register.js'
import { createSessions } from './lib/shared/sessions.js'
import { mountGuildSkills } from './lib/runtime/skills.js'
import { createCommissionCache } from './lib/runtime/cache.js'
import { createEventBus } from './lib/runtime/bus.js'
import { createPeerInbox } from './lib/runtime/inbox.js'
import { loadOrCreateIdentity } from './lib/shared/keys.js'
import { defaultBlobDir, createBlobStore } from './lib/runtime/blobs.js'
import { P2PQuestLedger, defaultLedgerFile } from './lib/p2p/ledger.js'
import { createPeers } from './lib/runtime/peers.js'
import { directTarget } from './lib/p2p/routes.js'
import { guildServerTarget } from './lib/guild-server/client.js'
import { createAuthProvider } from './lib/runtime/auth.js'
import { createPermissionPolicy } from './lib/runtime/policy.js'
import { createRemoteControl, mountRemoteControl } from './lib/p2p/receiver.js'
import { createQuestJobs } from './lib/runtime/commission-jobs.js'
import { createListWorkspacesTool } from './lib/tools/list-workspaces.js'
import { createWorkspaces } from './lib/runtime/workspaces.js'
import { commitSignal } from './lib/shared/signals.js'
import { createImplementationRegistry, createImplementationService } from './lib/contracts/registry.js'
import { createFileProtocolContext, createImplementationContext } from './lib/contracts/context.js'
import { createFileProtocolRegistry } from './lib/contracts/file-protocols.js'
import { registerBuiltinFileProtocols } from './lib/contracts/file-builtins.js'
import { registerBuiltinImplementations } from './lib/contracts/builtins.js'

export const name = 'session-guild'

/**
 * `tools` and the DSH permission-presets service are required. The Session
 * services are injected separately before the commission tools mount.
 */
export const inject = ['tools', 'permissionPresets']

/**
 * Build the host facade shared by every tool and helper.
 *
 * Only `tools` is a hard dependency, so every other service is looked up at
 * call time. The host contract itself (catalog, directory, state, archive) is
 * provided by `lib/shared/compat.js`, which degrades instead of throwing when a
 * profile composes only some services.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 */
function createHost(ctx) {
  const logger = ctx.logger
  return {
    logger,
    registry: () => ctx.get('workspaceRegistry'),
    controller: () => ctx.get('sessionController'),
    presets: () => ctx.get('permissionPresets'),
    titles: () => ctx.get('sessionTitle'),
    approvals: () => ctx.get('approval'),
    workingDirectory: () => ctx.get('workingDirectory'),
    sandboxPolicy: () => ctx.get('sandboxPolicy'),
    webServer: () => ctx.get('webServer'),
    sessions: () => ctx.get('sessions'),
    agents: () => ctx.get('agents'),
    jobs: () => ctx.get('jobs'),
    llm: () => ctx.get('llm'),
    attachments: () => ctx.get('attachments'),
    fileUploads: () => ctx.get('fileUploads'),
    fs: () => ctx.get('fs'),
  }
}

/**
 * Wire the shared helpers once per plugin instance.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {import('./lib/runtime/config.js').DEFAULTS} settings - Normalized row config.
 */
function createRuntime(ctx, settings) {
  const host = createHost(ctx)
  const workspaces = createWorkspaces({ host })
  const sessions = createSessions({ host })
  const permissions = createPermissions({ settings, host })
  const models = createModels({ host })
  const cache = createCommissionCache()
  const bus = createEventBus()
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
      const key = loadOrCreateIdentity({
        file: receiver.privateKeyFile,
        algorithm: settings.auth,
        logger: host.logger,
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
      host.logger?.warn?.(`session-guild: 签名身份不可用，远端委托已停用：${String(error)}`)
    }
  }
  const peers = createPeers({ settings, workspaces, identity })
  // File storage. The receiver needs it to hold bytes a peer staged before a
  // commission is accepted; an initiating node needs it to pull guild-server
  // attachments (`commission.assigned.files` on the receiving side,
  // `commission.reported.files` on the initiating side). A direct publisher still
  // downloads report files to a temporary path.
  const blobs = receiver?.enabled === true || (settings.guildServer?.length ?? 0) > 0
    ? createBlobStore({
        root: receiver.blobDir ?? defaultBlobDir(),
        ttlMs: receiver.blobTtlMs,
        maxFileBytes: receiver.maxFileBytes,
        maxBytesPerNode: receiver.maxBlobBytesPerNode,
        logger: host.logger,
      })
    : undefined
  if (blobs !== undefined) {
    void blobs.prune()
    ctx.effect(() => {
      const timer = setInterval(() => { void blobs.prune() }, 60 * 60 * 1000)
      timer.unref?.()
      return () => clearInterval(timer)
    })
  }
  // Receiver-side pieces exist only when the receiver route is enabled; the
  // publisher side (`remote`/`guildServer`) works without them.
  const ledger = receiver?.enabled === true
    ? new P2PQuestLedger({
        file: receiver.ledgerFile ?? defaultLedgerFile(),
        ttlMs: receiver.ledgerTtlMs,
        logger: host.logger,
      })
    : undefined
  let auth
  if (receiver?.enabled === true) {
    try {
      auth = createAuthProvider(settings)
    } catch (error) {
      host.logger?.warn?.(`session-guild: 请求认证不可用，接收端路由保持禁用：${String(error)}`)
    }
  }
  const policy = receiver?.enabled === true
    ? createPermissionPolicy({
        catalog: () => permissions.presetCatalog(),
        defaultPermissionPreset: settings.defaultPermissionPreset,
      })
    : undefined
  // File locations are protocol-shaped from the start. The registry is
  // assembled before the peer link/receiver because both pull from it when a
  // commission or report arrives.
  const runtime = {
    settings,
    host,
    workspaces,
    sessions,
    permissions,
    models,
    cache,
    bus,
    peers,
    blobs,
    identity,
    ledger,
    auth,
    policy,
  }
  const fileProtocols = createFileProtocolRegistry({
    logger: host.logger,
    contextFactory: entry => createFileProtocolContext({ runtime, entry }),
  })
  runtime.fileProtocols = fileProtocols
  ctx.effect(() => registerBuiltinFileProtocols({ registry: fileProtocols, runtime }))
  // The receiving side of a guild-server commission uses the same session-creation
  // path as the direct receiver: the Guild Server pushes `commission.assigned` over the
  // outbound event link and this control applies it locally.
  const serverControl = receiver?.enabled === true && auth !== undefined && ledger !== undefined && policy !== undefined
    ? createRemoteControl({
        settings,
        host,
        workspaces,
        sessions,
        permissions,
        cache,
        ledger,
        auth,
        policy,
        bus,
        blobs,
        identity,
        fileProtocols,
      })
    : undefined
  const commissionJobs = createQuestJobs({
    host,
    settings,
    cache,
    // A cancelled direct commission asks the peer to stop its turn; the local
    // controller has no session with that id. A guild-server commission has no
    // cancel route in v1: the job is dropped locally and the remote turn is not
    // touched (a commission only ends with completed or declined).
    cancelRemote: record => {
      const peer = peers.peerOfRecord(record)
      if (peers.implementationOfPeer(peer) === 'server') return undefined
      const body = { commissionId: record.id, sessionId: record.commissionSessionId }
      return directTarget.cancel(peer, record.id, body, identity)
    },
  })
  const inbox = createPeerInbox({
    settings,
    peers,
    cache,
    commissionJobs,
    identity,
    host,
    serverControl,
    fileProtocols,
    statusOf: record => {
      const peer = peers.peerOfRecord(record)
      return peers.implementationOfPeer(peer) === 'server'
        ? guildServerTarget.status(peer, record, {}, identity)
        : directTarget.status(peer, record, {}, identity)
    },
    reconcileQuests: (peer, items) => peers.implementationOfPeer(peer) === 'server'
      ? guildServerTarget.reconcile(peer, items, identity)
      : directTarget.reconcile(peer, items, identity),
  })
  /** Observation only; it never changes commission state. */
  const observeCommissionSession = async sessionId => {
    const archived = workspaces.archivedIds().includes(sessionId)
    const state = await sessionState(host.controller(), sessionId, commitSignal())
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
  const settings = normalizeConfig(config)
  for (const section of ['configErrors', 'remoteErrors', 'guildServerErrors', 'receiverErrors']) {
    for (const message of settings[section] ?? []) ctx.logger?.warn?.(`session-guild: ${message}`)
  }
  const runtime = createRuntime(ctx, settings)
  // Implementations are registered before the tools mount. The public
  // service only exposes registration and metadata; dispatch stays internal.
  const implementations = createImplementationRegistry({
    logger: ctx.logger,
    contextFactory: entry => createImplementationContext({ runtime, entry }),
  })
  runtime.implementations = implementations
  const disposeBuiltins = registerBuiltinImplementations({ registry: implementations, runtime })
  ctx.effect(() => disposeBuiltins)
  const implementationService = createImplementationService(implementations, runtime.fileProtocols)
  if (typeof ctx.provide === 'function') {
    ctx.provide('sessionGuild', implementationService)
  } else {
    // Plain test/mock contexts may not implement Cordis provisioning.
    ctx.sessionGuild = implementationService
  }
  // Bundled guidance follows the plugin's own lifecycle: registering the
  // provider is enough, nothing is copied into a skills directory. A profile
  // without the skill registry keeps working (the mount only warns).
  mountGuildSkills(ctx)
  // `tools` is the plugin's only hard dependency; the Session-backed tools are
  // registered later, once `sessionController` is composed.
  const registration = createRegistration({ ctx, runtime })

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
      mountRemoteControl({ ctx, scope: ctx, runtime })
    } else if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], scope => mountRemoteControl({ ctx, scope, runtime }))
    } else {
      mountRemoteControl({ ctx, scope: ctx, runtime })
    }
  }

  // Discovery is always available. `guild_list_workspaces` is registered once
  // at apply time; the Session-backed tools are registered by the mount below.
  ctx.effect(() => {
    const dispose = ctx.tools.register(createListWorkspacesTool(runtime))
    return () => dispose()
  })

  // The commission tools need the Session services. Waiting for them here keeps a
  // slow service from being probed before it is composed.
  // Only the Session controller is required to mount the commission tools: a
  // headless/remote-only publisher may compose no local workspace registry, and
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
