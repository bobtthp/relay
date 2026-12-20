import test from 'node:test'
import assert from 'node:assert/strict'
import type { Task } from '../../protocol/src/types.js'
import { codexContext, claudeContext, ContextMonitor, contextStatus } from './task-context.js'
import { switchSession } from './task-session.js'

const fixture = (): Task => ({
  id: 't', projectId: 'p', agent: 'Codex', title: 'test', status: 'completed',
  remoteSessionId: 'thread', createdAt: '', lastActivityAt: '',
})

test('Codex uses the latest request and never a cumulative bill', () => {
  assert.deepEqual(codexContext({ total: { totalTokens: 600000 }, last: { totalTokens: 30000 }, modelContextWindow: 100000 }),
    { usedTokens: 30000, windowTokens: 100000 })
  assert.deepEqual(codexContext({ last_token_usage: { input_tokens: 500, output_tokens: 7, cached_input_tokens: 100 }, model_context_window: 8000 }),
    { usedTokens: 507, windowTokens: 8000 })
  assert.equal(codexContext({ total: { totalTokens: 999999 } }), undefined)
})

test('Claude counts cached input once, honors overrides and resets after compaction', () => {
  const monitor = new ContextMonitor()
  const task = { ...fixture(), agent: 'Claude' as const }
  const settings = { claudeContextWindow: 10000, claudeAutoCompactPercent: 60 }
  assert.equal(claudeContext(null), undefined)
  assert.equal(claudeContext(undefined), undefined)
  assert.equal(contextStatus(task, { claudeAutoCompactPercent: 60 }).context.thresholdPercent, 60)
  monitor.update(task, { ...claudeContext({ input_tokens: 200, cache_creation_input_tokens: 500, cache_read_input_tokens: 5200, output_tokens: 100 }), windowTokens: 200000 })
  assert.deepEqual(contextStatus(task, settings).context, { usedTokens: 6000, estimated: true, windowTokens: 10000, threshold: 6000, thresholdPercent: 60 })
  assert.equal(monitor.shouldCompact(task, settings), true)
  monitor.compacted(task, 1500)
  assert.equal(task.context?.usedTokens, 1500)
  assert.equal(monitor.shouldCompact(task, settings), false)
})

test('default auto-compaction requires a fresh reading after successful work and never recurses', () => {
  const task = fixture()
  const monitor = new ContextMonitor()
  const should = () => monitor.shouldCompact(task, {})
  assert.equal(contextStatus(task, {}).autoCompact, true)
  monitor.update(task, { usedTokens: 9000 })
  assert.equal(should(), false)
  monitor.update(task, { usedTokens: 7999, windowTokens: 10000 })
  assert.equal(should(), false)
  monitor.update(task, { usedTokens: 8000 })
  for (const state of ['running', 'waiting_for_approval', 'interrupted', 'failed'] as const) {
    task.status = state
    assert.equal(should(), false)
  }
  task.status = 'completed'
  assert.equal(should(), true)
  task.autoCompact = false
  assert.equal(should(), false)
  task.autoCompact = true
  monitor.start(task, true)
  monitor.update(task, { usedTokens: 8500 })
  assert.equal(should(), false)
  monitor.start(task)
  assert.equal(should(), false)
  monitor.update(task, { usedTokens: 8500 })
  monitor.compacted(task)
  monitor.update(task, { usedTokens: 8700 })
  assert.equal(should(), false)
})

test('custom Codex thresholds, session isolation and task preferences', () => {
  const task = fixture()
  task.model = 'relay-local:test'
  task.context = { usedTokens: 9000 }
  task.autoCompact = false
  const settings = { localModel: { name: 'test', model: 'test', baseUrl: 'http://localhost', contextWindow: 16000, autoCompactTokenLimit: 8000 } }
  assert.deepEqual(contextStatus(task, settings).context, { usedTokens: 9000, windowTokens: 16000, threshold: 8000 })
  switchSession(task, 'Claude', 'second', 1)
  assert.equal(task.context?.usedTokens, undefined)
  assert.equal(task.autoCompact, false)
  switchSession(task, 'Codex', 'codex-default', 2)
  assert.equal(task.context?.usedTokens, 9000)
})
