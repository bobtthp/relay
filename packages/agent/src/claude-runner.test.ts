import assert from 'node:assert/strict'
import test from 'node:test'
import { claudeContextSummary, claudeRateLimitCacheIsFresh, type ClaudeRateLimits } from './claude-runner.js'

const limits = (primaryReset: number, secondaryReset: number): ClaudeRateLimits => ({
  primary: { usedPercent: 75, windowDurationMins: 300, resetsAt: primaryReset },
  secondary: { usedPercent: 25, windowDurationMins: 10_080, resetsAt: secondaryReset },
})

test('Claude rate-limit cache expires as soon as either quota window resets', () => {
  const now = 2_000_000
  assert.equal(claudeRateLimitCacheIsFresh(now - 1_000, limits((now + 60_000) / 1_000, (now + 120_000) / 1_000), now), true)
  assert.equal(claudeRateLimitCacheIsFresh(now - 1_000, limits(now / 1_000, (now + 120_000) / 1_000), now), false)
  assert.equal(claudeRateLimitCacheIsFresh(now - 1_000, limits((now + 60_000) / 1_000, now / 1_000), now), false)
})

test('Claude rate-limit cache still expires by age before a quota reset', () => {
  const now = 2_000_000
  assert.equal(claudeRateLimitCacheIsFresh(now - 120_000, limits((now + 60_000) / 1_000, (now + 120_000) / 1_000), now), false)
})

test('Claude rate-limit cache keeps a window that has not started until it ages out', () => {
  const now = 2_000_000
  const idle: ClaudeRateLimits = { primary: { usedPercent: 0, windowDurationMins: 300 }, secondary: { usedPercent: 25, windowDurationMins: 10_080, resetsAt: (now + 120_000) / 1_000 } }
  assert.equal(claudeRateLimitCacheIsFresh(now - 1_000, idle, now), true)
  assert.equal(claudeRateLimitCacheIsFresh(now - 120_000, idle, now), false)
})

test('Claude context requests a local summary and tolerates unavailable SDK data', async () => {
  let detail = ''
  const usage = await claudeContextSummary({ getContextUsage: async options => {
    detail = options.detail
    return { totalTokens: 4269, rawMaxTokens: 200000 }
  } })
  assert.equal(detail, 'summary')
  assert.deepEqual(usage, { usedTokens: 4269, windowTokens: 200000, estimated: true })
  assert.equal(await claudeContextSummary({ getContextUsage: async () => { throw new Error('unsupported') } }), undefined)
})
