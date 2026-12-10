import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { claudeHarnessOptions, codexHarnessOverrides, codexToolFeatureOverrides, harnessProfile, isHarnessId, leanBaseInstructions, leanCatalog } from './harness.js'

const model = { slug: 'm', context_window: 272000, tool_mode: 'code_mode_only', shell_type: 'unified_exec', supports_search_tool: true, experimental_supported_tools: ['clock'] }

test('the native harness leaves both agents as Relay runs them today', () => {
  assert.deepEqual(codexHarnessOverrides(undefined, { id: 'codex-default', configDirectory: '/nonexistent' }), [])
  assert.deepEqual(codexHarnessOverrides('native', { id: 'codex-default', configDirectory: '/nonexistent' }), [])
  assert.equal(claudeHarnessOptions(undefined), undefined)
  assert.equal(claudeHarnessOptions('native'), undefined)
  assert.deepEqual(harnessProfile(undefined), { id: 'native', tools: true, relayContext: true })
})

test('the lean harness gives Claude short instructions and no tools', () => {
  assert.deepEqual(claudeHarnessOptions('lean'), { systemPrompt: leanBaseInstructions, tools: [] })
  assert.deepEqual(harnessProfile('lean'), { id: 'lean', tools: false, relayContext: false })
})

test('the lean harness replaces Codex base instructions and strips its tools, per account', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-harness-home-'))
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-harness-'))
  try {
    const account = { id: 'codex-work', configDirectory: home }
    assert.deepEqual(codexHarnessOverrides('lean', account, directory), codexToolFeatureOverrides, 'no model catalog yet: tool features off, Codex catalog kept')
    fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({ models: [model] }))
    const overrides = codexHarnessOverrides('lean', account, directory)
    assert.deepEqual(overrides.slice(0, codexToolFeatureOverrides.length), codexToolFeatureOverrides)
    const value = (key: string) => JSON.parse(overrides.find(item => item.startsWith(key + '='))!.slice(key.length + 1))
    assert.equal(path.dirname(value('model_catalog_json')), path.join(directory, 'lean', 'codex-work'))
    assert.deepEqual(JSON.parse(fs.readFileSync(value('model_catalog_json'), 'utf8')), leanCatalog({ models: [model] }))
    assert.equal(fs.readFileSync(value('model_instructions_file'), 'utf8'), leanBaseInstructions + '\n')
    fs.writeFileSync(path.join(home, 'models_cache.json'), '{"models":[]}')
    assert.deepEqual(codexHarnessOverrides('lean', account, directory), codexToolFeatureOverrides, 'an unreadable catalog keeps Codex defaults')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('only known harness ids are accepted; an unknown stored id runs native', () => {
  assert.equal(isHarnessId('lean'), true)
  assert.equal(isHarnessId('native'), true)
  assert.equal(isHarnessId('toString'), false)
  assert.equal(isHarnessId('claude-code'), false)
  assert.equal(harnessProfile('claude-code').id, 'native')
})
