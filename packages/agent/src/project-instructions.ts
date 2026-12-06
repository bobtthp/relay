import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ProjectInstructionContent, ProjectInstructionSnapshot, ProjectInstructionStatus } from '../../protocol/src/types.js'

const instructionPaths = [
  'AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md', 'CLAUDE.local.md', '.claude/AGENTS.md', '.claude/CLAUDE.md',
]
const maximumRuleBytes = 1024 * 1024
const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')

export function projectInstructionPath(projectPath: string, file: string) {
  const root = fs.realpathSync(projectPath)
  const project = path.resolve(projectPath)
  const candidate = path.resolve(project, file)
  if (!fs.realpathSync(candidate).startsWith(root + path.sep)) return null
  if (candidate.startsWith(project + path.sep)) return path.relative(project, candidate)
  if (candidate.startsWith(root + path.sep)) return path.relative(root, candidate)
  return null
}

function readRuleBytes(root: string, name: string) {
  const file = fs.realpathSync(path.join(root, name))
  if (!file.startsWith(root + path.sep)) return null
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  try {
    const before = fs.fstatSync(fd)
    if (!before.isFile() || before.size > maximumRuleBytes) return null
    const resolved = fs.realpathSync(file)
    if (!resolved.startsWith(root + path.sep)) return null
    const expected = fs.statSync(resolved)
    if (expected.dev !== before.dev || expected.ino !== before.ino) return null
    const bytes = Buffer.alloc(before.size + 1)
    const size = fs.readSync(fd, bytes, 0, bytes.length, 0)
    const after = fs.fstatSync(fd)
    if (size !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) return null
    return bytes.subarray(0, size)
  } finally {
    fs.closeSync(fd)
  }
}

export function readProjectInstructionContent(projectPath: string, name: string): ProjectInstructionContent | null {
  if (!instructionPaths.includes(name)) return null
  try {
    const bytes = readRuleBytes(fs.realpathSync(projectPath), name)
    return bytes && { version: sha256(bytes), text: bytes.toString('utf8') }
  } catch {
    return null
  }
}

export function readProjectInstructionSnapshot(projectPath: string): ProjectInstructionSnapshot {
  const snapshot: ProjectInstructionSnapshot = { files: [], incomplete: false }
  let root: string
  try { root = fs.realpathSync(projectPath) }
  catch { return { ...snapshot, incomplete: true } }
  for (const name of instructionPaths) {
    try {
      const bytes = readRuleBytes(root, name)
      if (bytes) {
        const context = bytes.toString('utf8').replaceAll('\r\n', '\n').trim()
        snapshot.files.push({ path: name, version: sha256(bytes), contextVersion: sha256(context), contextLength: context.length })
      } else snapshot.incomplete = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') snapshot.incomplete = true
    }
  }
  return snapshot
}

export function compareProjectInstructions(current: ProjectInstructionSnapshot, start?: ProjectInstructionSnapshot): ProjectInstructionStatus {
  if (current.incomplete || start?.incomplete) return { current: current.files, comparison: 'unavailable' }
  if (!start) return { current: current.files, comparison: 'unrecorded' }
  const initial = new Map(start.files.map(file => [file.path, file.version]))
  const unchanged = initial.size === current.files.length && current.files.every(file => initial.get(file.path) === file.version)
  return { current: current.files, sessionStart: start.files, comparison: unchanged ? 'unchanged' : 'changed' }
}

export function matchCodexProjectInstruction(body: string, start: ProjectInstructionSnapshot | undefined, current: ProjectInstructionSnapshot) {
  const text = body.replaceAll('\r\n', '\n').trim()
  for (const snapshot of [start, current]) {
    const files = snapshot?.files
    const candidate = files?.find(file => file.path === 'AGENTS.override.md' && file.contextLength)
      ?? files?.find(file => file.path === 'AGENTS.md' && file.contextLength)
    if (!candidate?.contextLength || !candidate.contextVersion) continue
    const length = candidate.contextLength
    if (length > text.length) continue
    let attempts = 0
    for (let offset = 0; offset >= 0 && offset + length <= text.length;) {
      const end = offset + length
      if (end === text.length || text.startsWith('\n\n', end)) {
        if (sha256(text.slice(offset, end)) === candidate.contextVersion) {
          return snapshot === start ? { path: candidate.path, version: candidate.version } : { path: candidate.path }
        }
        if (++attempts >= 64) break
      }
      const boundary = text.indexOf('\n\n', offset)
      offset = boundary < 0 ? -1 : boundary + 2
    }
  }
  return undefined
}
