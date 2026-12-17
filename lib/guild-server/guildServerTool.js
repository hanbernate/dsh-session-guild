/**
 * Aggregates the guild-server implementation tool operations into one
 * namespace, keyed by tool-file basename.
 * @module dsh-session-guild/lib/guild-server/guildServerTool
 */

import { append } from './tools/append.js'
import { collect } from './tools/collect.js'
import { listCommissions } from './tools/list-commissions.js'
import { listWorkspaces } from './tools/list-workspaces.js'
import { publish } from './tools/publish.js'
import { report } from './tools/report.js'
import { resume } from './tools/resume.js'

export const guildServerTool = Object.freeze({
  append: append.appendServerQuest,
  collect: collect.refreshServerQuest,
  listCommissions: listCommissions.observeServerQuest,
  listWorkspaces: listWorkspaces.listServerWorkspaces,
  publish: publish.publishServerQuest,
  report: report.reportServerQuest,
  resume: resume.resumeServerQuest,
})
