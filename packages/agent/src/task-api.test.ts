import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import express from 'express'
import { taskApi } from './task-api.js'

test('API HTTP submissions, PNG hashing, cancellation, and restart recovery', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-api-'))
  const token = 'test-api-token'
  const authorization = { Authorization: 'Bearer ' + token }
  let calls = 0
  let aborted = false
  const options: Parameters<typeof taskApi>[0] = {
    directory, token, models: async () => [{ model: 'test-model', supportedReasoningEfforts: [{reasoningEffort:'high'}] }],
    runner: () => ({
      stop: () => {},
      async runApiTurn(_cwd, stage, prompt, images, schema, model, signal, _instructions, _onRequest, onUsage, effort) {
        calls++
        onUsage?.({inputTokens:110,cachedInputTokens:9,outputTokens:7,reasoningTokens:null,toolInvocations:0,toolResponses:[]})
        assert.equal(schema.type, 'object')
        if (stage === 'structured') {
          assert.equal(_instructions, 'Summarize the input.')
          assert.deepEqual(JSON.parse(prompt), { value: 'hello' })
          return { model: 'actual-model', text: JSON.stringify({ summary: 'hello' }) }
        }
        if (stage === 'storyboard') {
          assert.equal(model, 'test-model')
          assert.equal(effort, 'high')
          assert.equal(JSON.parse(prompt).targetDurationSeconds, 6)
          return { model: 'actual-model', text: JSON.stringify({
            summary: 'Harbor', explicit: false, question: '', preferredStyleIds: [],
            shots: [{ id: 'opening', description: 'Wide shot', purpose: 'Set the scene', sourceId: 'scene:harbor@1',
              sourceStartFrame: 0, frames: 180, title: 'See you Saturday', startFrame: 60, endFrame: 180, needs: [] }],
          }) }
        }
        assert.equal(images.length, 1)
        const frame = JSON.parse(prompt).frames[0].frame
        if (frame === 90) {
          await new Promise<void>(resolve => signal.addEventListener('abort', () => { aborted = true; resolve() }, { once: true }))
        }
        return { model: 'actual-model', text: JSON.stringify({ verdict: 'fail', finding: 'Title missing at frame ' + frame }) }
      },
    }),
  }
  const servers: ReturnType<ReturnType<typeof express>['listen']>[] = []
  t.after(async () => {
    await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))))
    await fs.rm(directory, { recursive: true, force: true })
  })
  async function start() {
    const app = express()
    app.use('/api/v1', taskApi(options))
    const server = app.listen(0, '127.0.0.1')
    servers.push(server)
    await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject) })
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    return 'http://127.0.0.1:' + address.port + '/api/v1'
  }
  let base = await start()
  async function request(route: string, init: RequestInit = {}) {
    const response = await fetch(base + route, { ...init, headers: { ...authorization, ...init.headers } })
    const body = await response.json() as {
      taskId: string; status: string; model: string; error?: unknown; usage?: {inputTokens:number}; finishedAt?:number; startedAt?:number
      result: { shots: Array<{ frames: number }> }
    }
    return { status: response.status, body }
  }
  const storyboard = { operationId: 'storyboard-1', type: 'storyboard', model: 'test-model', reasoningEffort:'high',
    context: { request: 'Show the harbor', targetDurationSeconds: 6, catalog: {} } }
  const submit = () => request('/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(storyboard) })
  assert.equal((await fetch(base + '/models')).status, 401)
  const compressed = await request('/tasks', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
    body: new Uint8Array(gzipSync(JSON.stringify(storyboard))),
  })
  assert.equal(compressed.status, 415)
  assert.deepEqual(compressed.body.error, { code: 'UNSUPPORTED_ENCODING', retryable: false })
  const created = await submit()
  assert.equal(created.status, 202)
  const conflict=await request('/tasks',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...storyboard,reasoningEffort:undefined})})
  assert.equal(conflict.status,409)
  const story = await request('/tasks/' + created.body.taskId)
  assert.equal(story.body.status, 'completed')
  assert.equal(story.body.model, 'actual-model')
  assert.equal(story.body.usage?.inputTokens,110)
  assert.ok(story.body.finishedAt! >= story.body.startedAt!)
  assert.equal(story.body.result.shots[0].frames, 180)
  assert.equal((await submit()).body.taskId, created.body.taskId)

  function inspect(operationId: string, frame: number, changeImage = false) {
    const form = new FormData()
    form.append('request', JSON.stringify({ operationId, type: 'inspect', context: {
      brief: 'Show the title', title: 'See you Saturday', frames: [{ frame, expectedAgentTitle: true, part: 'png' }],
    } }))
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZ1sAAAAASUVORK5CYII=', 'base64')
    form.append('png', new Blob([changeImage ? Buffer.concat([bytes, Buffer.from([1])]) : bytes], { type: 'image/png' }), 'frame.png')
    return request('/tasks', { method: 'POST', body: form })
  }
  const inspection = await inspect('inspect-1', 60)
  assert.equal(inspection.status, 202)
  const inspected = await request('/tasks/' + inspection.body.taskId)
  assert.deepEqual(inspected.body.result, { verdict: 'fail', finding: 'Title missing at frame 60' })
  assert.equal((await inspect('inspect-1', 60)).body.taskId, inspection.body.taskId)
  assert.equal((await inspect('inspect-1', 60, true)).status, 409)
  const running = await inspect('inspect-stop', 90)
  const cancel = () => request('/tasks/' + running.body.taskId + '/cancel', { method: 'POST' })
  assert.equal((await cancel()).body.status, 'cancelled')
  assert.equal((await cancel()).body.status, 'cancelled')
  assert.ok(aborted)
  const interruptedByRestart = await inspect('inspect-restart', 90)
  const previousBase = base
  base = await start()
  assert.equal((await submit()).body.taskId, created.body.taskId)
  const recovered = (await inspect('inspect-restart', 90)).body
  assert.equal(recovered.taskId, interruptedByRestart.body.taskId)
  assert.equal(recovered.usage?.inputTokens,110)
  assert.ok(recovered.finishedAt! >= recovered.startedAt!)
  assert.deepEqual(recovered.error, { code: 'RELAY_RESTARTED', retryable: true })
  assert.equal(calls, 4)
  const context = {
    instructions: 'Summarize the input.', input: { value: 'hello' }, parts: [],
    schema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false },
  }
  const structured = (change = {}) => request('/tasks', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ operationId: 'summary', type: 'structured', context: { ...context, ...change } }),
  })
  assert.equal((await structured({ parts: ['image_0'] })).status, 400)
  assert.equal((await structured({ schema: { type: 'object' } })).status, 400)
  const summary = await structured()
  assert.equal(summary.status, 202)
  assert.deepEqual((await request('/tasks/' + summary.body.taskId)).body.result, { summary: 'hello' })
  assert.equal((await structured()).body.taskId, summary.body.taskId)
  assert.equal(calls, 5)
  // The old server is still in this test process. Release its deliberately stalled runner.
  base = previousBase
  await request('/tasks/' + interruptedByRestart.body.taskId + '/cancel', { method: 'POST' })
})
