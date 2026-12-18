/**
 * One link per peer, plus the reconciliation and on-demand refresh used by
 * `guild_collect`. The same link carries both directions of a guild-server
 * commission: the initiating node receives `commission.reported`, and the receiving node
 * receives `commission.assigned` / `commission.appended` / `commission.resumed` /
 * `blob.uploaded` from the Guild Server.
 *
 * Links start for peers with `autoConnect` (the default) and are also started
 * on demand when a commission is published. Link state is observable for notes; it
 * never changes a commission's status by itself. A down link means "we cannot hear
 * the peer right now", not "the commission failed".
 * @module dsh-session-guild/lib/runtime/inbox
 */

import { files } from '../shared/files.js'
import { records } from '../shared/records.js'
import { remoteHelper } from '../shared/remote-helper.js'
import { applyStatus } from '../shared/apply-status.js'
import { link as peerLink } from './link.js'
import { RemoteNodeError } from '../shared/protocol.js'
import { common } from '../shared/common.js'

/**
 * @param {{
 *   settings: object,
 *   nodes: object,
 *   cache: object,
 *   commissionJobs: object,
 *   identity: object,
 *   logger?: object,
 *   controller?: object,
 *   fileUploads?: object,
 *   attachments?: object,
 *   fs?: object,
 *   serverControl?: object,
 *   fileProtocols?: object,
 * }} deps
 */
function createPeerInbox({
  settings,
  nodes,
  cache,
  commissionJobs,
  identity,
  logger,
  controller,
  fileUploads,
  attachments,
  fs,
  serverControl,
  fileProtocols,
}) {
  /** peerId -> link */
  const links = new Map()
  /** peerId -> last state (links keep their own too). */
  const states = new Map()
  /** Local receive limits: never inferred from the peer. */
  const localLimits = () => ({
    ...files.fileLimitsOf(settings.receiver),
    maxArtifacts: settings.receiver?.maxArtifacts ?? 50,
  })

  /** Open (or reuse) one peer's link. */
  function ensure(peer) {
    const existing = links.get(peer.id)
    if (existing !== undefined) {
      existing.start()
      return existing
    }
    const link = peerLink.createPeerLink({
      peer,
      auth: identity,
      logger,
      onEvent: payload => applyEvent(peer, payload),
      onReady: () => afterReady(peer),
      onState: state => states.set(peer.id, state),
    })
    links.set(peer.id, link)
    link.start()
    return link
  }

  /**
   * One `ready` frame: announce this node's workspaces to a Guild Server,
   * then reconcile open commissions. The two steps are independent: an old Guild Server
   * without `POST /workspaces` answers 404, which is logged and ignored, and
   * reconciliation still runs.
   * @param {object} peer - peer config.
   */
  async function afterReady(peer) {
    const reported = nodes.reportWorkspaces(peer)
    const announced = reported === undefined
      ? undefined
      : reported.catch(error => {
          logger?.warn?.(
            `session-guild: 无法向 Guild Server "${peer.id}" 上报工作区：${common.errorText(error)}`,
          )
        })
    await reconcile(peer)
    await announced
  }

  /** Start every auto-connect peer. */
  function start() {
    for (const peer of nodes.configured()) {
      if (peer.autoConnect === false) continue
      ensure(peer)
    }
  }

  /** Abort every link (plugin disposal / config reload). */
  function close() {
    for (const link of links.values()) link.close()
    links.clear()
  }

  /** Last link state for a peer, for notes. */
  function stateOf(peerId) {
    const id = String(peerId ?? '')
    return links.get(id)?.state() ?? states.get(id)
  }

  /**
   * Apply one streamed report event. File download/staging makes this async, so
   * events are serialized per inbox: a burst of reports cannot interleave two
   * deliveries to the same session.
   */
  let applyChain = Promise.resolve()
  function applyEvent(peer, payload) {
    const run = async () => {
      if (payload === null || typeof payload !== 'object') return false
      const type = typeof payload.type === 'string' ? payload.type : ''
      // Downlink for the receiving node: the Guild Server pushes the commission over the
      // same event link this node opened. The Guild Server is authenticated by the
      // stream; `commissionId` is the only identifier, so the local ledger owns the
      // commission -> session mapping.
      if (type === 'commission.assigned' || type === 'commission.appended'
        || type === 'commission.resumed' || type === 'blob.uploaded') {
        if (nodes.implementationOfNode(peer) !== 'server' || serverControl === undefined) return false
        return await serverControl.acceptServerEvent(peer, payload)
      }
      if (type !== 'commission.reported') return false
      const commissionId = typeof payload.commissionId === 'string' ? payload.commissionId : ''
      if (commissionId === '') return false
      const record = cache.get(commissionId)
      if (record === undefined || !remoteHelper.isClient(record)) return false
      const nodeId = remoteHelper.nodeOf(record)
      if (nodeId !== undefined && nodeId !== peer.id) return false
      return await applyStatus.applyRemoteStatus({
        cache,
        commissionJobs,
        peer,
        record,
        status: payload,
        controller,
        fileUploads,
        attachments,
        fs,
        protocols: fileProtocols,
        limits: localLimits(),
      })
    }
    applyChain = applyChain.then(run).catch(error => {
      logger?.warn?.(`session-guild: 无法应用来自节点 "${peer.id}" 的回报：${String(error?.stack ?? error)}`)
      return false
    })
    return applyChain
  }

  /**
   * One reconciliation pass for a peer's open commissions. Used after every
   * reconnect, so a report that arrived while the link was down is not lost.
   * @param {object} peer - peer config.
   */
  async function reconcile(peer) {
    const open = cache.all().filter(record =>
      remoteHelper.isClient(record)
      && remoteHelper.nodeOf(record) === peer.id
      && (record.status === records.RECORD_STATUS.InProgress || record.status === records.RECORD_STATUS.Unknown))
    if (open.length === 0) return
    try {
      const body = await nodes.reconcile(peer, open.map(record => ({
        commissionId: String(record.id),
      })))
      for (const status of Array.isArray(body?.commissions) ? body.commissions : []) {
        if (status?.status === 'missing') {
          // A successful batch envelope can carry a failed item: `status` is
          // `missing` and the item-level code/error explain why. It is not a
          // terminal commission state, so keep the commission in_progress and try again
          // on the next reconcile.
          logger?.warn?.(
            `session-guild: 节点 "${peer.id}" 无法读取委托 ${String(status?.commissionId ?? '?')}：`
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
            peer,
            record,
            status,
            controller,
            fileUploads,
            attachments,
            fs,
            protocols: fileProtocols,
            limits: localLimits(),
          })
        } catch (error) {
          // One commission's file transfer must not block the rest of the batch;
          // this commission stays in_progress and the next pass retries it.
          logger?.warn?.(`session-guild: 无法应用来自节点 "${peer.id}" 的委托 ${String(record.id)}：${common.errorText(error)}`)
        }
      }
    } catch (error) {
      // The link state already says offline/unauthorized; reconciliation retries
      // on the next `ready`, and `guild_collect` can also force it.
      logger?.warn?.(`session-guild: 与节点 "${peer.id}" 对账失败：${String(error)}`)
    }
  }

  /**
   * Force one status read for a record (used by `guild_collect`).
   * Never throws: a failure is returned as a note so the tool can still show
   * the rest of the commission list.
   * @param {object} record - remote commission record.
   * @returns {Promise<string | undefined>} a note when the peer cannot be read.
   */
  async function refresh(record) {
    let peer
    try {
      peer = nodes.nodeOfRecord(record)
    } catch (error) {
      return error instanceof RemoteNodeError ? error.message : String(error)
    }
    let status
    try {
      status = await nodes.status(peer, record)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof RemoteNodeError && error.code === 'not-found') {
        return `远端节点「${peer.name}」没有这条委托：${message}。本地记录保持 in_progress；如果它确实已不存在，请以远端台账为准。`
      }
      return `远端节点「${peer.name}」暂时不可达：${message}。委托仍保持 in_progress；链路恢复后会自动对账，也可以稍后再用 guild_collect 重试。`
    }
    try {
      await applyStatus.applyRemoteStatus({
        cache,
        commissionJobs,
        peer,
        record,
        status,
        controller,
        fileUploads,
        attachments,
        fs,
        protocols: fileProtocols,
        limits: localLimits(),
      })
      return undefined
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return `远端报告已取到，但文件投递失败：${message}。委托保持 in_progress，链路恢复/再次 collect 时会重试。`
    }
  }

  return { start, close, ensure, stateOf, reconcile, refresh, applyEvent }
}

export const inbox = Object.freeze({ createPeerInbox })
