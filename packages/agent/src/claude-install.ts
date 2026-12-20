import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const releases = 'https://downloads.claude.ai/claude-code-releases'
const curl = ['-q', '--fail', '--silent', '--show-error', '--location', '--proto', '=https', '--connect-timeout', '15']
const signature = 'anchor apple generic and identifier "com.anthropic.claude-code" and certificate leaf[subject.OU] = "Q6L2SF6YDW"'

export const managedClaude = () => path.join(process.env.RELAY_DATA_DIR ?? path.join(os.homedir(), '.relay-web'), 'bin', 'claude')
export const compareVersions = (left: string, right: string) => {
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0)
    if (difference) return Math.sign(difference)
  }
  return 0
}

type Release = { version: string; checksum: string; size: number }
async function matches(file: string, release: Release) {
  if ((await stat(file)).size !== release.size) return false
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex') === release.checksum
}

// Stage on the destination volume. Neither a failed install nor a killed updater
// can remove the working executable. Existing processes keep their old inode.
export async function stageClaude(target: string, release: Release, populate: (file: string) => Promise<void>, verify: (file: string) => Promise<void>) {
  const directory = path.dirname(target)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const staging = await mkdtemp(path.join(directory, '.claude-'))
  try {
    const file = path.join(staging, 'claude')
    await populate(file)
    if (!await matches(file, release)) throw new Error('Claude Code checksum mismatch')
    await chmod(file, 0o700)
    await verify(file)
    const { stdout } = await run(file, ['--version'], { timeout: 10000, env: { HOME: os.homedir(), PATH: '/usr/bin:/bin', DISABLE_AUTOUPDATER: '1' } })
    if (stdout.trim().split(/\s+/)[0] !== release.version) throw new Error('Claude Code version mismatch')
    await rename(file, target)
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
  }
}

export async function installClaude(required: string, current: { executable?: string; localVersion?: string }, proxy: NodeJS.ProcessEnv) {
  if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(process.arch)) throw new Error('Relay installs Claude Code on macOS only.')
  const platform = 'darwin-' + process.arch
  const env = { ...process.env, ...proxy }
  const metadata = async (resource: string) => (await run('/usr/bin/curl', [...curl, '--max-time', '30', releases + '/' + resource], { env })).stdout.trim()
  let step = 'read the official release manifest'
  try {
    const version = await metadata('latest')
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error()
    const manifest = JSON.parse(await metadata(version + '/manifest.json'))
    const item = manifest.platforms?.[platform]
    if (manifest.version !== version || item?.binary !== 'claude' || !/^[a-f0-9]{64}$/.test(item.checksum) ||
        !Number.isSafeInteger(item.size) || item.size < 1 || item.size > 1024 ** 3) throw new Error()
    step = 'find a compatible release without downgrading'
    if (compareVersions(version, required) < 0 || (current.localVersion && compareVersions(version, current.localVersion) < 0)) throw new Error()
    const release = { version, checksum: item.checksum, size: item.size }
    step = 'stage the Claude Code binary'
    await stageClaude(managedClaude(), release, async file => {
      if (current.executable && await matches(current.executable, release).catch(() => false)) {
        await copyFile(current.executable, file)
      } else {
        step = 'download Claude Code'
        await run('/usr/bin/curl', [...curl, '--max-time', '300', '--max-filesize', String(item.size), '--output', file, releases + '/' + version + '/' + platform + '/claude'], { env })
      }
      step = 'verify the downloaded checksum'
    }, async file => {
      step = 'verify the Anthropic signing identity'
      await run('/usr/bin/codesign', ['--verify', '-R=' + signature, file], { timeout: 30000 })
      step = 'verify and activate the new version'
    })
  } catch {
    throw new Error('Could not ' + step + '. Existing installations were not changed.')
  }
}
