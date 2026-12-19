/**
 * Direct plugin-to-plugin implementation tool operations, keyed by tool file basename.
 * @module dsh-session-guild/lib/p2p/p2pTool
 */

import { append } from './tools/append.js'
import { collect } from './tools/collect.js'
import { listCommissions } from './tools/list-commissions.js'
import { listWorkspaces } from './tools/list-workspaces.js'
import { publish } from './tools/publish.js'
import { report } from './tools/report.js'
import { resume } from './tools/resume.js'
import { transfer } from './tools/transfer.js'

/**
 * @typedef {Readonly<{
 *   append: typeof import('./tools/append.js').append.appendP2PCommission,
 *   collect: typeof import('./tools/collect.js').collect.refreshP2PCommission,
 *   listCommissions: typeof import('./tools/list-commissions.js').listCommissions.observeP2PCommission,
 *   listWorkspaces: typeof import('./tools/list-workspaces.js').listWorkspaces.listP2PWorkspaces,
 *   publish: typeof import('./tools/publish.js').publish.publishP2PCommission,
 *   report: typeof import('./tools/report.js').report.reportP2PCommission,
 *   resume: typeof import('./tools/resume.js').resume.resumeP2PCommission,
 *   transfer: typeof import('./tools/transfer.js').transfer.exportP2PFiles,
 * }>} P2PToolMap
 */

/** @type {P2PToolMap} */
export const p2pTool = Object.freeze({
  append: append.appendP2PCommission,
  collect: collect.refreshP2PCommission,
  listCommissions: listCommissions.observeP2PCommission,
  listWorkspaces: listWorkspaces.listP2PWorkspaces,
  publish: publish.publishP2PCommission,
  report: report.reportP2PCommission,
  resume: resume.resumeP2PCommission,
  transfer: transfer.exportP2PFiles,
})
