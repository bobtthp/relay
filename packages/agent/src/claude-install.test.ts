import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, writeFile, readFile, readdir, rm, mkdir, symlink, readlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { managedClaude, stageClaude } from './claude-install.js'
import { ClaudeRunner } from './claude-runner.js'

const binary = '#!/bin/sh\necho "99.0.0 (Claude Code)"\n'
const release = { version: '99.0.0', size: binary.length, checksum: createHash('sha256').update(binary).digest('hex') }
const populate = (file: string) => writeFile(file, binary)
const verify = async () => {}

test('staging failures keep the old CLI and clean up the partial download', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claude-stage-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const target = path.join(dir, 'claude')
  await writeFile(target, 'previous')
  await assert.rejects(stageClaude(target, release, async file => { await writeFile(file, 'partial'); throw Error('offline') }, verify), /offline/)
  await assert.rejects(stageClaude(target, { ...release, checksum: 'a'.repeat(64) }, populate, verify), /checksum/)
  await assert.rejects(stageClaude(target, release, populate, async () => { throw Error('invalid signer') }), /invalid signer/)
  await assert.rejects(stageClaude(target, { ...release, version: '99.0.1' }, populate, verify), /version mismatch/)
  assert.equal(await readFile(target, 'utf8'), 'previous')
  assert.deepEqual(await readdir(dir), ['claude'])
})

test('managed Claude is preferred, explicit overrides win and a missing binary falls back without touching npm', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-'))
  const original = process.env
  process.env = { ...original, PATH: dir, RELAY_DATA_DIR: dir }
  delete process.env.CLAUDE_BIN
  t.after(async () => { process.env = original; await rm(dir, { recursive: true, force: true }) })
  const cli = path.join(dir, 'claude')
  const npm = path.join(dir, 'npm-claude')
  await writeFile(npm, binary.replace('99.', '98.'), { mode: 0o700 })
  await symlink(npm, cli)
  const target = managedClaude()
  await mkdir(path.dirname(target))
  await symlink(npm, target)
  await stageClaude(target, release, populate, verify)
  const runner = new ClaudeRunner()
  assert.equal((await runner.resolveRuntime()).executable, target)
  process.env.CLAUDE_BIN = cli
  assert.equal((await new ClaudeRunner().resolveRuntime()).executable, cli)
  delete process.env.CLAUDE_BIN
  await rm(target)
  assert.equal((await runner.resolveRuntime()).executable, cli)
  assert.equal(await readlink(cli), npm)
  assert.equal(await readFile(npm, 'utf8'), binary.replace('99.', '98.'))
})
