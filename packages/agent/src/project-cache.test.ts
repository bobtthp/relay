import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { Task, SessionEvent } from '../../protocol/src/types.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-cache-test-'))
process.env.RELAY_DATA_DIR = root
const { ProjectStore, projectDataDirectory } = await import('./project-cache.js')
const task: Task = { id: 'a', projectId: 'p', title: 'goal', agent: 'Claude', status: 'completed', createdAt: 'now', lastActivityAt: 'now' }
const event = (sequence: number, taskId = 'a'): SessionEvent => ({
  id: taskId + sequence, taskId, sequence, createdAt: 'now', type: sequence === 1 ? 'user_message' : 'assistant_message', payload: { text: String(sequence) },
})
function seed(project: string, state: unknown) {
  fs.mkdirSync(projectDataDirectory(project), { recursive: true })
  const file = path.join(projectDataDirectory(project), 'state.json')
  fs.writeFileSync(file, JSON.stringify(state))
  return file
}

test('migration preserves the old snapshot and archived events, then reopens only SQLite', () => {
  const project = path.join(root, 'project')
  fs.mkdirSync(project)
  const source = seed(project, { tasks: [task], events: [event(1)], deletedTasks: [{ task: { ...task, id: 'b' }, deletedAt: 'now', events: [event(1, 'b')] }] })
  const original = fs.readFileSync(source, 'utf8')
  let db = new ProjectStore(project)
  assert.equal(db.list().find(item => item.task.id === 'b')?.deletedAt, 'now')
  db.save({ ...task, id: 'b' })
  db.append(event(2), { ...task, title: 'updated' })
  db.close()
  db = new ProjectStore(project)
  assert.equal(db.list().find(item => item.task.id === 'a')?.task.title, 'updated')
  assert.equal(db.list().find(item => item.task.id === 'b')?.deletedAt, null)
  assert.deepEqual(db.recent('b'), [event(1, 'b')])
  assert.deepEqual(db.recent('a'), [event(1), event(2)])
  assert.equal(fs.readFileSync(source, 'utf8'), original)
  assert.deepEqual(fs.readdirSync(project), [])
  db.close()
})

test('failed migration and failed task plus event write roll back together', () => {
  seed('bad', { tasks: [task], events: [event(1), event(1)] })
  assert.throws(() => new ProjectStore('bad'))
  seed('bad', { tasks: [task], events: [event(1)] })
  const db = new ProjectStore('bad')
  assert.throws(() => db.append(event(1), { ...task, title: 'must roll back' }))
  assert.equal(db.list()[0].task.title, 'goal')
  db.close()
})

test('large history is paged, retaining the original goal and in-place tool updates', () => {
  seed('large', { tasks: [task], events: Array.from({ length: 20000 }, (_, i) => event(i + 1)) })
  const db = new ProjectStore('large')
  const last = db.recent('a')
  assert.equal(last.length, 1000)
  assert.equal(db.recent('a', last[0].sequence).at(-1)?.sequence, 19000)
  assert.equal(db.context('a', 0, 20001)[0].sequence, 1)
  assert.equal(db.context('a', 100, 20001).length, 1000)
  const progress = { ...event(20001), payload: { method: 'relay/progress', progressKey: 'test', text: 'running' } }
  db.append(progress)
  progress.payload.text = 'done'
  db.updateProgress(progress)
  assert.deepEqual(db.findProgress('a', 'test'), progress)
  assert.equal(db.list()[0].sequence, 20001)
  db.close()
})
test.after(() => fs.rmSync(root, { recursive: true, force: true }))

test('conversation time follows user and assistant text, ignoring later tool events', () => {
  seed('conversation-time', { tasks: [task], events: [event(1)] })
  const db = new ProjectStore('conversation-time')
  try {
    assert.equal(db.lastMessageTime('missing'), undefined)
    assert.equal(db.lastMessageTime('a'), 'now')
    db.append({ ...event(2), createdAt: 'reply', payload: { method: 'item/agentMessage/delta', text: 'hello' } })
    db.append({ ...event(3), createdAt: 'log', payload: { method: 'relay/progress', text: 'tool' } })
    assert.equal(db.lastMessageTime('a'), 'reply')
    db.append({ ...event(4), createdAt: 'local', payload: { method: 'relay/localModel/messageDelta', text: 'hello' } })
    assert.equal(db.lastMessageTime('a'), 'local')
  } finally { db.close() }
})
