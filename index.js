/**
 * Workspace guild: publish a quest in one DSH workspace to a fresh
 * ordinary Session that belongs to another workspace, keep it in a rebuildable
 * in-memory cache, and let the contractor report back so the client can continue.
 *
 * This entry point owns the composition:
 * - `createHost` exposes the optional Cordis services lazily.
 * - `createRuntime` wires the shared helpers once per plugin instance.
 * - `lib/tools/*.js` holds the public entry tool definitions; each one dispatches
 *   to `lib/local`, `lib/remote` or `lib/guild-server` by target kind.
 * - `lib/shared/*` holds the dependencies those implementations share.
 * - `lib/tools/register.js` owns the tool set and its registration lifecycle.
 * - `lib/shared/skills.js` owns the bundled skills (`guild-workflow`, `guild-remote`,
 *   `guild-receive`): they ship inside this package and are registered on
 *   `ctx.skills` at apply time, so installing the plugin installs the guidance
 *   and disabling it removes the guidance again.
 * - `lib/shared/models.js` owns per-quest model selection (Agent-level first, the
 *   deployment-default-rewriting `selectModel` only as a reported fallback).
 * - `lib/remote/*` is the direct plugin↔plugin target (routes, ledger,
 *   receiver); `lib/guild-server/*` is the guild-api target; the target
 *   registry, HTTP/SSE transport, push inbox and auth/policy live in
 *   `lib/shared/*`.
 * - `lib/tools/register.js` owns the tool set and the mount/event subscriptions.
 *
 * State model (see docs/architecture.md):
 * - The plugin persists no quest state, with two exceptions: a receiver keeps a
 *   tiny `questId -> sessionId` idempotency ledger so a retried remote publish
 *   cannot create a second Session, and a bounded, content-addressed blob cache
 *   (`$DSH_HOME/session-guild/blobs`) carries file bytes between the two
 *   requests a peer transfer needs. The Session's derived messages remain the
 *   source of truth: the `guild_publish_quest` / `guild_append` results
 *   carry structured `guild.quest` blocks (with `round`, `jobId`, `delivery`,
 *   and `selection` when a local quest named a model), `guild_report` carries a
 *   `guild.report` block with the round and summary, and only a legacy
 *   `prompt`-delivered report is also a `report:<questId>` (or `:r<n>`) user
 *   message. Rebuild folds these blocks in message order.
 * - `lib/shared/cache.js` keeps the records in memory and rebuilds them on demand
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
 * in `./lib/shared/compat.js`; the runtime and tools only call the selected adapter.
 *
 * @module dsh-session-guild
 */

import { detectCapabilities, selectAdapter } from './lib/shared/compat.js'
import { normalizeConfig } from './lib/shared/config.js'
import { createModels } from './lib/shared/models.js'
import { createPermissions } from './lib/shared/permissions.js'
import { createRegistration, mountQuestTools } from './lib/tools/register.js'
import { createSessions } from './lib/shared/sessions.js'
import { mountGuildSkills } from './lib/shared/skills.js'
import { createQuestCache } from './lib/shared/cache.js'
import { createEventBus } from './lib/shared/bus.js'
import { createPeerInbox } from './lib/shared/inbox.js'
import { loadOrCreateIdentity } from './lib/shared/keys.js'
import { defaultBlobDir, createBlobStore } from './lib/shared/blobs.js'
import { RemoteQuestLedger, defaultLedgerFile } from './lib/remote/ledger.js'
import { createPeers } from './lib/shared/peers.js'
import { directTarget } from './lib/remote/routes.js'
import { guildServerTarget } from './lib/guild-server/client.js'
import { createAuthProvider } from './lib/shared/auth.js'
import { createPermissionPolicy } from './lib/shared/policy.js'
import { createRemoteControl, mountRemoteControl } from './lib/remote/receiver.js'
import { createQuestJobs } from './lib/shared/quest-jobs.js'
import { createListWorkspacesTool } from './lib/tools/list-workspaces.js'
import { createWorkspaces } from './lib/shared/workspaces.js'
import { commitSignal } from './lib/shared/signals.js'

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
    attachments: () => ctx.get('attachments'),
    fileUploads: () => ctx.get('fileUploads'),
    fs: () => ctx.get('fs'),
  }
}

/**
 * Wire the shared helpers once per plugin instance.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {import('./lib/shared/config.js').DEFAULTS} settings - Normalized row config.
 */
function createRuntime(ctx, settings) {
  const host = createHost(ctx)
  const workspaces = createWorkspaces({ host })
  const sessions = createSessions({ host })
  const permissions = createPermissions({ ctx, settings, host })
  const models = createModels({ host, ctx })
  const cache = createQuestCache()
  const bus = createEventBus()
  const receiver = settings.receiver
  // Outbound identity: one private key (Ed25519 or RSA per the top-level
  // `auth`). The key is loaded even when the receiver route is off, because
  // this node may still call targets.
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
        logger: ctx.logger,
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
      ctx.logger?.warn?.(`session-guild: signing identity is unavailable; remote quests are disabled: ${String(error)}`)
    }
  }
  const peers = createPeers({ settings, workspaces, identity })
  // File storage. The receiver needs it to hold bytes a peer staged before a
  // quest is accepted; an initiating node needs it to pull guild-server
  // attachments (`quest.assigned.files` on the receiving side,
  // `quest.reported.files` on the initiating side). A direct publisher still
  // downloads report files to a temporary path.
  const blobs = receiver?.enabled === true || (settings.guildServer?.length ?? 0) > 0
    ? createBlobStore({
        root: receiver.blobDir ?? defaultBlobDir(),
        ttlMs: receiver.blobTtlMs,
        maxFileBytes: receiver.maxFileBytes,
        maxBytesPerPeer: receiver.maxBlobBytesPerPeer,
        logger: ctx.logger,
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
    ? new RemoteQuestLedger({
        file: receiver.ledgerFile ?? defaultLedgerFile(),
        ttlMs: receiver.ledgerTtlMs,
        logger: ctx.logger,
      })
    : undefined
  let auth
  if (receiver?.enabled === true) {
    try {
      auth = createAuthProvider(settings)
    } catch (error) {
      ctx.logger?.warn?.(`session-guild: request auth is unavailable; the receiver route stays disabled: ${String(error)}`)
    }
  }
  const policy = receiver?.enabled === true
    ? createPermissionPolicy({
        catalog: () => permissions.presetCatalog(),
        defaultPermissionPreset: settings.defaultPermissionPreset,
      })
    : undefined
  // The receiving side of a guild-server quest uses the same session-creation
  // path as the direct receiver: the hub pushes `quest.assigned` over the
  // outbound event link and this control applies it locally.
  const serverControl = receiver?.enabled === true && auth !== undefined && ledger !== undefined && policy !== undefined
    ? createRemoteControl({
        ctx,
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
      })
    : undefined
  const questJobs = createQuestJobs({
    ctx,
    host,
    settings,
    cache,
    // A cancelled direct quest asks the peer to stop its turn; the local
    // controller has no session with that id. A guild-server quest has no
    // cancel route in v1: the job is dropped locally and the remote turn is not
    // touched (a quest only ends with completed or declined).
    cancelRemote: record => {
      const peer = peers.peerOfRecord(record)
      if (peers.targetKindOf(peer) === 'server') return undefined
      const body = { questId: record.id, sessionId: record.contractorSessionId }
      return directTarget.cancel(peer, record.id, body, identity)
    },
  })
  const inbox = createPeerInbox({
    ctx,
    settings,
    peers,
    cache,
    questJobs,
    identity,
    host,
    serverControl,
    blobs,
    statusOf: record => {
      const peer = peers.peerOfRecord(record)
      return peers.targetKindOf(peer) === 'server'
        ? guildServerTarget.status(peer, record, {}, identity)
        : directTarget.status(peer, record, {}, identity)
    },
    reconcileQuests: (peer, items) => peers.targetKindOf(peer) === 'server'
      ? guildServerTarget.reconcile(peer, items, identity)
      : directTarget.reconcile(peer, items, identity),
  })
  /** Observation only; it never changes quest state. */
  const observeContractor = async sessionId => {
    const archived = workspaces.archivedIds().includes(sessionId)
    const state = await host.adapter().state(host.controller(), sessionId, commitSignal())
    const live = await sessions.liveSession(sessionId)
    return { archived, running: state?.running === true, active: state?.active === true, live: live !== undefined }
  }

  return {
    ctx,
    settings,
    host,
    workspaces,
    sessions,
    permissions,
    models,
    cache,
    questJobs,
    peers,
    inbox,
    blobs,
    identity,
    ledger,
    auth,
    policy,
    bus,
    serverControl,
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
  for (const section of ['configErrors', 'remoteErrors', 'guildServerErrors', 'receiverErrors']) {
    for (const message of settings[section] ?? []) ctx.logger?.warn?.(`session-guild: ${message}`)
  }
  const runtime = createRuntime(ctx, settings)
  // Bundled guidance follows the plugin's own lifecycle: registering the
  // provider is enough, nothing is copied into a skills directory. A profile
  // without the skill registry keeps working (the mount only warns).
  mountGuildSkills(ctx)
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
