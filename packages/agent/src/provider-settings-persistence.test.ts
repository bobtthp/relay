import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

test('Claude context settings round-trip on disk and ignore invalid stored overrides', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-claude-context-'))
  const previous = process.env.RELAY_DATA_DIR
  process.env.RELAY_DATA_DIR = directory
  try {
    const { readProviderSettings, writeProviderSettings } = await import('./provider-settings.js')
    writeProviderSettings({ claudeContextWindow: 65536, claudeAutoCompactPercent: 50 })
    assert.deepEqual(readProviderSettings(), { claudeContextWindow: 65536, claudeAutoCompactPercent: 50 })
    writeProviderSettings({})
    assert.deepEqual(readProviderSettings(), {})
    fs.writeFileSync(path.join(directory, 'provider-settings.json'), JSON.stringify({ claudeContextWindow: '65536', claudeAutoCompactPercent: 101 }))
    assert.deepEqual(readProviderSettings(), {})
  } finally {
    if (previous === undefined) delete process.env.RELAY_DATA_DIR
    else process.env.RELAY_DATA_DIR = previous
    fs.rmSync(directory, { recursive: true, force: true })
  }
})
