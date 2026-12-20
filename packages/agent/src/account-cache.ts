import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Router } from 'express'

const catalogs = ['remote_plugin_catalog', 'codex_apps_tools', 'codex_apps_server_info']

// Only known catalog files, including those left behind by removed Relay accounts.
function entries(directory: string) {
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false })
  return stat?.isDirectory() ? fs.readdirSync(directory).sort() : []
}

function identify(file: string) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.nlink !== 1 || fs.realpathSync.native(file) !== file) return
  return { file, size: stat.size, modified: stat.mtimeMs, changed: stat.ctimeMs, inode: stat.ino }
}

function scan(directory: string, days: number) {
  const cutoff = Date.now() - days * 86_400_000
  const root = path.join(fs.realpathSync.native(directory), 'agent-accounts')
  const files = []
  for (const id of entries(root)) {
    if (!/^account-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) continue
    const cache = path.join(root, id, 'cache')
    if (!fs.lstatSync(cache, { throwIfNoEntry: false })?.isDirectory() || fs.realpathSync.native(cache) !== cache) continue
    for (const catalog of catalogs) {
      const folder = path.join(cache, catalog)
      for (const name of entries(folder)) {
        if (!/^(?:[a-f0-9]{16}|[a-f0-9]{40})\.json$/.test(name)) continue
        const item = identify(path.join(folder, name))
        if (item && item.modified < cutoff) files.push(item)
      }
    }
  }
  return files
}

export function accountCacheRouter(directory = process.env.RELAY_DATA_DIR ?? path.join(os.homedir(), '.relay-web')) {
  const router = Router()
  router.post(['/', '/clear'], (request, response) => {
    const { days, revision } = request.body ?? {}
    if (days !== 7 && days !== 30) return response.sendStatus(400)
    try {
      const files = scan(directory, days)
      const digest = createHash('sha256').update(JSON.stringify([days, files])).digest('hex')
      if (request.path === '/') {
        return response.json({ count: files.length, bytes: files.reduce((sum, item) => sum + item.size, 0), revision: digest })
      }
      if (revision !== digest) return response.sendStatus(409)
      let count = 0
      let bytes = 0
      for (const item of files) {
        try {
          if (JSON.stringify(identify(item.file)) !== JSON.stringify(item)) continue
          fs.unlinkSync(item.file)
          count++
          bytes += item.size
        } catch { /* Report files that changed or could not be removed. */ }
      }
      return response.json({ count, bytes, skipped: files.length - count })
    } catch {
      return response.sendStatus(500)
    }
  })
  return router
}
