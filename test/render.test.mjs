/**
 * Tool renderers are pure functions, so every output branch is covered here
 * without constructing a host or driving a commission.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { render as renderAppend } from '../lib/tools/append.js'
import { render as renderCollect } from '../lib/tools/collect.js'
import { render as renderListCommissions } from '../lib/tools/list-commissions.js'
import { render as renderListWorkspaces } from '../lib/tools/list-workspaces.js'
import { render as renderPublishCommission } from '../lib/tools/publish-commission.js'
import { createReportTool, render as renderReport } from '../lib/tools/report.js'
import { render as renderResume } from '../lib/tools/resume.js'

const reportTool = createReportTool({})

/** Assert the result JSON is the last block and return the parsed value. */
function resultJson(blocks) {
  const last = blocks.at(-1)
  assert.equal(last?.type, 'text')
  return JSON.parse(last.text)
}

test('renderListWorkspaces returns only the result JSON', () => {
  const value = {
    workspaces: [
      { id: 'w-a', title: 'alpha', path: '/ws/a', current: true, implementation: 'local' },
      { id: 'v-video', title: 'video', current: false, implementation: 'guild-server', node: 'winbox' },
    ],
    nodes: [{
      id: 'winbox',
      name: 'WinBox',
      url: 'https://winbox.example',
      groups: ['render-team', 'ops'],
      implementation: 'guild-server',
    }],
    implementations: [{ implementation: 'local', kind: 'local' }],
  }
  const blocks = renderListWorkspaces({}, value)
  assert.equal(blocks.length, 1)
  assert.deepEqual(resultJson(blocks), value)
})

test('renderListWorkspaces does not translate an empty list', () => {
  const value = { workspaces: [], localError: 'no registry' }
  const blocks = renderListWorkspaces({}, value)
  assert.equal(blocks.length, 1)
  assert.deepEqual(resultJson(blocks), value)
})

test('renderPublishCommission serializes the result as compact JSON', () => {
  const value = { commission: { commissionId: 'c1', status: 'in_progress' } }
  const blocks = renderPublishCommission({}, value)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].text, JSON.stringify(value))
})

test('renderListCommissions keeps commissionId and all public fields in JSON', () => {
  const value = {
    commissions: [{
      commissionId: 'c1',
      title: '评审 diff',
      workspace: 'beta',
      status: 'completed',
      round: 2,
      selection: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
      extra: { nodeName: 'winbox' },
      files: [{ name: 'a.txt' }, { name: 'b.txt' }],
      group: 'render-team',
      access: { owner: 'rwx', group: 'r-x', other: '---' },
    }],
  }
  const blocks = renderListCommissions({}, value)
  assert.equal(blocks.length, 1)
  assert.deepEqual(resultJson(blocks), value)
})

test('renderListCommissions does not translate an empty list', () => {
  const value = { commissions: [] }
  const blocks = renderListCommissions({}, value)
  assert.equal(blocks.length, 1)
  assert.deepEqual(resultJson(blocks), value)
})

test('renderCollect returns only JSON for local artifacts', () => {
  const value = {
    commission: {
      commissionId: 'c1',
      title: '评审',
      workspace: 'beta',
      status: 'completed',
      round: 2,
      jobId: 'job-1',
      notes: ['注意一', '注意二'],
    },
    report: {
      commissionId: 'c1',
      round: 2,
      outcome: 'completed',
      summary: '完成',
      files: [{ name: 'a.txt', bytes: 10, location: { protocol: 'local' } }],
      artifacts: [{ path: '/tmp/out.txt', artifactLine: '/tmp/out.txt（5 B）' }],
    },
  }
  const blocks = renderCollect({}, value)
  assert.equal(blocks.length, 1)
  assert.deepEqual(resultJson(blocks), value)
})

test('renderCollect prepends a remote artifact hint before the JSON', () => {
  const value = {
    commission: {
      commissionId: 'c1',
      title: '评审',
      workspace: 'beta',
      status: 'completed',
      round: 1,
      extra: { nodeName: 'winbox' },
    },
    report: {
      commissionId: 'c1',
      round: 1,
      outcome: 'completed',
      summary: '完成',
      artifacts: [{ path: '/tmp/out.txt', artifactLine: '/tmp/out.txt（5 B）' }],
    },
  }
  const blocks = renderCollect({}, value)
  assert.equal(blocks.length, 2)
  assert.match(blocks[0].text, /远端机器/)
  assert.match(blocks[0].text, /文件未跨机传输/)
  assert.deepEqual(resultJson(blocks), value)
})

test('renderAppend serializes the result as compact JSON', () => {
  const value = { commission: { commissionId: 'c1', status: 'in_progress' }, delivered: true }
  const blocks = renderAppend({}, value)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].text, JSON.stringify(value))
})

test('renderResume returns the result JSON for empty and restored lists', () => {
  const empty = renderResume({}, { resumed: [] })
  assert.equal(empty.length, 1)
  assert.deepEqual(resultJson(empty), { resumed: [] })

  const value = {
    resumed: [
      {
        commission: { commissionId: 'c1', title: '评审', status: 'in_progress', round: 1, notes: ['n1', 'n2'] },
        restored: true,
        delivered: true,
      },
      {
        commission: { commissionId: 'c2', title: 'c2', status: 'in_progress', round: 1 },
        restored: false,
        delivered: false,
      },
    ],
  }
  const blocks = renderResume({}, value)
  assert.equal(blocks.length, 1)
  assert.deepEqual(resultJson(blocks), value)
})

test('renderReport returns the result JSON without translating the receipt', () => {
  const value = {
    delivered: true,
    delivery: 'prompt',
    settled: false,
    to: 'S1',
    commissionId: 'c1',
    round: 1,
    outcome: 'completed',
    note: '任务已结束。',
  }
  const blocks = renderReport({ summary: ' 已完成 ' }, value)
  assert.equal(blocks.length, 1)
  assert.deepEqual(resultJson(blocks), value)
})

test('renderReport prepends only the remote artifact hint', () => {
  const value = {
    delivered: true,
    delivery: 'remote',
    settled: false,
    to: 'S1',
    commissionId: 'c1',
    round: 2,
    outcome: 'completed',
    artifacts: [{ path: '/tmp/out', artifactLine: '/tmp/out' }],
  }
  const blocks = renderReport({ summary: '第二轮完成' }, value)
  assert.equal(blocks.length, 2)
  assert.match(blocks[0].text, /远端机器/)
  assert.match(blocks[0].text, /文件未跨机传输/)
  assert.deepEqual(resultJson(blocks), value)
})

test('guild_report projectContent appends the durable record block', () => {
  const tool = reportTool
  const args = { summary: ' 已完成 ' }
  const value = {
    delivered: true,
    delivery: 'prompt',
    settled: false,
    to: 'S1',
    commissionId: 'c1',
    round: 1,
    outcome: 'completed',
    artifacts: [{ path: '/tmp/out', artifactLine: '/tmp/out（5 B）' }],
  }
  const rendered = tool.output.render(args, value)
  const content = tool.projectContent({ arguments: args }, { isError: false, value, content: rendered })
  assert.equal(content.length, rendered.length + 1)
  const record = JSON.parse(content.at(-1).text)
  assert.deepEqual(record, {
    kind: 'guild.report',
    commissionId: 'c1',
    round: 1,
    outcome: 'completed',
    summary: '已完成',
    artifacts: [{ path: '/tmp/out', artifactLine: '/tmp/out' }],
  })
  assert.equal(tool.projectContent({ arguments: args }, { isError: true, content: [] }), undefined)
})
