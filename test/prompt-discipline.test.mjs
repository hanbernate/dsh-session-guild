/**
 * Model-facing prompts must default to asking the local user before reporting.
 * The confirmation step is skipped only when the delivered commission text
 * explicitly authorizes it.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { report } from '../lib/tools/report.js'

test('guild_report prompt defaults to local confirmation and names the explicit skip phrase', () => {
  const tool = report.createReportTool(/** @type {any} */ ({}))
  assert.match(tool.description, /工作完成不等于可以自动发送终态回报/)
  assert.match(tool.description, /默认先在本会话/)
  assert.match(tool.description, /无需确认，直接回报/)
})

test('receive and workflow skills carry the same default reporting discipline', async () => {
  const root = new URL('../skills/', import.meta.url)
  const receive = await readFile(new URL('guild-receive/SKILL.md', root), 'utf8')
  const workflow = await readFile(new URL('guild-workflow/SKILL.md', root), 'utf8')
  for (const text of [receive, workflow]) {
    assert.match(text, /无需确认，直接回报/)
    assert.match(text, /默认先/)
  }
})
