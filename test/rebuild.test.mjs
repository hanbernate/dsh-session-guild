/**
 * Cache rebuild from derived Session messages.
 *
 * The cache must rebuild without persisting anything, without scanning the
 * event log, and without prose regular expressions: only structured
 * `guild.commission` / `guild.report` blocks and the `report:<commissionId>` request
 * identity count.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cache as cacheModule } from '../lib/runtime/cache.js'

function userText(text) {
  return { role: 'user', content: [{ type: 'text', text }] }
}

function recordBlock(record) {
  return { type: 'text', text: JSON.stringify(record) }
}

function publishResult(callId, commissionId, commissionSessionId, workspace) {
  return {
    role: 'tool',
    toolCallId: callId,
    content: [
      { type: 'text', text: `交给「${workspace}」的新会话（${commissionSessionId}）` },
      recordBlock({
        kind: 'guild.commission',
        commissionId,
        clientSessionId: 'S1',
        commissionSessionId,
        workspace,
        workspacePath: `/ws/${workspace}`,
        sandboxPermission: 'read-only',
      }),
    ],
  }
}

function publishCall(callId, commission, title) {
  return {
    role: 'assistant',
    content: [{ type: 'tool-call', id: callId, name: 'guild_publish_commission', args: { commission, title } }],
  }
}

test('client cache rebuilds from message order and structured records only', async () => {
  const cache = cacheModule.createCommissionCache()
  const session = {
    id: 'S1',
    inheritedEventCount: 0,
    deriveMessages: () => [
      publishCall('call-1', 'second commission', 'second'),
      publishResult('call-1', 'q-2', 'S2b', 'beta'),
      // Prose that looks like the old marker must never create a record.
      userText('[guild commission #q-decoy client=S1 workspace=/ws/x]'),
      publishCall('call-2', 'first commission', ''),
      publishResult('call-2', 'q-1', 'S2a', 'alpha'),
      // Completion evidence: request identity only, no machine block.
      { role: 'user', source: { kind: 'user', rpcId: 'report:q-1' }, content: [{ type: 'text', text: 'done' }] },
    ],
  }

  await cache.ensureClient(session)

  const records = cache.byClient('S1')
  assert.deepEqual(records.map(record => record.id), ['q-2', 'q-1'], 'message order is the commission order')
  assert.equal(records[0].status, 'in_progress')
  assert.equal(cache.get('q-1').status, 'completed', 'report rpcId completes the commission')
  assert.equal(records[0].commissionSessionId, 'S2b')
  assert.equal(records[0].workspace, 'beta')
  assert.equal(records[0].sandboxPermission, 'read-only')
  assert.equal(records[0].commission, 'second commission')
  assert.equal(records[0].label, 'second')
  assert.equal(cache.get('q-1').label, 'first commission', 'an empty title falls back to the first commission line')
  assert.equal(cache.get('q-decoy'), undefined, 'no record comes from prose')
  assert.equal('publishedAt' in records[0], false, 'the commission timestamp is gone')
})

test('agent cache rebuilds from the delivered commission block and report result', async () => {
  const cache = cacheModule.createCommissionCache()
  const session = {
    id: 'S2',
    inheritedEventCount: 0,
    deriveMessages: () => [
      {
        role: 'user',
        content: [
          { type: 'text', text: '来自另一个工作区的委托：修一下' },
          recordBlock({
            kind: 'guild.commission',
            commissionId: 'q-1',
            clientSessionId: 'S1',
            commissionSessionId: 'S2',
            workspace: 'beta',
            workspacePath: '/ws/beta',
            sandboxPermission: 'read-only',
          }),
        ],
      },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call-9', name: 'guild_report', args: { summary: 'ok' } }] },
      {
        role: 'tool',
        toolCallId: 'call-9',
        content: [
          { type: 'text', text: '摘要已回报' },
          recordBlock({ kind: 'guild.report', commissionId: 'q-1' }),
        ],
      },
    ],
  }

  await cache.ensureAgent(session)

  const record = cache.byAgent('S2')
  assert.equal(record.id, 'q-1')
  assert.equal(record.clientSessionId, 'S1')
  assert.equal(record.workspacePath, '/ws/beta')
  assert.equal(record.status, 'completed')
})

test('the client cache keeps the model selection and the round across a rebuild', async () => {
  const cache = cacheModule.createCommissionCache()
  const session = {
    id: 'S1',
    inheritedEventCount: 0,
    deriveMessages: () => [{
      role: 'tool',
      toolCallId: 'call-1',
      content: [recordBlock({
        kind: 'guild.commission',
        commissionId: 'q-1',
        clientSessionId: 'S1',
        commissionSessionId: 'S2',
        workspace: 'beta',
        workspacePath: '/ws/beta',
        sandboxPermission: 'read-only',
        delivery: 'job',
        jobId: 'guild-commission-1',
        round: 2,
        extra: { selection: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } },
      })],
    }],
  }
  await cache.ensureClient(session)
  const record = cache.get('q-1')
  assert.equal(record.round, 2, 'a block that names a round keeps it')
  assert.deepEqual(record.extra.selection, {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'high',
  })
  assert.equal(record.delivery, 'job')
  assert.equal(record.jobId, 'guild-commission-1')
})

test('implementation extra data rebuilds verbatim', async () => {
  const cache = cacheModule.createCommissionCache()
  const session = {
    id: 'S1',
    inheritedEventCount: 0,
    deriveMessages: () => [
      {
        role: 'tool',
        toolCallId: 'call-1',
        content: [recordBlock({
          kind: 'guild.commission',
          commissionId: 'q-extra',
          clientSessionId: 'S1',
          commissionSessionId: 'S2',
          workspace: 'beta',
          workspacePath: '/ws/beta',
          sandboxPermission: 'read-only',
          round: 1,
          extra: { node: 'peer-a', nodeName: 'Peer A', custom: { retries: 2 } },
        })],
      },
    ],
  }
  await cache.ensureClient(session)
  assert.deepEqual(cache.get('q-extra').extra, {
    node: 'peer-a',
    nodeName: 'Peer A',
    custom: { retries: 2 },
  })
  assert.equal(cache.get('q-extra').remote, undefined)
})

test('a completed record is not downgraded by a later in-progress record', async () => {
  const cache = cacheModule.createCommissionCache()
  cache.add({ id: 'q-1', clientSessionId: 'S1', commissionSessionId: 'S2', status: 'completed' })
  cache.add({ id: 'q-1', clientSessionId: 'S1', commissionSessionId: 'S2', status: 'in_progress' })
  assert.equal(cache.get('q-1').status, 'completed')
})

test('forked sessions are skipped instead of inheriting the parent commissions', async () => {
  const cache = cacheModule.createCommissionCache()
  const forked = {
    id: 'S9',
    inheritedEventCount: 3,
    deriveMessages: () => [
      publishCall('call-1', 'x', 'x'),
      publishResult('call-1', 'q-1', 'S2', 'beta'),
    ],
  }
  await cache.ensureClient(forked)
  await cache.ensureAgent(forked)
  assert.deepEqual(cache.byClient('S9'), [])
  assert.equal(cache.byAgent('S9'), undefined)
})

test('a compacted-away publish result still yields a minimal completed record', async () => {
  const cache = cacheModule.createCommissionCache()
  const session = {
    id: 'S1',
    inheritedEventCount: 0,
    deriveMessages: () => [{
      role: 'user',
      source: { kind: 'user', rpcId: 'report:q-7' },
      content: [
        { type: 'text', text: '摘要' },
        recordBlock({ kind: 'guild.report', commissionId: 'q-7', commissionSessionId: 'S2' }),
      ],
    }],
  }
  await cache.ensureClient(session)
  const records = cache.byClient('S1')
  assert.equal(records.length, 1)
  assert.equal(records[0].id, 'q-7')
  assert.equal(records[0].commissionSessionId, 'S2')
  assert.equal(records[0].status, 'completed')
})

test('hosts without derived messages rebuild nothing instead of throwing', async () => {
  const cache = cacheModule.createCommissionCache()
  await cache.ensureClient({ id: 'S1' })
  await cache.ensureAgent({ id: 'S2' })
  assert.deepEqual(cache.byClient('S1'), [])
  assert.equal(cache.byAgent('S2'), undefined)
})

function commissionBlockOf(fields = {}) {
  return {
    kind: 'guild.commission',
    commissionId: 'q-events',
    clientSessionId: 'S1',
    commissionSessionId: 'S2',
    workspace: 'beta',
    workspacePath: '/ws/beta',
    sandboxPermission: 'read-only',
    round: 1,
    ...fields,
  }
}

function reportBlockOf(fields = {}) {
  return {
    kind: 'guild.report',
    commissionId: 'q-events',
    round: 1,
    ...fields,
  }
}

test('cache folds ask/accepted events, reportSeq dedupe, append answers, and declined feedback across rounds', async () => {
  const cache = cacheModule.createCommissionCache()
  const session = {
    id: 'S1',
    inheritedEventCount: 0,
    deriveMessages: () => [
      { role: 'tool', toolCallId: 'c0', content: [recordBlock(commissionBlockOf())] },
      { role: 'tool', toolCallId: 'c1', content: [recordBlock(reportBlockOf({ outcome: 'ask', reportSeq: 1, summary: '先确认 4K？', askedAt: 111 }))] },
      // Same reportSeq is ignored even if a later copy differs.
      { role: 'tool', toolCallId: 'c1b', content: [recordBlock(reportBlockOf({ outcome: 'ask', reportSeq: 1, summary: '重复旧问题' }))] },
      { role: 'tool', toolCallId: 'c2', content: [recordBlock(reportBlockOf({ outcome: 'accepted', reportSeq: 2, summary: '接受' }))] },
      { role: 'tool', toolCallId: 'c3', content: [recordBlock(reportBlockOf({ outcome: 'ask', reportSeq: 3, summary: '码率？', askedAt: 222 }))] },
      // A same-round commission block is the append answer: it clears the question only.
      { role: 'tool', toolCallId: 'c4', content: [recordBlock(commissionBlockOf({ round: 1 }))] },
      { role: 'tool', toolCallId: 'c5', content: [recordBlock(reportBlockOf({ outcome: 'completed', reportSeq: 4, summary: '第一轮结论' }))] },
      { role: 'tool', toolCallId: 'c6', content: [recordBlock(reportBlockOf({ outcome: 'completed', reportSeq: 4, summary: '重复终态' }))] },
      { role: 'tool', toolCallId: 'c7', content: [recordBlock(commissionBlockOf({ round: 2 }))] },
      { role: 'tool', toolCallId: 'c8', content: [recordBlock(reportBlockOf({
        round: 2,
        outcome: 'declined',
        reportSeq: 1,
        summary: '没有 GPU',
        suggestedWorkspace: 'win/w-audio',
        workspaceDescriptionUpdatedAt: '2026-12-20T00:00:00.000Z',
      }))] },
    ],
  }
  await cache.ensureClient(session)
  const record = cache.get('q-events')
  assert.equal(record.round, 2)
  assert.equal(record.status, 'declined')
  assert.equal(record.summary, '没有 GPU')
  assert.equal(record.suggestedWorkspace, 'win/w-audio')
  assert.equal(record.workspaceDescriptionUpdatedAt, '2026-12-20T00:00:00.000Z')
  assert.equal(record.question, undefined)
  assert.equal(record.reportSeq, 1, 'reportSeq restarts per round')

  // Inspect the intermediate state after the first round's accepted/ask/completed sequence.
  const mid = cacheModule.createCommissionCache()
  await mid.ensureClient({
    id: 'S1',
    inheritedEventCount: 0,
    deriveMessages: () => [
      { role: 'tool', toolCallId: 'c0', content: [recordBlock(commissionBlockOf())] },
      { role: 'tool', toolCallId: 'c1', content: [recordBlock(reportBlockOf({ outcome: 'ask', reportSeq: 1, summary: '先确认 4K？', askedAt: 111 }))] },
      { role: 'tool', toolCallId: 'c2', content: [recordBlock(reportBlockOf({ outcome: 'accepted', reportSeq: 2, summary: '接受' }))] },
      { role: 'tool', toolCallId: 'c3', content: [recordBlock(reportBlockOf({ outcome: 'ask', reportSeq: 3, summary: '码率？', askedAt: 222 }))] },
      { role: 'tool', toolCallId: 'c4', content: [recordBlock(commissionBlockOf({ round: 1 }))] },
    ],
  })
  const midRecord = mid.get('q-events')
  assert.equal(midRecord.status, 'in_progress')
  assert.equal(midRecord.acceptance, 'accepted')
  assert.equal(midRecord.question, undefined, 'append clears the pending question on rebuild')
  assert.equal(midRecord.reportSeq, 3)

  const asked = cacheModule.createCommissionCache()
  await asked.ensureClient({
    id: 'S1',
    inheritedEventCount: 0,
    deriveMessages: () => [
      { role: 'tool', toolCallId: 'c0', content: [recordBlock(commissionBlockOf())] },
      { role: 'tool', toolCallId: 'c1', content: [recordBlock(reportBlockOf({ outcome: 'ask', reportSeq: 1, summary: '先确认 4K？', askedAt: 111 }))] },
    ],
  })
  const askedRecord = asked.get('q-events')
  assert.equal(askedRecord.status, 'in_progress')
  assert.equal(askedRecord.acceptance, 'pending')
  assert.deepEqual(askedRecord.question, { text: '先确认 4K？', askedAt: 111 })
})

test('cache rebuild keeps the first terminal report for a round and ignores a later terminal block', async () => {
  const cache = cacheModule.createCommissionCache()
  await cache.ensureClient({
    id: 'S1',
    inheritedEventCount: 0,
    deriveMessages: () => [
      { role: 'tool', toolCallId: 'c0', content: [recordBlock(commissionBlockOf())] },
      { role: 'tool', toolCallId: 'c1', content: [recordBlock(reportBlockOf({ outcome: 'completed', reportSeq: 1, summary: '第一次终态' }))] },
      { role: 'tool', toolCallId: 'c2', content: [recordBlock(reportBlockOf({ outcome: 'completed', reportSeq: 2, summary: '第二次终态' }))] },
    ],
  })
  const record = cache.get('q-events')
  assert.equal(record.status, 'completed')
  assert.equal(record.summary, '第一次终态')
  assert.equal(record.reportSeq, 1)
})
