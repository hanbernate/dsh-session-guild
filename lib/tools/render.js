/**
 * Shared helpers for the Guild tools' `output.render` functions.
 *
 * Each tool owns its renderer in its own module; this module only builds the
 * standard blocks (optional prompt text, then mandatory result JSON) and the
 * shared remote-artifact prompt.
 * @module dsh-session-guild/lib/tools/render
 */

/**
 * Build the standardized render blocks.
 * @param {object} value - validated public result.
 * @param {string} [hint] - model prompt for facts the result JSON cannot carry.
 * @returns {object[]} the optional prompt block followed by the result JSON block.
 */
function resultBlocks(value, hint) {
  const blocks = []
  if (hint !== undefined && hint !== '') blocks.push({ type: 'text', text: hint })
  blocks.push({ type: 'text', text: JSON.stringify(value) })
  return blocks
}

/** Prompt for artifact paths that live remotely and were not transferred. */
function remoteArtifactsHint(artifacts, remote) {
  if (remote !== true || !Array.isArray(artifacts) || artifacts.length === 0) return undefined
  return '报告中的交付产物位于远端机器上，文件未跨机传输。'
}

export const render = Object.freeze({
  resultBlocks,
  remoteArtifactsHint,
})
