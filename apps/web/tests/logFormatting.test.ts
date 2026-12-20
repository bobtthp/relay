import assert from 'node:assert/strict'
import test from 'node:test'
import { logParts, plainLog, styledLog } from '../src/services/logFormatting.js'
import { executionLogs, type TranscriptMessage } from '../src/services/chatTranscript.js'

test('log formatting keeps whitespace and resets terminal styles between spans', () => {
  const text = '\x1b[1;31mFAIL\x1b[0m\r\n  \tx\x1b[38;2;10;20;30;48;5;46m ✓\x1b[39;49m!'
  const parts = styledLog(text)
  assert.equal(parts.map(part => part.text).join(''), 'FAIL\n  \tx ✓!')
  assert.equal(plainLog(text), 'FAIL\n  \tx ✓!')
  assert.equal(parts[0].style.fontWeight, 700)
  assert.deepEqual(parts[1].style, {})
  assert.deepEqual(parts[2].style, { color: 'rgb(10,20,30)', backgroundColor: 'rgb(0,255,0)' })
  assert.deepEqual(parts[3].style, {})
})

test('terminal links, cursor controls and incomplete live escapes are not rendered', () => {
  const raw = '\x1b]8;;https://example.invalid\x07label\x1b]8;;\x1b\\\x1b[2K\x1b[?25l\x1b[38;2;'
  assert.equal(plainLog(raw), 'label')
  assert.equal(styledLog(raw).map(part => part.text).join(''), 'label')
})

test('command parsing handles both command formats and leaves ordinary log text alone', () => {
  assert.deepEqual(logParts('Finished command: git status (exit -1)\n\n  one\n  two\n'), {
    command: 'git status', exit: '-1', output: '  one\n  two\n', running: false,
  })
  assert.equal(logParts('Running command: npm test').running, true)
  assert.equal(logParts('Finished command: echo done\n\ndone').output, 'done')
  assert.deepEqual(logParts('hello\n\nworld'), { output: 'hello\n\nworld' })
})

test('only matching command output within a single turn is deduplicated', () => {
  const start: TranscriptMessage = { id: 'start', role: 'progress', text: 'Running command: build', method: 'relay/progress', itemId: '1', progressState: 'running' }
  const stream: TranscriptMessage = { role: 'progress', text: 'Done', method: 'item/commandExecution/outputDelta', itemId: '1' }
  const end: TranscriptMessage = { ...start, id: 'end', text: 'Finished command: build (exit 0)\n\nDone', progressState: 'completed' }
  assert.deepEqual(executionLogs([start, stream, end]), [{ ...end, startId: start.id }])
  assert.equal(executionLogs([start, { ...stream, text: 'Extra' }, end]).length, 2)
  assert.equal(executionLogs([start, { ...stream, itemId: '2' }, end]).length, 2)
  assert.equal(executionLogs([start, stream, { role: 'user', text: 'again' }, end]).length, 3)
})
