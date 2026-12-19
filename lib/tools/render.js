/**
 * Shared helpers for the Guild tools' `output.render` functions.
 *
 * Each tool owns its renderer in its own module; this module only builds the
 * standard blocks (optional prompt text, then mandatory result JSON) and the
 * shared remote-artifact prompt.
 * @module dsh-session-guild/lib/tools/render
 */

/** @typedef {import('../../types/domain.js').CommissionRecord} CommissionRecord */
/** @typedef {import('../../types/domain.js').GuildContentBlock} GuildContentBlock */
/** @typedef {import('../../types/domain.js').GuildRuntime} GuildRuntime */
/** @typedef {import('../../types/host.js').SessionLike} SessionLike */

/**
 * Commission-cache operations used by the entry tools.
 * @typedef {{
 *   get(id: string): CommissionRecord | undefined
 *   byClient(sessionId: string): CommissionRecord[]
 *   byAgent(sessionId: string): CommissionRecord | undefined
 *   ensureClient(session: SessionLike): Promise<void>
 *   ensureAgent(session: SessionLike): Promise<void>
 * }} CommissionCache
 */

/**
 * Runtime as seen by the entry tools: the shared runtime plus its typed cache.
 * @typedef {GuildRuntime & { cache: CommissionCache }} ToolRuntime
 */

/**
 * One resolved implementation entry whose operation is narrowed to the
 * dispatch signature. The shared entry type keeps operations optional, so the
 * entry-tool layer states the selected operation explicitly.
 * @template {import('../../types/domain.js').OperationName} K
 * @typedef {import('../../types/domain.js').ImplementationEntry & {
 *   [P in K]-?: import('../../types/domain.js').BoundOperation<P>
 * }} ResolvedEntry
 */

/**
 * Build the standardized render blocks.
 * @param {unknown} value - validated public result.
 * @param {string} [hint] - model prompt for facts the result JSON cannot carry.
 * @returns {GuildContentBlock[]} the optional prompt block followed by the result JSON block.
 */
function resultBlocks(value, hint) {
  /** @type {GuildContentBlock[]} */
  const blocks = []
  if (hint !== undefined && hint !== '') blocks.push({ type: 'text', text: hint })
  blocks.push({ type: 'text', text: JSON.stringify(value) })
  return blocks
}

/**
 * Prompt for artifact paths that live remotely and were not transferred.
 * @param {unknown} artifacts - report artifacts, when the result has any.
 * @param {unknown} remote - whether the report came from a remote node.
 * @returns {string | undefined}
 */
function remoteArtifactsHint(artifacts, remote) {
  if (remote !== true || !Array.isArray(artifacts) || artifacts.length === 0) return undefined
  return '报告中的交付产物位于远端机器上，文件未跨机传输。'
}

export const render = Object.freeze({
  resultBlocks,
  remoteArtifactsHint,
})
