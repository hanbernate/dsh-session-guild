/**
 * Local implementation tool operations, keyed by tool file basename.
 * @module dsh-session-guild/lib/local/localTool
 */

import { append } from './tools/append.js'
import { collect } from './tools/collect.js'
import { listCommissions } from './tools/list-commissions.js'
import { listWorkspaces } from './tools/list-workspaces.js'
import { publish } from './tools/publish.js'
import { report } from './tools/report.js'
import { resume } from './tools/resume.js'

export const localTool = Object.freeze({
  append: append.appendLocalCommission,
  collect: collect.refreshLocalCommission,
  listCommissions: listCommissions.observeLocalCommission,
  listWorkspaces: listWorkspaces.listLocalWorkspaces,
  publish: publish.publishLocalCommission,
  report: report.reportLocalCommission,
  resume: resume.resumeLocalCommission,
})
