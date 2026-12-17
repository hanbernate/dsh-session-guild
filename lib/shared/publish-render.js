/**
 * Durable `guild.commission` record carried by a publish result.
 *
 * This block is plugin state, not commissionClient output: implementations build
 * it from their internal record, the tool's `projectContent` appends it after
 * the compact result JSON, and the cache rebuild folds it back from
 * `Session.deriveMessages()` after a restart.
 * @module dsh-session-guild/lib/shared/publish-render
 */

import { records } from './records.js'

/**
 * Whether a publish result kept the commission on this node's own workspace.
 * @param {object} value - internal publish result.
 * @returns {boolean} true for the local implementation.
 */
function isLocalPublish(value) {
  return value.implementation === 'local'
}

/**
 * The machine-readable `guild.commission` block for one publish result.
 * @param {object} value - internal publish result (may include fields removed
 *   from the commissionClient-facing output schema).
 * @returns {{ type: 'text', text: string }} content block.
 */
function publishCommissionBlock(value) {
  return records.recordBlock(records.recordOf({
    kind: records.RECORD_KIND.Commission,
    commissionId: value.commissionId,
    clientSessionId: value.clientSessionId,
    ...(value.sessionId === undefined ? {} : { commissionSessionId: value.sessionId }),
    workspace: value.workspace,
    workspacePath: value.path,
    sandboxPermission: value.sandboxPermission,
    ...(value.group === undefined ? {} : { group: value.group }),
    ...(value.access === undefined ? {} : { access: value.access }),
    // Publish results carry no explicit delivery; append results do, so the
    // durable block records how the round's report will actually arrive.
    delivery: value.delivery === 'job' || value.delivery === 'prompt' || value.delivery === 'remote'
      ? value.delivery
      : value.jobId === undefined
        ? (isLocalPublish(value) ? 'prompt' : 'remote')
        : 'job',
    round: value.round,
    ...(value.implementation === undefined ? {} : { implementation: value.implementation }),
    ...(value.extra === undefined ? {} : { extra: value.extra }),
    ...(value.jobId === undefined ? {} : { jobId: value.jobId }),
    ...(value.selection === undefined ? {} : { selection: value.selection }),
    ...(value.files === undefined ? {} : { files: value.files }),
    ...(value.node === undefined
      ? {}
      : {
          remote: {
            role: 'client',
            node: value.node,
            nodeName: value.nodeName,
            commissionId: value.commissionId,
          },
        }),
  }))
}

/** Public helpers and constants for this module. */
export const publishRender = Object.freeze({
  publishCommissionBlock,
})
