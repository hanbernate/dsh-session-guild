/**
 * Supported execution context handed to a target implementation.
 *
 * This is deliberately narrower than the plugin's internal runtime: target
 * code sees shared helpers and a guarded quest-record capability, not the
 * plugin's config, peers, identity or raw cache. Built-in extensions register
 * through the same contract.
 * @module dsh-session-guild/lib/targets/context
 */

import {
  fallbackFileLines,
  fileLimitsOf,
  filesSummary,
  resolveSources,
  stageSources,
} from '../shared/files.js'
import {
  machineRecord,
  questLabel,
  questRecord,
  recordBlock,
  remoteRecord,
  reportRecord,
} from '../shared/records.js'
import { commitSignal, turnSignal } from '../shared/signals.js'

/**
 * Build the API object for one registered target. The same object can be
 * reused for every call; add the per-call request around it.
 * @param {{ runtime: object, entry: object }} deps
 */
export function createTargetContext({ runtime, entry }) {
  const { cache } = runtime
  const kind = entry.kind

  /** Stamp the target that owns every record written through this context. */
  function stamp(record) {
    return { ...record, targetKind: kind }
  }

  function assertOwnRecord(id) {
    const current = cache.get(id)
    if (current?.targetKind !== undefined && current.targetKind !== kind) {
      throw new Error(`target "${kind}" cannot modify quest ${id} owned by target "${current.targetKind}"`)
    }
  }

  return Object.freeze({
    kind,
    label: entry.label,
    description: entry.description,
    host: runtime.host,
    workspaces: runtime.workspaces,
    sessions: runtime.sessions,
    permissions: runtime.permissions,
    models: runtime.models,
    quests: Object.freeze({
      get: id => cache.get(id),
      all: () => cache.all(),
      byClient: id => cache.byClient(id),
      byContractor: id => cache.byContractor(id),
      ensureClient: session => cache.ensureClient(session),
      ensureContractor: session => cache.ensureContractor(session),
      add: record => cache.add(stamp(record)),
      patch: (id, changes) => {
        assertOwnRecord(id)
        if (changes?.targetKind !== undefined && changes.targetKind !== kind) {
          throw new Error(`target "${kind}" cannot change targetKind`)
        }
        return cache.patch(id, { ...(changes ?? {}), targetKind: kind })
      },
      replace: (id, record) => {
        assertOwnRecord(id)
        return cache.replace(id, stamp(record))
      },
    }),
    questJobs: runtime.questJobs,
    signals: Object.freeze({
      commit: commitSignal,
      turn: turnSignal,
    }),
    files: Object.freeze({
      resolveSources,
      stageSources,
      fileLimitsOf,
      filesSummary,
      fallbackFileLines,
    }),
    records: Object.freeze({
      questLabel,
      questRecord,
      recordBlock,
      reportRecord,
      machineRecord,
      remoteRecord,
    }),
    observeContractor: runtime.observeContractor,
    logger: runtime.ctx?.logger,
  })
}

