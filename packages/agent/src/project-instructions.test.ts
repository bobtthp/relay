import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { readCodexProjectInstructionBlock } from './codex-history.js'
import { compareProjectInstructions, matchCodexProjectInstruction, projectInstructionPath, readProjectInstructionContent, readProjectInstructionSnapshot } from './project-instructions.js'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

test('compares current rules to the snapshot from the same session', t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-project-rules-'))
  t.after(() => fs.rmSync(project, { recursive: true, force: true }))
  const rule = path.join(project, 'AGENTS.md')
  fs.writeFileSync(rule, 'Run the tests.\n')
  const start = readProjectInstructionSnapshot(project)
  assert.deepEqual(start, {
    files: [{ path: 'AGENTS.md', version: sha('Run the tests.\n'), contextVersion: sha('Run the tests.'), contextLength: 14 }],
    incomplete: false,
  })
  assert.equal(compareProjectInstructions(start).comparison, 'unrecorded')
  assert.equal(compareProjectInstructions(readProjectInstructionSnapshot(project), start).comparison, 'unchanged')
  fs.writeFileSync(rule, 'Run the integration tests.\n')
  const status = compareProjectInstructions(readProjectInstructionSnapshot(project), start)
  assert.equal(status.comparison, 'changed')
  assert.deepEqual(status.sessionStart, start.files)
  fs.unlinkSync(rule)
  assert.deepEqual(compareProjectInstructions(readProjectInstructionSnapshot(project), start).current, [])
  assert.equal(compareProjectInstructions(readProjectInstructionSnapshot(project), start).comparison, 'changed')
})

test('follows internal instruction symlinks and marks external files unavailable', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-rule-links-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const project = path.join(base, 'repo')
  fs.mkdirSync(project)
  fs.writeFileSync(path.join(project, 'AGENTS.md'), 'Project rules.')
  fs.symlinkSync('AGENTS.md', path.join(project, 'CLAUDE.md'))
  fs.writeFileSync(path.join(base, 'outside.md'), 'Outside the repository.')
  fs.symlinkSync('../outside.md', path.join(project, 'CLAUDE.local.md'))
  const status = compareProjectInstructions(readProjectInstructionSnapshot(project))
  assert.equal(status.comparison, 'unavailable')
  assert.deepEqual(status.current.map(file => file.path), ['AGENTS.md', 'CLAUDE.md'])
  assert.equal(status.current[0].version, status.current[1].version)
  assert.equal(projectInstructionPath(project, path.join(project, 'CLAUDE.md')), 'CLAUDE.md')
  assert.equal(projectInstructionPath(project, 'CLAUDE.local.md'), null)
  assert.equal(projectInstructionPath(project, path.join(base, 'outside.md')), null)
  assert.deepEqual(readProjectInstructionContent(project, 'CLAUDE.md'), { version: sha('Project rules.'), text: 'Project rules.' })
  assert.equal(readProjectInstructionContent(project, 'CLAUDE.local.md'), null)
})

test('previews current instruction text and its hash from the same read', t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-rule-content-'))
  t.after(() => fs.rmSync(project, { recursive: true, force: true }))
  const rule = path.join(project, 'AGENTS.md')
  const text = '# 项目规则\r\n\r\n  Preserve whitespace.\r\n'
  fs.writeFileSync(rule, text)
  assert.deepEqual(readProjectInstructionContent(project, 'AGENTS.md'), { version: sha(text), text })
  assert.equal(readProjectInstructionSnapshot(project).files[0].version, sha(text))
  fs.writeFileSync(rule, '')
  assert.deepEqual(readProjectInstructionContent(project, 'AGENTS.md'), { version: sha(''), text: '' })
  fs.truncateSync(rule, 1024 * 1024 + 1)
  assert.equal(readProjectInstructionContent(project, 'AGENTS.md'), null)
  fs.writeFileSync(path.join(project, '.env'), 'private fixture')
  assert.equal(readProjectInstructionContent(project, '.env'), null)
  assert.equal(readProjectInstructionContent(project, 'docs/../AGENTS.md'), null)
  assert.equal(readProjectInstructionContent(project, rule), null)
})

test('checks the original Codex rule against the first turn, including a rollout created after the history scan', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-rule-rollout-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const project = path.join(base, 'repo')
  const codexHome = path.join(base, 'codex')
  const sessions = path.join(codexHome, 'sessions')
  fs.mkdirSync(project)
  fs.mkdirSync(sessions, { recursive: true })
  fs.writeFileSync(path.join(project, 'AGENTS.md'), 'Default rules.')
  const original = 'Run project tests.\r\n'
  const override = path.join(project, 'AGENTS.override.md')
  fs.writeFileSync(override, original)
  const before = readProjectInstructionSnapshot(project)
  fs.writeFileSync(override, 'Use different tests.')
  const current = readProjectInstructionSnapshot(project)
  const id = 'new-thread'
  assert.equal(readCodexProjectInstructionBlock(id, project, codexHome), undefined)
  const message = {
    type: 'response_item', payload: { type: 'message', role: 'user', content: [{
      type: 'input_text',
      text: `# AGENTS.md instructions for ${project}\n\n<INSTRUCTIONS>\nParent rules.\n\n${original.trim()}\n</INSTRUCTIONS>`,
    }, { type: 'input_text', text: '<environment_context>separate runtime metadata</environment_context>' }] },
  }
  const writeRollout = (id: string, ...content: unknown[]) => fs.writeFileSync(
    path.join(sessions, `rollout-test-${id}.jsonl`),
    [{ type: 'session_meta', payload: { id, cwd: project } }, ...content].map(row => JSON.stringify(row)).join('\n') + '\n',
  )
  const turnStarted = { type: 'event_msg', payload: { type: 'task_started' } }
  const turnContext = { type: 'turn_context' }
  writeRollout(id, turnStarted, message, turnContext)
  const block = readCodexProjectInstructionBlock(id, project, codexHome)
  assert.ok(block)
  assert.deepEqual(matchCodexProjectInstruction(block, before, current), { path: 'AGENTS.override.md', version: sha(original) })
  assert.equal(matchCodexProjectInstruction(block, undefined, current), undefined)
  assert.deepEqual(matchCodexProjectInstruction(block, undefined, before), { path: 'AGENTS.override.md' })
  assert.equal(readCodexProjectInstructionBlock(id, base, codexHome), undefined)

  writeRollout('prompt-thread', turnStarted, turnContext, message)
  assert.equal(readCodexProjectInstructionBlock('prompt-thread', project, codexHome), undefined)
  writeRollout('injected-thread', message, turnStarted, turnContext)
  assert.equal(readCodexProjectInstructionBlock('injected-thread', project, codexHome), undefined)
})
