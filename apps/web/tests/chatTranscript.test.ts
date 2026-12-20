import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { listTaskEvents } from '../src/services/apiAgentService.js'
import { insertUserEvent, isFinalAssistantMessage, mergeEventSnapshots, mergeSessionTimeline } from '../src/services/chatTranscript.js'

test('treats local-model commentary as a conversation message without reclassifying OpenAI reasoning', () => {
  assert.equal(isFinalAssistantMessage('relay/localModel/messageDelta'), true)
  assert.equal(isFinalAssistantMessage('item/agentMessage/delta'), true)
  assert.equal(isFinalAssistantMessage('item/reasoning/summaryTextDelta'), false)
})

test('merges local-model word fragments into one conversation message', async () => {
  const items = [
    { id: 'local-1', taskId: 'task-local', type: 'assistant_message', createdAt: '2026-01-01T00:00:01Z', payload: { text: '我先', method: 'relay/localModel/messageDelta', itemId: 'local-item' } },
    { id: 'local-2', taskId: 'task-local', type: 'assistant_message', createdAt: '2026-01-01T00:00:02Z', payload: { text: '检查项目。', method: 'relay/localModel/messageDelta', itemId: 'local-item' } },
  ]
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ items }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  try {
    const messages = await listTaskEvents('task-local')
    assert.equal(messages.length, 1)
    assert.equal(messages[0]?.role, 'assistant')
    assert.equal(messages[0]?.text, '我先检查项目。')
  } finally {
    globalThis.fetch = originalFetch
  }
})

const markdown = `## Summary

- One item with **bold** text
- Another item

| Project | Status |
| --- | --- |
| Relay | \`ready\` |

See [the docs](https://example.com/docs).`

test('persisted event deltas reconstruct the exact Markdown source', async () => {
  const boundary = 41
  const items = [
    { id: 'user', taskId: 'task-1', type: 'user_message', createdAt: '2026-01-01T00:00:00Z', payload: { text: 'Create a summary' } },
    { id: 'delta-1', taskId: 'task-1', type: 'assistant_message', createdAt: '2026-01-01T00:00:01Z', payload: { text: markdown.slice(0, boundary), method: 'item/agentMessage/delta', itemId: 'item-1' } },
    { id: 'delta-2', taskId: 'task-1', type: 'assistant_message', createdAt: '2026-01-01T00:00:02Z', payload: { text: markdown.slice(boundary), method: 'item/agentMessage/delta', itemId: 'item-1' } },
  ]
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ items }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  try {
    const streamedEvents = await listTaskEvents('task-1')
    assert.equal(streamedEvents[1]?.text, markdown)

    const staleHistory = [
      { role: 'user' as const, text: 'Create a summary' },
      { role: 'assistant' as const, text: '## Summary - One item with bold text - Another item Relay ready See the docs.' },
    ]
    const displayedAfterCompletion = mergeSessionTimeline(staleHistory, streamedEvents)
    assert.equal(displayedAfterCompletion.at(-1)?.text, markdown)

    const html = renderToStaticMarkup(React.createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, displayedAfterCompletion.at(-1)!.text))
    assert.match(html, /<h2>Summary<\/h2>/)
    assert.match(html, /<strong>bold<\/strong>/)
    assert.match(html, /<table>/)
    assert.match(html, /<a href="https:\/\/example\.com\/docs">the docs<\/a>/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Codex-only history remains available when Relay has no persisted events', () => {
  const history = [{ role: 'assistant' as const, text: markdown }]
  assert.deepEqual(mergeSessionTimeline(history, []), history)
})

test('a history response cannot overwrite deltas received while the request was in flight', () => {
  const snapshot = [{ id: 'first-delta', taskId: 'task-1', role: 'assistant' as const, method: 'item/agentMessage/delta', itemId: 'item-1', text: markdown.slice(0, 35) }]
  const live = [{ id: 'newest-delta', taskId: 'task-1', role: 'assistant' as const, method: 'item/agentMessage/delta', itemId: 'item-1', text: markdown }]
  assert.equal(mergeEventSnapshots(snapshot, live)[0]?.text, markdown)
})

test('turns from before an agent switch stay in the timeline', () => {
  const events = [
    { id: 'e1', role: 'user' as const, text: 'Create notes.txt' },
    { id: 'e2', role: 'assistant' as const, agent: 'Codex' as const, text: 'Created notes.txt.' },
    { id: 'e3', role: 'user' as const, text: 'Append step2' },
    { id: 'e4', role: 'assistant' as const, agent: 'Claude' as const, text: 'Appended step2.' },
  ]
  // The new agent's session only knows the turns after the switch.
  const claudeHistory = [{ role: 'user' as const, text: 'Append step2' }, { role: 'assistant' as const, text: 'Appended step2.' }]
  assert.deepEqual(mergeSessionTimeline(claudeHistory, events).map(message => message.id), ['e1', 'e2', 'e3', 'e4'])
})

test('a late user receipt keeps server order and duplicate deliveries collapse by ID only', () => {
  const first = { taskId: 't', id: 'first', role: 'user' as const, sequence: 100, text: 'Continue' }
  const second = { ...first, id: 'second', sequence: 101 }
  const reply = { ...second, id: 'reply', sequence: 102, role: 'assistant' as const, text: 'Working' }
  const events = insertUserEvent([second, reply], first)
  assert.deepEqual(insertUserEvent(events, second), [first, second, reply])
  assert.deepEqual(mergeSessionTimeline([{ role: 'user', text: 'Older' }], events).slice(-3), events)
  assert.deepEqual(mergeEventSnapshots([second, reply], events, 101), [second, reply])
})

test('shows each turn\'s token usage on the last reply of that turn', async () => {
  const { chatMessagesWithUsage } = await import('../src/services/chatTranscript.js')
  const usage = (totalTokens: number) => ({ inputTokens: totalTokens - 10, cachedInputTokens: 0, outputTokens: 10, totalTokens })
  const turnUsage = (id: string, totalTokens: number) => ({ id, taskId: 'task', role: 'progress' as const, text: 'Turn tokens', method: 'relay/turnUsage', logType: 'status' as const, tokenUsage: usage(totalTokens) })
  const chat = chatMessagesWithUsage([
    { id: 'u1', taskId: 'task', role: 'user', text: 'First' },
    { id: 'a1', taskId: 'task', role: 'assistant', text: 'Looking', method: 'item/agentMessage/delta' },
    { id: 'tool', taskId: 'task', role: 'progress', text: 'Ran tests', logType: 'command' },
    { id: 'a2', taskId: 'task', role: 'assistant', text: 'Done', method: 'item/agentMessage/delta' },
    turnUsage('usage-1', 1_200),
    { id: 'u2', taskId: 'task', role: 'user', text: 'Second' },
    // A turn that ended without a reply keeps no figure, and never borrows an earlier reply.
    turnUsage('usage-2', 300),
  ])
  assert.deepEqual(chat.map(message => message.id), ['u1', 'a1', 'a2', 'u2'])
  assert.equal(chat[1]?.tokenUsage, undefined)
  assert.equal(chat[2]?.tokenUsage?.totalTokens, 1_200)
  assert.equal(chat.some(message => message.method === 'relay/turnUsage'), false)
})

test('keeps turn usage carried by a persisted event', async () => {
  const items = [
    { id: 'reply', taskId: 'task-usage', type: 'assistant_message', createdAt: '2026-01-01T00:00:01Z', payload: { text: 'Done', method: 'item/agentMessage/delta', itemId: 'item' } },
    { id: 'usage', taskId: 'task-usage', type: 'assistant_message', createdAt: '2026-01-01T00:00:02Z', payload: { text: 'Turn tokens: 42 total', method: 'relay/turnUsage', logType: 'status', tokenUsage: { inputTokens: 40, cachedInputTokens: 30, outputTokens: 2, totalTokens: 42 } } },
  ]
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ items }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  try {
    const { chatMessagesWithUsage } = await import('../src/services/chatTranscript.js')
    const chat = chatMessagesWithUsage(await listTaskEvents('task-usage'))
    assert.equal(chat.length, 1)
    assert.deepEqual(chat[0]?.tokenUsage, { inputTokens: 40, cachedInputTokens: 30, outputTokens: 2, totalTokens: 42 })
  } finally {
    globalThis.fetch = originalFetch
  }
})
