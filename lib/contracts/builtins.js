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
import { guildServerTool } from '../guild-server/guildServerTool.js'

/** Each implementation sees the shared runtime plus its stable kind. */
function scopedRuntime(runtime, kind) {
  return { ...runtime, implementation: kind }
}

/**
 * Register `local`, `p2p` and `server`. Returns a disposer for the plugin
 * scope; unregistering them is not exposed through the public service.
 * @param {{ registry: object, runtime: object }} deps
 */
function registerBuiltinImplementations({ registry, runtime }) {
  const local = scopedRuntime(runtime, 'local')
  const p2p = scopedRuntime(runtime, 'p2p')
  const server = scopedRuntime(runtime, 'server')

  const disposers = []

  disposers.push(registry.registerBuiltin({
    ...constants.BUILTIN_IMPLEMENTATIONS.local,
    listWorkspaces: async ({ args, exec }) => await localTool.listWorkspaces({ runtime: local, exec }),
    publish: async ({ args, exec }) => {
      const target = await runtime.peers.resolveTarget(args?.workspace, { kind: 'local' })
      return await localTool.publish({ runtime: local, args, exec, workspace: target.workspace })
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
      const target = await runtime.peers.resolveTarget(args?.workspace, { kind: 'p2p' })
      return await p2pTool.publish({ runtime: p2p, args, exec, target })
    },
    observe: async ({ record }) => await p2pTool.listCommissions({ runtime: p2p, record }),
    refresh: async ({ record }) => await p2pTool.collect({ runtime: p2p, record }),
    append: async ({ record, args, exec }) => await p2pTool.append({ runtime: p2p, record, args, exec }),
    resume: async ({ record, exec }) => await p2pTool.resume({ runtime: p2p, record, exec }),
    report: async ({ record, args, exec }) => await p2pTool.report({ runtime: p2p, record, args, exec }),
  }))

  disposers.push(registry.registerBuiltin({
    ...constants.BUILTIN_IMPLEMENTATIONS.server,
    listWorkspaces: async ({ args }) => await guildServerTool.listWorkspaces({ runtime: server, group: args?.group }),
    publish: async ({ args, exec }) => {
      const target = await runtime.peers.resolveTarget(args?.workspace, { kind: 'server' })
      return await guildServerTool.publish({ runtime: server, args, exec, target })
    },
    observe: async ({ record }) => await guildServerTool.listCommissions({ runtime: server, record }),
    refresh: async ({ record }) => await guildServerTool.collect({ runtime: server, record }),
    append: async ({ record, args, exec }) => await guildServerTool.append({ runtime: server, record, args, exec }),
    resume: async ({ record, exec }) => await guildServerTool.resume({ runtime: server, record, exec }),
    report: async ({ record, args, exec }) => await guildServerTool.report({ runtime: server, record, args, exec }),
  }))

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
