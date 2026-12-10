import assert from 'node:assert/strict'
import test from 'node:test'
import { CodexTurnUsage, codexUsageTotal, turnUsageText, usageDelta } from './turn-usage.js'

const total = (inputTokens: number, cachedInputTokens: number, outputTokens: number) => ({ inputTokens, cachedInputTokens, outputTokens, totalTokens: inputTokens + outputTokens })
const notification = (usage: ReturnType<typeof total>) => ({ threadId: 'thread', tokenUsage: { total: { ...usage, reasoningOutputTokens: 3 }, last: total(1, 0, 1) } })

test('reads the running total from a Codex token usage notification', () => {
  assert.deepEqual(codexUsageTotal(notification(total(100, 40, 20))), total(100, 40, 20))
  assert.equal(codexUsageTotal({ tokenUsage: { last: total(1, 0, 1) } }), undefined)
})

test('a Codex turn uses the tokens added to the thread total while it ran', () => {
  const tracker = new CodexTurnUsage()
  tracker.update('thread', total(1_000, 800, 50))
  tracker.start('thread', () => assert.fail('a total seen in this process is the baseline'))
  tracker.update('thread', total(1_500, 1_100, 90))
  tracker.update('thread', total(2_200, 1_900, 130))
  assert.deepEqual(tracker.finish('thread'), total(1_200, 1_100, 80))
  // The next turn starts from where this one ended.
  tracker.start('thread', () => undefined)
  tracker.update('thread', total(2_300, 2_200, 140))
  assert.deepEqual(tracker.finish('thread'), total(100, 300, 10))
})

test('a resumed Codex thread starts from the total saved on disk', () => {
  const tracker = new CodexTurnUsage()
  tracker.start('resumed', () => total(5_000, 4_000, 300))
  tracker.update('resumed', total(5_600, 4_900, 340))
  assert.deepEqual(tracker.finish('resumed'), total(600, 900, 40))
})

test('a new Codex thread counts from zero and threads never share totals', () => {
  const tracker = new CodexTurnUsage()
  tracker.update('other', total(9_000, 0, 9))
  tracker.start('new', () => undefined)
  tracker.update('new', total(700, 0, 30))
  assert.deepEqual(tracker.finish('new'), total(700, 0, 30))
})

test('records nothing for a turn without new tokens, a dropped total or no start', () => {
  const tracker = new CodexTurnUsage()
  tracker.start('idle', () => total(10, 0, 1))
  assert.equal(tracker.finish('idle'), undefined)
  tracker.update('unstarted', total(10, 0, 1))
  assert.equal(tracker.finish('unstarted'), undefined)
  assert.equal(usageDelta(total(100, 50, 10), total(80, 50, 20)), undefined)
})

test('describes a turn for the execution log', () => {
  assert.equal(turnUsageText(total(12_000, 9_000, 345)), 'Turn tokens: 12,345 total · 12,000 input (9,000 cached) · 345 output')
})
