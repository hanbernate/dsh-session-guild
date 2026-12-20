/**
 * The three bundled contract implementations.
 *
 * They are registered through the same registry and consumed through the same
 * dispatch path as third-party implementations. Each adapter closes over the
 * plugin's internal runtime for its implementation-specific transport and
 * configuration; the public context is reserved for implementations that need
 * shared capabilities.
 * @module dsh-session-guild/lib/contracts/builtins
 */

import { constants } from './constants.js'
import { localTool } from '../local/localTool.js'
import { p2pTool } from '../p2p/p2pTool.js'
import { peers as p2pPeersModule } from '../p2p/peers.js'
import { guildServerTool } from '../guild-server/guildServerTool.js'
import { nodes as guildServerNodesModule } from '../guild-server/nodes.js'
import { poller as p2pPoller } from '../p2p/poller.js'
import { link as guildServerLink } from '../guild-server/link.js'
import { events as guildServerEvents } from '../guild-server/events.js'

/** @typedef {import('../../types/domain.js').AppendToolResult} AppendToolResult */
/** @typedef {import('../../types/domain.js').GuildRuntime} GuildRuntime */
/** @typedef {import('../../types/domain.js').ImplementationRegistry} ImplementationRegistry */
/** @typedef {import('../../types/domain.js').ObserveResult} ObserveResult */
/** @typedef {import('../../types/domain.js').PublishToolResult} PublishToolResult */
/** @typedef {import('../../types/domain.js').ReportReceipt} ReportReceipt */
/** @typedef {import('../../types/domain.js').ResumeOutcome} ResumeOutcome */
/** @typedef {import('../../types/domain.js').WorkspaceDiscoveryResult} WorkspaceDiscoveryResult */
/** @typedef {import('../../types/guild-server.js').GuildServerReportedPayload} GuildServerReportedPayload */

/**
 * Shared runtime surface used by the bundled implementations. The registry
 * attaches each implementation's private node set separately; the built-in
 * transports consume the shared inbox.
 * @typedef {GuildRuntime & {
 *   inbox: {
 *     registerTransport(kind: string, transport: unknown): void
 *     reconcile(peer: object): Promise<{ ok: true } | { ok: false, error: unknown }>
 *     applyReported(peer: object, payload: GuildServerReportedPayload): Promise<boolean>
 *   }
 *   workspaces: ReturnType<typeof import('../runtime/workspaces.js').workspaces.createWorkspaces>
 *   identity?: object
 *   serverControl?: object
 * }} BuiltinRuntime
 */

/**
 * Each implementation sees the shared runtime plus its own kind and node set.
 * @param {BuiltinRuntime} runtime
 * @param {string} kind
 * @param {Record<string, unknown>} [additions]
 * @returns {BuiltinRuntime & { implementation: string } & Record<string, unknown>}
 */
function scopedRuntime(runtime, kind, additions = {}) {
  return { ...runtime, implementation: kind, ...additions }
}

/**
 * The runtime surfaces the bundled tool modules declare. Each module states
 * only the services it reads; one composed runtime satisfies all of them.
 * @typedef {Parameters<typeof localTool.listWorkspaces>[0]['runtime'] &
 *   Parameters<typeof localTool.listCommissions>[0]['runtime'] &
 *   Parameters<typeof localTool.publish>[0]['runtime'] &
 *   Parameters<typeof localTool.collect>[0]['runtime'] &
 *   Parameters<typeof localTool.append>[0]['runtime'] &
 *   Parameters<typeof localTool.resume>[0]['runtime'] &
 *   Parameters<typeof localTool.report>[0]['runtime']} LocalToolRuntime
 * @typedef {Parameters<typeof p2pTool.listWorkspaces>[0]['runtime'] &
 *   Parameters<typeof p2pTool.listCommissions>[0]['runtime'] &
 *   Parameters<typeof p2pTool.publish>[0]['runtime'] &
 *   Parameters<typeof p2pTool.collect>[0]['runtime'] &
 *   Parameters<typeof p2pTool.append>[0]['runtime'] &
 *   Parameters<typeof p2pTool.resume>[0]['runtime'] &
 *   Parameters<typeof p2pTool.report>[0]['runtime']} P2PToolRuntime
 * @typedef {Parameters<typeof guildServerTool.listWorkspaces>[0]['runtime'] &
 *   Parameters<typeof guildServerTool.listCommissions>[0]['runtime'] &
 *   Parameters<typeof guildServerTool.publish>[0]['runtime'] &
 *   Parameters<typeof guildServerTool.collect>[0]['runtime'] &
 *   Parameters<typeof guildServerTool.append>[0]['runtime'] &
 *   Parameters<typeof guildServerTool.resume>[0]['runtime'] &
 *   Parameters<typeof guildServerTool.report>[0]['runtime']} GuildServerToolRuntime
 */

/**
 * Register `local`, `p2p` and `server`. Returns a disposer for the plugin
 * scope; unregistering them is not exposed through the public service.
 * @param {{ registry: ImplementationRegistry, runtime: GuildRuntime }} deps
 */
function registerBuiltinImplementations({ registry, runtime: runtimeInput }) {
  const runtime = /** @type {BuiltinRuntime} */ (runtimeInput)
  const p2pPeers = p2pPeersModule.createPeers({ settings: runtime.settings, identity: runtime.identity })
  const serverNodes = guildServerNodesModule.createNodes({
    settings: runtime.settings,
    workspaces: runtime.workspaces,
    identity: runtime.identity,
  })
  const local = /** @type {LocalToolRuntime} */ (/** @type {unknown} */ (scopedRuntime(runtime, 'local')))
  const p2p = /** @type {P2PToolRuntime} */ (
    /** @type {unknown} */ (scopedRuntime(runtime, 'p2p', { peers: p2pPeers }))
  )
  const server = /** @type {GuildServerToolRuntime} */ (
    /** @type {unknown} */ (scopedRuntime(runtime, 'server', { nodes: serverNodes }))
  )

  // Transports are owned by their implementations and registered with the
  // shared inbox, which only dispatches by peer kind.
  const p2pPoll = p2pPoller.createPoller({
    peers: p2pPeers,
    settings: runtime.settings,
    reconcile: peer => runtime.inbox.reconcile(peer),
    logger: runtime.logger,
  })
  const serverEvents = guildServerEvents.createEventSink({
    control: runtime.serverControl,
    applyReported: (peer, payload) => runtime.inbox.applyReported(peer, payload),
    logger: runtime.logger,
  })
  const serverLinks = guildServerLink.createLinkSet({
    nodes: serverNodes,
    identity: runtime.identity,
    // The link awaits reconciliation and ignores its result; the shared inbox
    // reports the reconcile outcome for the direct-p2p poller instead.
    reconcile: /** @type {(peer: object) => Promise<void>} */ (
      /** @type {unknown} */ (peer => runtime.inbox.reconcile(peer))
    ),
    // The event sink serializes internally; the link ignores a handler's
    // promise, so returning its result would only widen this callback's type.
    onEvent: (peer, payload) => { void serverEvents.applyEvent(peer, payload) },
    logger: runtime.logger,
  })
  runtime.inbox.registerTransport(constants.BUILTIN_IMPLEMENTATIONS.p2p.kind, p2pPoll)
  runtime.inbox.registerTransport(constants.BUILTIN_IMPLEMENTATIONS.server.kind, serverLinks)

  /** @type {Array<() => void>} */
  const disposers = []

  disposers.push(registry.registerBuiltin({
    ...constants.BUILTIN_IMPLEMENTATIONS.local,
    listWorkspaces: async ({ args, exec }) => /** @type {WorkspaceDiscoveryResult} */ (
      await localTool.listWorkspaces({ runtime: local, exec })
    ),
    publish: async ({ args, exec }) => {
      const workspace = await runtime.workspaces.matchWorkspace(args?.workspace)
      return /** @type {PublishToolResult} */ (await localTool.publish({ runtime: local, args, exec, workspace }))
    },
    observe: async ({ record }) => /** @type {ObserveResult} */ (
      await localTool.listCommissions({ runtime: local, record })
    ),
    refresh: async ({ record }) => await localTool.collect({ runtime: local, record }),
    append: async ({ record, args, exec }) => /** @type {AppendToolResult} */ (
      await localTool.append({ runtime: local, record, args, exec })
    ),
    resume: async ({ record, exec }) => /** @type {ResumeOutcome} */ (
      await localTool.resume({ runtime: local, record, exec })
    ),
    report: async ({ record, args, exec }) => /** @type {ReportReceipt} */ (
      await localTool.report({ runtime: local, record, args, exec })
    ),
  }))

  disposers.push(registry.registerBuiltin({
    ...constants.BUILTIN_IMPLEMENTATIONS.p2p,
    listWorkspaces: async ({ args }) => /** @type {WorkspaceDiscoveryResult} */ (
      await p2pTool.listWorkspaces({ runtime: p2p })
    ),
    publish: async ({ args, exec }) => {
      const target = await p2pPeers.resolveTarget(args?.workspace)
      return /** @type {PublishToolResult} */ (await p2pTool.publish({ runtime: p2p, args, exec, target }))
    },
    observe: async ({ record }) => /** @type {ObserveResult} */ (
      await p2pTool.listCommissions({ runtime: p2p, record })
    ),
    refresh: async ({ record }) => await p2pTool.collect({ runtime: p2p, record }),
    append: async ({ record, args, exec }) => /** @type {AppendToolResult} */ (
      await p2pTool.append({ runtime: p2p, record, args, exec })
    ),
    resume: async ({ record, exec }) => /** @type {ResumeOutcome} */ (
      await p2pTool.resume({ runtime: p2p, record, exec })
    ),
    report: async ({ record, args, exec }) => /** @type {ReportReceipt} */ (
      await p2pTool.report({ runtime: p2p, record, args, exec })
    ),
  }, { peers: p2pPeers }))

  disposers.push(registry.registerBuiltin({
    ...constants.BUILTIN_IMPLEMENTATIONS.server,
    listWorkspaces: async ({ args }) => /** @type {WorkspaceDiscoveryResult} */ (
      await guildServerTool.listWorkspaces({ runtime: server, group: args?.group })
    ),
    publish: async ({ args, exec }) => {
      const target = await serverNodes.resolveTarget(args?.workspace)
      return /** @type {PublishToolResult} */ (await guildServerTool.publish({ runtime: server, args, exec, target }))
    },
    observe: async ({ record }) => /** @type {ObserveResult} */ (
      await guildServerTool.listCommissions({ runtime: server, record })
    ),
    refresh: async ({ record }) => await guildServerTool.collect({ runtime: server, record }),
    append: async ({ record, args, exec }) => /** @type {AppendToolResult} */ (
      await guildServerTool.append({ runtime: server, record, args, exec })
    ),
    resume: async ({ record, exec }) => /** @type {ResumeOutcome} */ (
      await guildServerTool.resume({ runtime: server, record, exec })
    ),
    report: async ({ record, args, exec }) => /** @type {ReportReceipt} */ (
      await guildServerTool.report({ runtime: server, record, args, exec })
    ),
  }, { nodes: serverNodes }))

  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        // Disposal is best effort; plugin teardown is already in progress.
      }
    }
  }
}

export const builtins = Object.freeze({
  registerBuiltinImplementations,
})
