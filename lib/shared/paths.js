/**
 * Path helpers shared by workspace discovery and commission publishing.
 * @module dsh-session-guild/lib/shared/paths
 */

import { realpath } from 'node:fs/promises'
import { resolve as resolvePath } from 'node:path'
import { compat } from './compat.js'

/** @typedef {import('../../types/host.js').WorkingDirectoryService} WorkingDirectoryService */
/** @typedef {import('../../types/host.js').AgentLike} AgentLike */

/**
 * Resolve a path through `realpath`, falling back to lexical resolution for
 * paths that do not exist (or are not accessible).
 * @param {unknown} path - Candidate path.
 * @returns {Promise<string | undefined>} Absolute path, or undefined.
 */
async function canonical(path) {
  if (typeof path !== 'string' || path.length === 0) return undefined
  try {
    return await realpath(path)
  } catch {
    return resolvePath(path)
  }
}

/**
 * Compare two directories after resolving symlinks.
 * @param {unknown} left - First path.
 * @param {unknown} right - Second path.
 * @returns {Promise<boolean>} True when both resolve to the same directory.
 */
async function sameDirectory(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const [a, b] = await Promise.all([canonical(left), canonical(right)])
  return a !== undefined && b !== undefined && a === b
}

/**
 * Read the directory of the session behind a tool call.
 * @param {WorkingDirectoryService | undefined} workingDirectory - The workingDirectory service.
 * @param {AgentLike | undefined} agent - Tool execution agent.
 * @returns {string | undefined} The session cwd.
 */
function directoryOf(workingDirectory, agent) {
  return compat.directoryOf(workingDirectory, agent)
}

/** Public helpers and constants for this module. */
export const paths = Object.freeze({
  canonical,
  sameDirectory,
  directoryOf,
})
