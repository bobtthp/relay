import assert from 'node:assert/strict'
import test from 'node:test'
import { sessionForTaskHistory } from './codex-history.js'

test('a task with a new account can read its last parked session without switching accounts', () => {
  const task = {
    agent: 'Codex' as const,
    accountId: 'selected',
    agentSessions: {
      'Codex:previous': { lastSequence: 5, sessionId: 'original' },
      'Codex:selected': { lastSequence: 7 },
      Claude: { lastSequence: 4, sessionId: 'older' },
    },
  }
  assert.deepEqual(sessionForTaskHistory(task), { agent: 'Codex', accountId: 'previous', sessionId: 'original' })
  assert.equal(task.accountId, 'selected')
  assert.deepEqual(sessionForTaskHistory({ ...task, remoteSessionId: 'current' }), {
    agent: 'Codex', accountId: 'selected', sessionId: 'current',
  })
})
