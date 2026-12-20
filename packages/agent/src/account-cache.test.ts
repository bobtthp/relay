import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { test } from 'node:test'
import express from 'express'
import { accountCacheRouter } from './account-cache.js'

test('cache cleanup rejects stale previews and protects history, links and unknown files', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-account-cache-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const account = path.join(root, 'agent-accounts', 'account-12345678-1234-1234-1234-123456789abc')
  const folder = path.join(account, 'cache', 'codex_apps_tools')
  const fixture = (dir: string, name: string, days = 40) => {
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, name)
    fs.writeFileSync(file, '{}')
    const time = new Date(Date.now() - days * 86_400_000)
    fs.utimesSync(file, time, time)
    return file
  }
  const old = fixture(folder, 'a'.repeat(40) + '.json')
  const history = fixture(path.join(account, 'sessions'), 'b'.repeat(40) + '.json')
  const protectedFiles = [history, fixture(folder, 'unknown.json'), fixture(folder, 'c'.repeat(40) + '.json', 1),
    fixture(account, 'auth.json'), fixture(path.join(root, 'projects'), 'state.json')]
  fs.symlinkSync(history, path.join(folder, 'd'.repeat(40) + '.json'))
  fs.symlinkSync(path.dirname(history), path.join(account, 'cache', 'remote_plugin_catalog'))
  const server = express().use(express.json()).use(accountCacheRouter(root)).listen(0, '127.0.0.1')
  t.after(() => { server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const post = (route: string, days: number, revision?: string) => fetch(`http://127.0.0.1:${address.port}/${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ days, revision }),
  })
  const preview = await (await post('', 30)).json() as { count: number; bytes: number; revision: string }
  assert.equal(preview.count, 1)
  assert.equal(preview.bytes, 2)
  assert.equal((await post('clear', 7, preview.revision)).status, 409)
  fs.writeFileSync(old, 'updated')
  assert.equal((await post('clear', 30, preview.revision)).status, 409)
  assert.equal(fs.readFileSync(old, 'utf8'), 'updated')
  const eligible = fixture(folder, 'e'.repeat(40) + '.json')
  const next = await (await post('', 30)).json() as { count: number; bytes: number; revision: string }
  assert.deepEqual(await (await post('clear', 30, next.revision)).json(), { count: 1, bytes: 2, skipped: 0 })
  assert.equal(fs.existsSync(eligible), false)
  for (const file of protectedFiles) assert.equal(fs.readFileSync(file, 'utf8'), '{}')
})
