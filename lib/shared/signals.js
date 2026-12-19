/**
 * Signals for writes that the caller's turn may cancel — or must not.
 *
 * The two factories are named by the guarantee they give:
 * - `commitSignal()`: never aborts; once the write has produced side effects it
 *   must finish (delivery to a Session that already exists, report summaries,
 *   observation, inbound receiver work).
 * - `turnSignal(exec)`: the caller's turn signal, aborting when the user stops
 *   the turn; for work that can still be abandoned before side effects exist
 *   (approvals, append delivery, resume, uploads before the create request).
 * @module dsh-session-guild/lib/shared/signals
 */

/** @typedef {import('../../types/host.js').ToolExec} ToolExec */

/**
 * A fresh, never-aborted signal for writes that must finish once side effects exist.
 * @returns {AbortSignal}
 */
const commitSignal = () => new AbortController().signal

/**
 * The caller's turn signal: aborts when the user stops that turn.
 * @param {ToolExec} exec - tool execution context.
 * @returns {AbortSignal | undefined} signal for work that may still be abandoned.
 */
const turnSignal = exec => exec.signal

/** Public helpers and constants for this module. */
export const signals = Object.freeze({
  commitSignal,
  turnSignal,
})
