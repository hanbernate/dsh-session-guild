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
import { listRemoteWorkspaces } from '../remote/tools/list-workspaces.js'
import { observeRemoteQuest } from '../remote/tools/list-commissions.js'
import { refreshRemoteQuest } from '../remote/tools/collect.js'
import { publishRemoteQuest } from '../remote/tools/publish.js'
import { appendRemoteQuest } from '../remote/tools/append.js'
import { resumeRemoteQuest } from '../remote/tools/resume.js'
import { reportRemoteQuest } from '../remote/tools/report.js'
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
 * Register `local`, `remote` and `server`. Returns a disposer for the plugin
 * scope; unregistering them is not exposed through the public service.
 * @param {{ registry: object, runtime: object }} deps
 */
export function registerBuiltinImplementations({ registry, runtime }) {
  const local = scopedRuntime(runtime, 'local')
  const remote = scopedRuntime(runtime, 'remote')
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
    ...BUILTIN_IMPLEMENTATIONS.remote,
    listWorkspaces: async ({ args }) => await listRemoteWorkspaces({ runtime: remote }),
    publish: async ({ args, exec }) => {
      const target = await runtime.peers.resolveTarget(args?.workspace, { kind: 'remote' })
      return await publishRemoteQuest({ runtime: remote, args, exec, target })
    },
    observe: async ({ record }) => await observeRemoteQuest({ runtime: remote, record }),
    refresh: async ({ record }) => await refreshRemoteQuest({ runtime: remote, record }),
    append: async ({ record, args, exec }) => await appendRemoteQuest({ runtime: remote, record, args, exec }),
    resume: async ({ record, exec }) => await resumeRemoteQuest({ runtime: remote, record, exec }),
    report: async ({ record, args, exec }) => await reportRemoteQuest({ runtime: remote, record, args, exec }),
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

