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

import { BUILTIN_IMPLEMENTATIONS } from './constants.js'
import { listLocalWorkspaces } from '../local/tools/list-workspaces.js'
import { observeLocalQuest } from '../local/tools/list-commissions.js'
import { refreshLocalQuest } from '../local/tools/collect.js'
import { publishLocalQuest } from '../local/tools/publish.js'
import { appendLocalQuest } from '../local/tools/append.js'
import { resumeLocalQuest } from '../local/tools/resume.js'
import { reportLocalQuest } from '../local/tools/report.js'
import { listP2PWorkspaces } from '../p2p/tools/list-workspaces.js'
import { observeP2PQuest } from '../p2p/tools/list-commissions.js'
import { refreshP2PQuest } from '../p2p/tools/collect.js'
import { publishP2PQuest } from '../p2p/tools/publish.js'
import { appendP2PQuest } from '../p2p/tools/append.js'
import { resumeP2PQuest } from '../p2p/tools/resume.js'
import { reportP2PQuest } from '../p2p/tools/report.js'
import { listServerWorkspaces } from '../guild-server/tools/list-workspaces.js'
import { observeServerQuest } from '../guild-server/tools/list-commissions.js'
import { refreshServerQuest } from '../guild-server/tools/collect.js'
import { publishServerQuest } from '../guild-server/tools/publish.js'
import { appendServerQuest } from '../guild-server/tools/append.js'
import { resumeServerQuest } from '../guild-server/tools/resume.js'
import { reportServerQuest } from '../guild-server/tools/report.js'

/** Each implementation sees the shared runtime plus its stable kind. */
function scopedRuntime(runtime, kind) {
  return { ...runtime, implementation: kind }
}

/**
 * Register `local`, `p2p` and `server`. Returns a disposer for the plugin
 * scope; unregistering them is not exposed through the public service.
 * @param {{ registry: object, runtime: object }} deps
 */
export function registerBuiltinImplementations({ registry, runtime }) {
  const local = scopedRuntime(runtime, 'local')
  const p2p = scopedRuntime(runtime, 'p2p')
  const server = scopedRuntime(runtime, 'server')

  const disposers = []

  disposers.push(registry.registerBuiltin({
    ...BUILTIN_IMPLEMENTATIONS.local,
    listWorkspaces: async ({ args, exec }) => await listLocalWorkspaces({ runtime: local, exec }),
    publish: async ({ args, exec }) => {
      const target = await runtime.peers.resolveTarget(args?.workspace, { kind: 'local' })
      return await publishLocalQuest({ runtime: local, args, exec, workspace: target.workspace })
    },
    observe: async ({ record }) => await observeLocalQuest({ runtime: local, record }),
    refresh: async ({ record }) => await refreshLocalQuest({ runtime: local, record }),
    append: async ({ record, args, exec }) => await appendLocalQuest({ runtime: local, record, args, exec }),
    resume: async ({ record, exec }) => await resumeLocalQuest({ runtime: local, record, exec }),
    report: async ({ record, args, exec }) => await reportLocalQuest({ runtime: local, record, args, exec }),
  }))

  disposers.push(registry.registerBuiltin({
    ...BUILTIN_IMPLEMENTATIONS.p2p,
    listWorkspaces: async ({ args }) => await listP2PWorkspaces({ runtime: p2p }),
    publish: async ({ args, exec }) => {
      const target = await runtime.peers.resolveTarget(args?.workspace, { kind: 'p2p' })
      return await publishP2PQuest({ runtime: p2p, args, exec, target })
    },
    observe: async ({ record }) => await observeP2PQuest({ runtime: p2p, record }),
    refresh: async ({ record }) => await refreshP2PQuest({ runtime: p2p, record }),
    append: async ({ record, args, exec }) => await appendP2PQuest({ runtime: p2p, record, args, exec }),
    resume: async ({ record, exec }) => await resumeP2PQuest({ runtime: p2p, record, exec }),
    report: async ({ record, args, exec }) => await reportP2PQuest({ runtime: p2p, record, args, exec }),
  }))

  disposers.push(registry.registerBuiltin({
    ...BUILTIN_IMPLEMENTATIONS.server,
    listWorkspaces: async ({ args }) => await listServerWorkspaces({ runtime: server, group: args?.group }),
    publish: async ({ args, exec }) => {
      const target = await runtime.peers.resolveTarget(args?.workspace, { kind: 'server' })
      return await publishServerQuest({ runtime: server, args, exec, target })
    },
    observe: async ({ record }) => await observeServerQuest({ runtime: server, record }),
    refresh: async ({ record }) => await refreshServerQuest({ runtime: server, record }),
    append: async ({ record, args, exec }) => await appendServerQuest({ runtime: server, record, args, exec }),
    resume: async ({ record, exec }) => await resumeServerQuest({ runtime: server, record, exec }),
    report: async ({ record, args, exec }) => await reportServerQuest({ runtime: server, record, args, exec }),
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
