/**
 * The tool renderers are pure functions, so every output branch is covered
 * here without constructing a host or driving a commission.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  renderAppend,
  renderCollect,
  renderListCommissions,
  renderListWorkspaces,
  renderPublishCommission,
  renderReport,
  renderResume,
} from '../lib/tools/render.js'

/** The single text block returned by a list/collect/resume renderer. */
function text(blocks) {
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'text')
  return blocks[0].text
}

test('renderListWorkspaces renders local, remote and node rows', () => {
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
  }
  assert.equal(text(renderListWorkspaces({}, value)),
    '* [本机] alpha → /ws/a\n'
    + '- [WinBox] video (winbox/v-video)\n'
    + '\n远端节点：\n'
    + '- WinBox (winbox) https://winbox.example [guild-server]，组：render-team、ops')
})

test('renderListWorkspaces reports local errors, empty lists and bare nodes', () => {
  assert.equal(text(renderListWorkspaces({}, { workspaces: [] })), '没有已注册的工作区。')
  assert.equal(
    text(renderListWorkspaces({}, {
      localError: 'no registry',
      workspaces: [{ id: 'w', title: 'third', current: false, implementation: 'p2p' }],
    })),
    '本机工作区不可用：no registry\n\n- [p2p] third',
  )
  assert.equal(
    text(renderListWorkspaces({}, {
      workspaces: [],
      nodes: [{ id: 'n', name: 'N', url: 'https://n.example' }],
    })),
    '没有已注册的工作区。\n\n远端节点：\n- N (n) https://n.example',
  )
})

test('renderPublishCommission serializes the result as compact JSON', () => {
  const value = { commission: { commissionId: 'c1', status: 'in_progress' } }
  assert.deepEqual(renderPublishCommission({}, value), [{ type: 'text', text: JSON.stringify(value) }])
})

test('renderAppend serializes the result as compact JSON', () => {
  const value = { commission: { commissionId: 'c1', status: 'in_progress' }, delivered: true }
  assert.deepEqual(renderAppend({}, value), [{ type: 'text', text: JSON.stringify(value) }])
})

test('renderListCommissions returns a stable empty message', () => {
  assert.equal(text(renderListCommissions({}, { commissions: [] })), '当前没有委托。')
})

test('renderListCommissions names provider, model and reasoningEffort directly', () => {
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
  assert.equal(text(renderListCommissions({}, value)),
    '✔ 评审 diff → beta @winbox（已完成，第 2 轮，'
    + '模型 provider=opencode-go，model=deepseek-v4.1-flash，reasoningEffort=high，'
    + '2 个文件，ACL render-team/rwxr-x---）')
})

test('renderListCommissions marks states and omits an absent selection effort', () => {
  const value = {
    commissions: [
      {
        commissionId: 'c1', title: '等待', workspace: 'beta', status: 'in_progress', round: 1,
        extra: { node: 'renderbox' },
      },
      {
        commissionId: 'c2', title: '拒绝', workspace: 'beta', status: 'declined', round: 1,
        archived: true, running: true,
      },
      {
        commissionId: 'c3', title: '失败', workspace: 'beta', status: 'failed', round: 1,
        selection: { provider: 'opencode-go', model: 'mimo-v2.6-flash' },
      },
    ],
  }
  assert.equal(text(renderListCommissions({}, value)),
    '◌ 等待 → beta @renderbox（等待中）\n'
    + '✕ 拒绝 → beta（已拒绝，已归档，执行中）\n'
    + '◌ 失败 → beta（失败，模型 provider=opencode-go，model=mimo-v2.6-flash）')
})

test('renderCollect renders a remote report with files, artifacts and notes', () => {
  const value = {
    commission: {
      commissionId: 'c1',
      title: '评审',
      workspace: 'beta',
      status: 'completed',
      round: 2,
      extra: { nodeName: 'winbox' },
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
  assert.equal(text(renderCollect({}, value)),
    '✔ 评审 → [winbox] beta（completed，第 2 轮）\n'
    + 'job: job-1\n'
    + '回传文件：a.txt [local]（10 B）\n'
    + '完成\n'
    + '交付产物（远端节点「winbox」上的路径，文件未跨机传输）：\n'
    + '- /tmp/out.txt（5 B）\n'
    + '注意：注意一；注意二')
})

test('renderCollect skips absent fields and labels local artifacts', () => {
  const value = {
    commission: { commissionId: 'c1', title: '运行中', workspace: 'beta', status: 'in_progress', round: 1 },
    report: {
      commissionId: 'c1',
      round: 1,
      outcome: 'completed',
      summary: '完成',
      artifacts: [{ path: '/tmp/a', artifactLine: '/tmp/a（2 B）' }],
    },
  }
  assert.equal(text(renderCollect({}, value)),
    '◌ 运行中 → beta（in_progress）\n'
    + '完成\n'
    + '交付产物（本机路径）：\n'
    + '- /tmp/a（2 B）')
})

test('renderResume renders empty and restored rows', () => {
  assert.equal(text(renderResume({}, { resumed: [] })), '没有需要继续的委托。')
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
  assert.equal(text(renderResume({}, value)),
    'c1 评审（已从归档恢复，已发送继续指令，n1；n2）\n'
    + 'c2（保持原会话，未发送继续指令）')
})

test('renderReport renders the prompt receipt and durable report block', () => {
  const blocks = renderReport({ summary: ' 已完成 ' }, {
    delivered: true,
    delivery: 'prompt',
    settled: false,
    to: 'S1',
    commissionId: 'c1',
    round: 1,
    outcome: 'completed',
  })
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].type, 'text')
  assert.equal(blocks[0].text, '摘要已作为消息投递给委托会话 S1，本轮委托已标记为 completed。')
  assert.deepEqual(JSON.parse(blocks[1].text), {
    kind: 'guild.report',
    commissionId: 'c1',
    round: 1,
    outcome: 'completed',
    summary: '已完成',
  })
})

test('renderReport renders a settled job with artifacts and the next round', () => {
  const blocks = renderReport({ summary: '第二轮完成' }, {
    delivered: true,
    delivery: 'job',
    settled: true,
    to: 'S1',
    commissionId: 'c1',
    round: 2,
    outcome: 'completed',
    jobId: 'job-1',
    artifacts: [{ path: '/tmp/out', artifactLine: '/tmp/out（5 B）' }],
  })
  assert.equal(blocks[0].text,
    '摘要已交给委托会话 S1 的后台任务 job-1，第 2 轮委托已标记为 completed。\n'
    + '交付产物（本机路径）：\n'
    + '- /tmp/out（5 B）')
  const record = JSON.parse(blocks[1].text)
  assert.equal(record.kind, 'guild.report')
  assert.equal(record.round, 2)
  assert.equal(record.outcome, 'completed')
  assert.equal(record.summary, '第二轮完成')
  assert.equal(record.artifacts[0].path, '/tmp/out')
})

test('renderReport names declined, remote and ledger delivery modes', () => {
  const declined = renderReport({ summary: ' 无法执行 ' }, {
    delivery: 'prompt',
    to: 'S1',
    commissionId: 'c1',
    round: 2,
    outcome: 'declined',
  })
  assert.equal(declined[0].text, '已把拒绝结果（第 2 轮）交给 S1：无法执行')
  assert.equal(JSON.parse(declined[1].text).outcome, 'declined')

  const remote = renderReport({ summary: '完成' }, {
    delivery: 'remote',
    to: 'S1',
    commissionId: 'c1',
    round: 1,
    outcome: 'completed',
    note: '链路正常。',
  })
  assert.equal(remote[0].text,
    '摘要已记录到本机委托账本（远端委托 c1），commissionClient 会通过链路或对账读取。链路正常。')

  const ledger = renderReport({ summary: '完成' }, {
    delivery: 'job',
    to: 'S1',
    commissionId: 'c1',
    round: 1,
    outcome: 'completed',
    note: '任务已结束。',
  })
  assert.equal(ledger[0].text,
    '摘要已记录到委托账本（commissionAgent c1），委托会话没有活跃的接收任务；任务已结束。它下次用 guild_collect 即可读到。')

  const remoteArtifacts = renderReport({ summary: '完成' }, {
    delivery: 'remote',
    to: 'S1',
    commissionId: 'c1',
    round: 1,
    outcome: 'completed',
    artifacts: [{ path: '/tmp/r', artifactLine: '/tmp/r（1 B）' }],
  })
  assert.match(remoteArtifacts[0].text, /交付产物（远端机器上的路径，文件未跨机传输）：/)
})
