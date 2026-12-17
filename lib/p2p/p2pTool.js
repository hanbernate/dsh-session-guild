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
  append: append.appendP2PQuest,
  collect: collect.refreshP2PQuest,
  listCommissions: listCommissions.observeP2PQuest,
  listWorkspaces: listWorkspaces.listP2PWorkspaces,
  publish: publish.publishP2PQuest,
  report: report.reportP2PQuest,
  resume: resume.resumeP2PQuest,
  transfer: transfer.exportP2PFiles,
})
