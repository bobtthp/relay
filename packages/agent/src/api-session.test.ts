import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apiBaseInstructions, apiSessionOverrides, leanCatalog } from './api-session.js'

const model = {
  slug: 'm', context_window: 272000, supported_reasoning_levels: [{ effort: 'high' }],
  tool_mode: 'code_mode_only', multi_agent_version: 'v2', apply_patch_tool_type: 'freeform', web_search_tool_type: 'text_and_image',
  shell_type: 'unified_exec', supports_search_tool: true, experimental_supported_tools: ['clock', 'multi_agent_v2_in_code_mode'],
}

test('a lean catalog keeps model limits and removes every tool surface', () => {
  assert.deepEqual(leanCatalog({ models: [model] }), { models: [{
    slug: 'm', context_window: 272000, supported_reasoning_levels: [{ effort: 'high' }],
    shell_type: 'disabled', supports_search_tool: false, experimental_supported_tools: [],
  }] })
  assert.throws(() => leanCatalog({ models: [] }))
})

test('lean session overrides point at files derived from the account catalog', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-'))
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'api-'))
  assert.deepEqual(apiSessionOverrides(home, directory), [], 'no catalog yet keeps the default session')
  fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({ etag: 'x', models: [model] }))
  const overrides = apiSessionOverrides(home, directory)
  const value = (key: string) => JSON.parse(overrides.find(item => item.startsWith(key + '='))!.slice(key.length + 1))
  assert.deepEqual(JSON.parse(fs.readFileSync(value('model_catalog_json'), 'utf8')), leanCatalog({ models: [model] }))
  assert.equal(fs.readFileSync(value('model_instructions_file'), 'utf8'), apiBaseInstructions + '\n')
  assert.ok(overrides.includes('include_environment_context=false') && overrides.includes('skills.include_instructions=false'))
  const written = fs.statSync(value('model_catalog_json')).mtimeMs
  apiSessionOverrides(home, directory)
  assert.equal(fs.statSync(value('model_catalog_json')).mtimeMs, written, 'an unchanged catalog is not rewritten')
  assert.deepEqual(fs.readdirSync(directory).sort(), ['lean-base-instructions.md', 'lean-model-catalog.json'])
})
