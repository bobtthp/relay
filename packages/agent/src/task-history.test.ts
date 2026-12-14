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

import { finishHandoff, markHandoffSent, switchSession } from './task-session.js'
import type { Task } from '../../protocol/src/types.js'

const fixture = (): Task => ({
  id: 'task', title: 'goal', projectId: 'p', status: 'completed', agent: 'Codex', accountId: 'first',
  remoteSessionId: 'first-thread', model: 'first-model', modelProvider: 'provider-a',
  memoryRevision: 'revision-a', remoteSessionAliases: ['previous-a'], createdAt: '', lastActivityAt: '',
})

test('three accounts retain independent native sessions, aliases, providers and cursors after restart', () => {
  const task = fixture()
  switchSession(task, 'Claude', 'second', 10)
  assert.equal(task.remoteSessionAliases, undefined)
  assert.equal(task.modelProvider, undefined)
  task.remoteSessionId = 'second-thread'
  markHandoffSent(task)
  finishHandoff(task, true)
  assert.equal(task.handoffPending, undefined)
  switchSession(task, 'Codex', 'third', 20)
  task.remoteSessionId = 'third-thread'
  markHandoffSent(task)
  finishHandoff(task, false)
  const recovered = JSON.parse(JSON.stringify(task)) as Task
  switchSession(recovered, 'Codex', 'first', 32)
  assert.equal(recovered.remoteSessionId, 'first-thread')
  assert.deepEqual(recovered.remoteSessionAliases, ['previous-a'])
  assert.equal(recovered.memoryRevision, 'revision-a')
  assert.equal(recovered.modelProvider, 'provider-a')
  assert.equal(recovered.model, 'first-model')
  assert.equal(recovered.handoffPending?.sinceSequence, 10)
  switchSession(recovered, 'Claude', 'second', 33)
  assert.equal(recovered.handoffPending?.sinceSequence, 20)
  assert.equal(recovered.remoteSessionId, 'second-thread')
  switchSession(recovered, 'Codex', 'third', 34)
  assert.equal(recovered.handoffPending?.sinceSequence, 0)
  assert.equal(recovered.remoteSessionId, 'third-thread')
  switchSession(recovered, 'Codex', 'first', 35)
  assert.equal(recovered.handoffPending?.sinceSequence, 10)
})

test('a named account never inherits an unqualified default session', () => {
  const task = fixture()
  task.agentSessions = { Claude: { sessionId: 'default', lastSequence: 4 } }
  switchSession(task, 'Claude', 'named', 10)
  assert.equal(task.remoteSessionId, undefined)
  switchSession(task, 'Claude', 'claude-default', 11)
  assert.equal(task.remoteSessionId, 'default')
  assert.equal(task.handoffPending?.sinceSequence, 4)
})
