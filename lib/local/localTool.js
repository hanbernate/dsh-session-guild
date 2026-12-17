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
  append: append.appendLocalQuest,
  collect: collect.refreshLocalQuest,
  listCommissions: listCommissions.observeLocalQuest,
  listWorkspaces: listWorkspaces.listLocalWorkspaces,
  publish: publish.publishLocalQuest,
  report: report.reportLocalQuest,
  resume: resume.resumeLocalQuest,
})
