/**
 * Supported execution context handed to a contract implementation.
 *
 * This is deliberately narrower than the plugin's internal runtime: implementation
 * code sees shared helpers and a guarded commission-record capability, not the
 * plugin's config, peers, identity or raw cache. Built-in implementations register
 * through the same contract.
 * @module dsh-session-guild/lib/contracts/context
 */

import { files, fileFlow } from '../shared/files.js'
import { records } from '../shared/records.js'
import { signals } from '../shared/signals.js'

/** @typedef {import('../../types/domain.js').CommissionRecord} CommissionRecord */
/** @typedef {import('../../types/domain.js').GuildRuntime} GuildRuntime */
/** @typedef {import('../../types/domain.js').ImplementationCommissions} ImplementationCommissions */
/** @typedef {import('../../types/domain.js').ImplementationContext} ImplementationContext */
/** @typedef {import('../../types/host.js').Logger} Logger */
/** @typedef {import('../../types/host.js').SessionLike} SessionLike */
/** @typedef {import('../../types/host.js').ToolExec} ToolExec */

/**
 * The parts of a registered implementation context construction needs.
 * @typedef {{
 *   kind: string
 *   label: string
 *   description: string
 * }} ImplementationEntryLike
 */

/**
 * The parts of a registered file protocol context construction needs.
 * @typedef {{
 *   protocol: string
 *   label?: string
 *   description?: string
 *   scope: 'local' | 'remote'
 * }} FileProtocolEntryLike
 */

/**
 * Guarded commission-record cache operations exposed to implementations.
 * @typedef {{
 *   get(id: string): CommissionRecord | undefined
 *   all(): CommissionRecord[]
 *   byClient(sessionId: string): CommissionRecord[]
 *   byAgent(sessionId: string): CommissionRecord | undefined
 *   ensureClient(session: SessionLike): Promise<void>
 *   ensureAgent(session: SessionLike): Promise<void>
 *   add(record: CommissionRecord | Record<string, unknown>): CommissionRecord
 *   patch(id: string, changes: Record<string, unknown>): CommissionRecord | undefined
 *   replace(id: string, record: CommissionRecord | Record<string, unknown>): CommissionRecord
 * }} ContextCommissionCache
 */

/**
 * Shared runtime surface consumed by context construction.
 * @typedef {GuildRuntime & { cache: ContextCommissionCache }} ContextRuntime
 */

/**
 * Supported API handed to one registered file protocol.
 * @typedef {{
 *   readonly protocol: string
 *   readonly label: string
 *   readonly description: string
 *   readonly scope: 'local' | 'remote'
 *   readonly logger: Logger
 *   readonly workspaceRegistry: unknown
 *   readonly sessionController: unknown
 *   readonly approval: unknown
 *   readonly workingDirectory: unknown
 *   readonly jobs: unknown
 *   readonly attachments: unknown
 *   readonly fileUploads: unknown
 *   readonly fs: unknown
 *   readonly files: Record<string, unknown>
 *   readonly signals: {
 *     readonly commit: () => AbortSignal
 *     readonly turn: (exec: ToolExec) => AbortSignal
 *   }
 * }} FileProtocolContext
 */

/**
 * Build the API object for one registered implementation. The same object can be
 * reused for every call; add the per-call request around it.
 * @param {{ runtime: ContextRuntime, entry: ImplementationEntryLike }} deps
 * @returns {ImplementationContext}
 */
function createImplementationContext({ runtime, entry }) {
  const { cache } = runtime
  const kind = entry.kind

  /**
   * Stamp the implementation that owns every record written through this context.
   * @param {CommissionRecord | Record<string, unknown>} record
   * @returns {CommissionRecord | Record<string, unknown>}
   */
  function stamp(record) {
    return { ...record, implementation: kind }
  }

  /** @param {string} id */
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
    logger: runtime.logger,
    workspaceRegistry: runtime.workspaceRegistry,
    sessionController: runtime.sessionController,
    approval: runtime.approval,
    workingDirectory: runtime.workingDirectory,
    jobs: runtime.jobs,
    attachments: runtime.attachments,
    fileUploads: runtime.fileUploads,
    fs: runtime.fs,
    workspaces: runtime.workspaces,
    sessions: runtime.sessions,
    permissions: runtime.permissions,
    models: runtime.models,
    commissions: Object.freeze(/** @type {ImplementationCommissions} */ ({
      get: id => cache.get(id),
      all: () => cache.all(),
      byClient: id => cache.byClient(id),
      byAgent: id => cache.byAgent(id),
      ensureClient: session => cache.ensureClient(session),
      ensureAgent: session => cache.ensureAgent(session),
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
    })),
    commissionJobs: runtime.commissionJobs,
    signals: Object.freeze({
      commit: signals.commitSignal,
      turn: signals.turnSignal,
    }),
    files: Object.freeze({
      resolveSources: files.resolveSources,
      stageSources: files.stageSources,
      fileLimitsOf: files.fileLimitsOf,
      filesSummary: files.filesSummary,
      fallbackFileLines: files.fallbackFileLines,
      exportFile: (protocol, source, options = {}) => fileFlow.exportFileWithProtocol({
        protocols: runtime.fileProtocols,
        protocol,
        source,
        file: options.file,
        signal: options.signal,
        target: options.target,
      }),
    }),
    records: Object.freeze({
      RECORD_KIND: records.RECORD_KIND,
      commissionLabel: records.commissionLabel,
      recordOf: records.recordOf,
      recordBlock: records.recordBlock,
      machineRecord: records.machineRecord,
    }),
    observeCommissionSession: runtime.observeCommissionSession,
  })
}

/**
 * Build the supported API for one registered file protocol.
 *
 * A protocol implementation only needs to open local sources (for `export`)
 * and resolve its own locations (for `pull`); it owns its network/storage
 * configuration and credentials in its own plugin. Protocol-specific data is
 * the `extra` value it returns; nothing in this context interprets it.
 * @param {{ runtime: GuildRuntime, entry: FileProtocolEntryLike }} deps
 * @returns {FileProtocolContext}
 */
function createFileProtocolContext({ runtime, entry }) {
  return Object.freeze({
    protocol: entry.protocol,
    label: entry.label,
    description: entry.description,
    scope: entry.scope,
    logger: runtime.logger,
    workspaceRegistry: runtime.workspaceRegistry,
    sessionController: runtime.sessionController,
    approval: runtime.approval,
    workingDirectory: runtime.workingDirectory,
    jobs: runtime.jobs,
    attachments: runtime.attachments,
    fileUploads: runtime.fileUploads,
    fs: runtime.fs,
    files: Object.freeze({
      openSource: files.openSource,
      resolveSources: files.resolveSources,
      stageSources: files.stageSources,
      fileLimitsOf: files.fileLimitsOf,
      filesSummary: files.filesSummary,
      fallbackFileLines: files.fallbackFileLines,
    }),
    signals: Object.freeze({
      commit: signals.commitSignal,
      turn: signals.turnSignal,
    }),
  })
}

export const implementationContext = Object.freeze({
  createImplementationContext,
})

export const fileProtocolContext = Object.freeze({
  createFileProtocolContext,
})
