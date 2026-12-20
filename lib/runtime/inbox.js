/**
 * Shared commission status plumbing: batch reconciliation and applying pushed
 * reports to the local cache/jobs. Transport lifecycles live with their
 * implementations: Guild Server owns SSE links (`lib/guild-server/link.js`),
 * p2p owns polling timers (`lib/p2p/poller.js`).
 *
 * A transport registers itself under its implementation kind. `start`, `close`,
 * `ensure`, and `stateOf` then dispatch without knowing which transport is
 * behind a node.
 * @module dsh-session-guild/lib/runtime/inbox
 */

import { files } from '../shared/files.js'
import { records } from '../shared/records.js'
import { remoteHelper } from '../shared/remote-helper.js'
import { applyStatus } from '../shared/apply-status.js'
import { common } from '../shared/common.js'

/** @typedef {import('../../types/domain.js').CommissionRecord} CommissionRecord */
/** @typedef {import('../../types/domain.js').NormalizedConfig} NormalizedConfig */
/** @typedef {import('../../types/domain.js').RemoteNode} RemoteNode */
/** @typedef {import('../../types/guild-server.js').GuildServerReportedPayload} GuildServerReportedPayload */
/** @typedef {import('../../types/domain.js').FileProtocolRegistry} FileProtocolRegistry */
/** @typedef {import('../../types/host.js').Logger} Logger */
/** @typedef {import('../../types/host.js').SessionControllerService} SessionControllerService */
/** @typedef {import('../../types/host.js').FileUploadsService} FileUploadsService */
/** @typedef {import('../../types/host.js').AttachmentsService} AttachmentsService */
/** @typedef {import('../../types/host.js').FsService} FsService */
/** @typedef {import('./cache.js').CommissionCache} CommissionCache */
/** @typedef {import('./commission-jobs.js').CommissionJobs} CommissionJobs */
/** @typedef {import('../shared/status-policy.js').StatusPolicyNode} StatusPolicyNode */

/**
 * Result of one reconciliation pass. `ok: false` carries the transport error
 * so a poller can surface link state without throwing.
 * @typedef {{ ok: true } | { ok: false, error: unknown }} ReconcileResult
 */

/**
 * Whether a boundary value is a non-null object usable as a record.
 * @param {unknown} value - candidate value.
 * @returns {value is Record<string, unknown>} whether property access is safe.
 */
function isRecord(value) {
  return value !== null && typeof value === 'object'
}

/**
 * Node-directory surface consumed by the inbox.
 * @typedef {Object} InboxNodes
 * @property {(node: RemoteNode) => string} implementationOfNode
 * @property {(node: RemoteNode, items: unknown) => Promise<unknown>} reconcile
 * @property {(node: RemoteNode) => unknown} statusPolicyOf
 */

/**
 * One implementation-owned transport registered with the inbox.
 * @typedef {Object} InboxTransport
 * @property {() => void} start
 * @property {() => void} close
 * @property {(node: RemoteNode) => unknown} [ensure]
 * @property {(nodeId: string) => unknown} [stateOf]
 */

/**
 * @param {{
 *   settings: NormalizedConfig,
 *   nodes: InboxNodes,
 *   cache: CommissionCache,
 *   commissionJobs: CommissionJobs,
 *   logger?: Logger,
 *   controller?: SessionControllerService,
 *   fileUploads?: FileUploadsService,
 *   attachments?: AttachmentsService,
 *   fs?: FsService,
 *   fileProtocols?: FileProtocolRegistry,
 * }} deps
 */
function createPeerInbox({
  settings,
  nodes,
  cache,
  commissionJobs,
  logger,
  controller,
  fileUploads,
  attachments,
  fs,
  fileProtocols,
}) {
  /** implementation kind -> transport ({ start, close, ensure, stateOf })
   * @type {Map<string, InboxTransport>} */
  const transports = new Map()
  /** Local receive limits: never inferred from the remote node. */
  const localLimits = () => ({
    ...files.fileLimitsOf(settings.receiver),
    maxArtifacts: settings.receiver?.maxArtifacts ?? 50,
  })

  /**
   * Register one implementation-owned transport.
   * @param {string} kind - implementation kind.
   * @param {InboxTransport} transport - implementation-owned transport.
   */
  function registerTransport(kind, transport) {
    transports.set(String(kind), transport)
  }

  /**
   * Ensure the transport for one node exists/starts.
   * @param {RemoteNode} node - configured remote node.
   * @returns {unknown} the transport's ensure result.
   */
  function ensure(node) {
    return transports.get(nodes.implementationOfNode(node))?.ensure(node)
  }

  /** Start every implementation transport. */
  function start() {
    for (const transport of transports.values()) transport.start()
  }

  /** Close every implementation transport. */
  function close() {
    for (const transport of transports.values()) transport.close()
  }

  /**
   * Last link/poll state for a node, for notes.
   * @param {string} nodeId - configured node id.
   * @returns {unknown} the transport's last state.
   */
  function stateOf(nodeId) {
    const id = String(nodeId ?? '')
    for (const transport of transports.values()) {
      const state = transport.stateOf?.(id)
      if (state !== undefined) return state
    }
    return undefined
  }

  /**
   * Apply one pushed report status to the local record. Event streams are
   * Guild Server-owned; this common sink still lives here so the cache/job
   * update rules are shared.
   * @param {RemoteNode} node - configured remote node.
   * @param {GuildServerReportedPayload} payload - pushed `commission.reported` payload.
   * @returns {Promise<boolean>} whether a local record was updated.
   */
  async function applyReported(node, payload) {
    if (!isRecord(payload)) return false
    const commissionId = typeof payload.commissionId === 'string' ? payload.commissionId : ''
    if (commissionId === '') return false
    const record = cache.get(commissionId)
    if (record === undefined || !remoteHelper.isClient(record)) return false
    const nodeId = remoteHelper.nodeOf(record)
    if (nodeId !== undefined && nodeId !== node.id) return false
    await applyStatus.applyRemoteStatus({
      cache,
      commissionJobs,
      node: /** @type {StatusPolicyNode} */ (node),
      record,
      status: payload,
      controller,
      fileUploads,
      attachments,
      fs,
      protocols: fileProtocols,
      limits: localLimits(),
      policy: /** @type {object} */ (nodes.statusPolicyOf(node)),
    })
    return true
  }

  /**
   * One reconciliation pass for a node's open commissions. Shared by the p2p
   * poller and the Guild Server SSE `ready` hook.
   * @param {RemoteNode} node - remote node config.
   * @returns {Promise<ReconcileResult>} whether
   *   the pass reached the peer. Fire-and-forget callers can ignore the result;
   *   transports that surface link state (the p2p poller) read `{ ok: false }`.
   */
  async function reconcile(node) {
    const open = cache.all().filter(record =>
      remoteHelper.isClient(record)
      && remoteHelper.nodeOf(record) === node.id
      && (record.status === records.RECORD_STATUS.InProgress || record.status === records.RECORD_STATUS.Unknown))
    if (open.length === 0) return { ok: true }
    try {
      const body = await nodes.reconcile(node, open.map(record => ({
        commissionId: String(record.id),
      })))
      const commissions = isRecord(body) && Array.isArray(body.commissions)
        ? body.commissions
        : []
      for (const status of commissions) {
        if (status?.status === 'missing') {
          logger?.warn?.(
            `session-guild: 节点 "${node.id}" 无法读取委托 ${String(status?.commissionId ?? '?')}：`
            + `${String(status?.code ?? 'missing')} ${String(status?.error ?? '')}`.trim(),
          )
          continue
        }
        const record = cache.get(String(status?.commissionId))
        if (record === undefined) continue
        try {
          await applyStatus.applyRemoteStatus({
            cache,
            commissionJobs,
            node: /** @type {StatusPolicyNode} */ (node),
            record,
            status,
            controller,
            fileUploads,
            attachments,
            fs,
            protocols: fileProtocols,
            limits: localLimits(),
            policy: /** @type {object} */ (nodes.statusPolicyOf(node)),
          })
        } catch (error) {
          logger?.warn?.(`session-guild: 无法应用来自节点 "${node.id}" 的委托 ${String(record.id)}：${common.errorText(error)}`)
        }
      }
      return { ok: true }
    } catch (error) {
      logger?.warn?.(`session-guild: 与节点 "${node.id}" 对账失败：${String(error)}`)
      return { ok: false, error }
    }
  }

  return { registerTransport, start, close, ensure, stateOf, applyReported, reconcile }
}

export const inbox = Object.freeze({ createPeerInbox })
