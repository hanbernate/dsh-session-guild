/**
 * In-process delivery lease for one commission's append/report critical work.
 *
 * `guild_append` (commissionClient Session) and `guild_report` (commissionAgent
 * Session) mutate the same in-memory cache record but are serialized by the
 * host only within their own Session. Instead of a blocking mutex, an operation
 * atomically claims a short-lived `operation` lease on the record before it
 * awaits delivery; a conflicting append/report sees the lease and fails fast
 * with an explicit retryable refusal, so neither caller ever waits on the
 * other and unrelated commissions are unaffected.
 *
 * The claim and every state transition are synchronous cache calls, so they are
 * atomic on the JavaScript event loop. The lease is never written into a
 * durable `guild.commission` / `guild.report` block and a cold rebuild drops it.
 * @module dsh-session-guild/lib/runtime/commission-operation
 */

import { randomUUID } from 'node:crypto'

/** @typedef {import('../../types/domain.js').CommissionRecord} CommissionRecord */
/** @typedef {import('../../types/domain.js').OperationLease} OperationLease */
/** @typedef {import('./cache.js').CommissionCache} CommissionCache */
/** @typedef {'append' | 'report'} OperationKind */

/** Operation kinds that can hold a lease.
 * @type {Readonly<{ Append: 'append', Report: 'report' }>} */
const COMMISSION_OPERATION = Object.freeze({
  Append: 'append',
  Report: 'report',
})

/**
 * Read the validated operation lease of a record, when one is active.
 * @param {CommissionRecord | undefined} record - cache record.
 * @returns {OperationLease | undefined}
 */
function of(record) {
  const operation = record?.operation
  if (operation === null || typeof operation !== 'object') return undefined
  if (operation.kind !== COMMISSION_OPERATION.Append && operation.kind !== COMMISSION_OPERATION.Report) {
    return undefined
  }
  if (typeof operation.token !== 'string' || operation.token === '') return undefined
  return {
    kind: operation.kind,
    token: operation.token,
    ...(Number.isSafeInteger(operation.round) && operation.round > 0 ? { round: operation.round } : {}),
  }
}

/**
 * Claim the record for one operation. Must be called synchronously after the
 * caller has validated the same record state; `changes` are written in the
 * same atomic patch (used to reopen the round together with the lease).
 * @param {CommissionCache} cache - commission cache.
 * @param {string} commissionId - commission id.
 * @param {{ kind: OperationKind, round: number }} operation - Operation identity.
 * @param {Partial<CommissionRecord>} [changes] - state changes committed with the claim.
 * @returns {string} lease token to pass to {@link end}.
 */
function begin(cache, commissionId, operation, changes = {}) {
  const current = cache.get(commissionId)
  if (current === undefined) throw new Error(`委托 ${String(commissionId)} 已不在缓存中，无法开始操作`)
  if (of(current) !== undefined) throw new Error(`委托 ${String(commissionId)} 正有另一个操作在处理中`)
  const token = randomUUID()
  cache.patch(commissionId, {
    ...changes,
    operation: { kind: operation.kind, round: operation.round, token },
  })
  return token
}

/**
 * Release the lease if this operation still owns it. A completed operation
 * clears the lease in its final state patch, so the fallback call from a
 * `finally` block is normally a no-op; it must never clear a newer operation's
 * lease.
 * @param {CommissionCache} cache - commission cache.
 * @param {string} commissionId - commission id.
 * @param {string} token - token returned by {@link begin}.
 * @returns {boolean} whether this call released the lease.
 */
function end(cache, commissionId, token) {
  const current = cache.get(commissionId)
  if (current?.operation?.token !== token) return false
  cache.patch(commissionId, { operation: undefined })
  return true
}

export const commissionOperation = Object.freeze({
  COMMISSION_OPERATION,
  of,
  begin,
  end,
})
