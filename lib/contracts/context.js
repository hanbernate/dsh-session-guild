/**
 * Supported execution context handed to a contract implementation.
 *
 * This is deliberately narrower than the plugin's internal runtime: implementation
 * code sees shared helpers and a guarded commission-record capability, not the
 * plugin's config, peers, identity or raw cache. Built-in implementations register
 * through the same contract.
 * @module dsh-session-guild/lib/contracts/context
 */

import {
  fallbackFileLines,
  fileLimitsOf,
  filesSummary,
  resolveSources,
  stageSources,
} from '../shared/files.js'
import { exportFileWithProtocol } from '../shared/file-flow.js'
import {
  machineRecord,
  commissionLabel,
  commissionRecord,
  recordBlock,
  remoteRecord,
  reportRecord,
} from '../shared/records.js'
import { commitSignal, turnSignal } from '../shared/signals.js'

/**
 * Build the API object for one registered implementation. The same object can be
 * reused for every call; add the per-call request around it.
 * @param {{ runtime: object, entry: object }} deps
 */
export function createImplementationContext({ runtime, entry }) {
  const { cache } = runtime
  const kind = entry.kind

  /** Stamp the implementation that owns every record written through this context. */
  function stamp(record) {
    return { ...record, implementation: kind }
  }

  function assertOwnRecord(id) {
    const current = cache.get(id)
    if (current?.implementation !== undefined && current.implementation !== kind) {
      throw new Error(`implementation "${kind}" 无法修改由 implementation "${current.implementation}" 拥有的委托 ${id}`)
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
    commissions: Object.freeze({
      get: id => cache.get(id),
      all: () => cache.all(),
      byClient: id => cache.byClient(id),
      byCommissionSession: id => cache.byCommissionSession(id),
      ensureClient: session => cache.ensureClient(session),
      ensureCommissionSession: session => cache.ensureCommissionSession(session),
      add: record => cache.add(stamp(record)),
      patch: (id, changes) => {
        assertOwnRecord(id)
        if (changes?.implementation !== undefined && changes.implementation !== kind) {
          throw new Error(`implementation "${kind}" 不能更改委托归属的 implementation`)
        }
        return cache.patch(id, { ...(changes ?? {}), implementation: kind })
      },
      replace: (id, record) => {
        assertOwnRecord(id)
        return cache.replace(id, stamp(record))
      },
    }),
    commissionJobs: runtime.commissionJobs,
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
      exportFile: (protocol, source, options = {}) => exportFileWithProtocol({
        protocols: runtime.fileProtocols,
        protocol,
        source,
        file: options.file,
        signal: options.signal,
        target: options.target,
      }),
    }),
    records: Object.freeze({
      commissionLabel,
      commissionRecord,
      recordBlock,
      reportRecord,
      machineRecord,
      remoteRecord,
    }),
    observeCommissionSession: runtime.observeCommissionSession,
    logger: runtime.host?.logger,
  })
}

/**
 * Build the supported API for one registered file protocol.
 *
 * A protocol implementation only needs to open local sources (for `export`)
 * and resolve its own locations (for `pull`); it owns its network/storage
 * configuration and credentials in its own plugin. Protocol-specific data is
 * the `extra` value it returns; nothing in this context interprets it.
 * @param {{ runtime: object, entry: object }} deps
 */
export function createFileProtocolContext({ runtime, entry }) {
  return Object.freeze({
    protocol: entry.protocol,
    label: entry.label,
    description: entry.description,
    scope: entry.scope,
    host: runtime.host,
    files: Object.freeze({
      openSource,
      resolveSources,
      stageSources,
      fileLimitsOf,
      filesSummary,
      fallbackFileLines,
    }),
    signals: Object.freeze({
      commit: commitSignal,
      turn: turnSignal,
    }),
    logger: runtime.host?.logger,
  })
}
