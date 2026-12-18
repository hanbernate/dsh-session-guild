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
