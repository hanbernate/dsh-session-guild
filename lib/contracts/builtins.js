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

/** Each implementation sees the shared runtime plus its own kind and node set. */
function scopedRuntime(runtime, kind, additions = {}) {
  return { ...runtime, implementation: kind, ...additions }
}

/**
 * Register `local`, `p2p` and `server`. Returns a disposer for the plugin
 * scope; unregistering them is not exposed through the public service.
 * @param {{ registry: object, runtime: object }} deps
 */
function registerBuiltinImplementations({ registry, runtime }) {
  const p2pPeers = p2pPeersModule.createPeers({ settings: runtime.settings, identity: runtime.identity })
  const serverNodes = guildServerNodesModule.createNodes({
    settings: runtime.settings,
    workspaces: runtime.workspaces,
    identity: runtime.identity,
  })
  const local = scopedRuntime(runtime, 'local')
  const p2p = scopedRuntime(runtime, 'p2p', { peers: p2pPeers })
  const server = scopedRuntime(runtime, 'server', { nodes: serverNodes })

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
    reconcile: peer => runtime.inbox.reconcile(peer),
    onEvent: (peer, payload) => serverEvents.applyEvent(peer, payload),
    logger: runtime.logger,
  })
  runtime.inbox.registerTransport(constants.BUILTIN_IMPLEMENTATIONS.p2p.kind, p2pPoll)
  runtime.inbox.registerTransport(constants.BUILTIN_IMPLEMENTATIONS.server.kind, serverLinks)

  const disposers = []

  disposers.push(registry.registerBuiltin({
    ...constants.BUILTIN_IMPLEMENTATIONS.local,
    listWorkspaces: async ({ args, exec }) => await localTool.listWorkspaces({ runtime: local, exec }),
    publish: async ({ args, exec }) => {
      const workspace = await runtime.workspaces.matchWorkspace(args?.workspace)
      return await localTool.publish({ runtime: local, args, exec, workspace })
    },
    observe: async ({ record }) => await localTool.listCommissions({ runtime: local, record }),
    refresh: async ({ record }) => await localTool.collect({ runtime: local, record }),
    append: async ({ record, args, exec }) => await localTool.append({ runtime: local, record, args, exec }),
    resume: async ({ record, exec }) => await localTool.resume({ runtime: local, record, exec }),
    report: async ({ record, args, exec }) => await localTool.report({ runtime: local, record, args, exec }),
  }))

  disposers.push(registry.registerBuiltin({
    ...constants.BUILTIN_IMPLEMENTATIONS.p2p,
    listWorkspaces: async ({ args }) => await p2pTool.listWorkspaces({ runtime: p2p }),
    publish: async ({ args, exec }) => {
      const target = await p2pPeers.resolveTarget(args?.workspace)
      return await p2pTool.publish({ runtime: p2p, args, exec, target })
    },
    observe: async ({ record }) => await p2pTool.listCommissions({ runtime: p2p, record }),
    refresh: async ({ record }) => await p2pTool.collect({ runtime: p2p, record }),
    append: async ({ record, args, exec }) => await p2pTool.append({ runtime: p2p, record, args, exec }),
    resume: async ({ record, exec }) => await p2pTool.resume({ runtime: p2p, record, exec }),
    report: async ({ record, args, exec }) => await p2pTool.report({ runtime: p2p, record, args, exec }),
  }, { peers: p2pPeers }))

  disposers.push(registry.registerBuiltin({
    ...constants.BUILTIN_IMPLEMENTATIONS.server,
    listWorkspaces: async ({ args }) => await guildServerTool.listWorkspaces({ runtime: server, group: args?.group }),
    publish: async ({ args, exec }) => {
      const target = await serverNodes.resolveTarget(args?.workspace)
      return await guildServerTool.publish({ runtime: server, args, exec, target })
    },
    observe: async ({ record }) => await guildServerTool.listCommissions({ runtime: server, record }),
    refresh: async ({ record }) => await guildServerTool.collect({ runtime: server, record }),
    append: async ({ record, args, exec }) => await guildServerTool.append({ runtime: server, record, args, exec }),
    resume: async ({ record, exec }) => await guildServerTool.resume({ runtime: server, record, exec }),
    report: async ({ record, args, exec }) => await guildServerTool.report({ runtime: server, record, args, exec }),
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
