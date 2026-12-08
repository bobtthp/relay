import { chmodSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

if (process.platform === 'darwin') {
  const require = createRequire(import.meta.url)
  const root = dirname(require.resolve('node-pty/package.json'))
  // The npm archive ships the macOS helper without execute permission.
  const helper = join(root, 'prebuilds', `darwin-${process.arch}`, 'spawn-helper')
  try {
    chmodSync(helper, 0o755)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    // Source builds put their executable helper in build/Release.
  }
}
