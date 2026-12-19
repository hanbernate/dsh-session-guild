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

const DELIVERY_MODES = new Set(['job', 'prompt', 'remote'])

/**
 * The machine-readable `guild.commission` block for one publish result.
 * @param {Record<string, unknown>} value - internal publish result (may include fields removed
 *   from the commissionClient-facing output schema).
 * @returns {{ type: 'text', text: string }} content block.
 */
function publishCommissionBlock(value) {
  const delivery = value.delivery
  return records.recordBlock(records.recordOf({
    kind: records.RECORD_KIND.Commission,
    commissionId: value.commissionId,
    clientSessionId: value.clientSessionId,
    ...(value.sessionId === undefined ? {} : { commissionSessionId: value.sessionId }),
    workspace: value.workspace,
    workspacePath: value.workspacePath ?? value.path,
    sandboxPermission: value.sandboxPermission,
    ...(typeof delivery === 'string' && DELIVERY_MODES.has(delivery) ? { delivery } : {}),
    round: value.round,
    ...(value.implementation === undefined ? {} : { implementation: value.implementation }),
    ...(value.extra === undefined ? {} : { extra: value.extra }),
    ...(value.jobId === undefined ? {} : { jobId: value.jobId }),
    ...(value.files === undefined ? {} : { files: value.files }),
  }))
}

/** Public helpers and constants for this module. */
export const publishRender = Object.freeze({
  publishCommissionBlock,
})
