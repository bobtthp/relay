import test from 'node:test'
import assert from 'node:assert/strict'
import { apiUsage, type ApiProviderUsage } from './api-usage.js'

test('one ephemeral task retains partial provider counters and unique tool response bytes', () => {
  const snapshots: ApiProviderUsage[] = []
  const note = apiUsage(u => snapshots.push(u))
  assert.equal(snapshots[0].inputTokens, null)
  note('thread/tokenUsage/updated', {tokenUsage:{total:{inputTokens:137,cachedInputTokens:0}}})
  note('thread/tokenUsage/updated', {tokenUsage:{total:{outputTokens:19,reasoningOutputTokens:4}}})
  note('item/started', {item:{id:'t',type:'mcpToolCall'}})
  note('item/completed', {item:{id:'t',type:'mcpToolCall',result:{text:'木'}}})
  note('item/completed', {item:{id:'t',type:'mcpToolCall',result:{text:'木'}}})
  note('item/completed', {item:{id:'m',type:'agentMessage',text:'answer'}})
  assert.deepEqual(snapshots.at(-1), {inputTokens:137,cachedInputTokens:0,outputTokens:19,reasoningTokens:4,toolInvocations:1,
    toolResponses:[{id:'t',kind:'mcpToolCall',bytes:Buffer.byteLength(JSON.stringify({text:'木'}))}]})
})
