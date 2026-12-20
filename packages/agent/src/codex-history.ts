import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { codexContext } from './task-context.js'
import type { Task, TokenUsage } from '../../protocol/src/types.js'

type SessionIndexEntry = { id: string; thread_name?: string; updated_at?: string }

export function sessionForTaskHistory(task: Pick<Task, 'agent' | 'accountId' | 'remoteSessionId' | 'agentSessions'>) {
  if (task.remoteSessionId) return { agent: task.agent, accountId: task.accountId, sessionId: task.remoteSessionId }
  const parked = Object.entries(task.agentSessions ?? {})
    .filter(([key, session]) => /^(Codex|Claude)(:|$)/.test(key) && session.sessionId)
    .sort(([, a], [, b]) => b.lastSequence - a.lastSequence)[0]
  if (!parked?.[1].sessionId) return undefined
  const [key, session] = parked
  const [agent, legacyAccount] = key.split(':')
  return { agent: agent === 'Claude' ? 'Claude' as const : 'Codex' as const, accountId: session.accountId ?? legacyAccount, sessionId: parked[1].sessionId }
}

const defaultCodexHome = process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex')
const MAX_SESSION_METADATA_BYTES = 1024 * 1024
const MAX_HISTORY_BYTES = 8 * 1024 * 1024
const MAX_HISTORY_MESSAGES = 100
const HISTORY_PAGE_MESSAGES = 10
const MAX_HISTORY_MESSAGE_CHARS = 32_000
const MAX_HISTORY_TOTAL_CHARS = 240_000
const sessionCaches = new Map<string, { loadedAt: number; data: ReturnType<typeof readSessionData> }>()

function readFileSlice(file: string, fromEnd: boolean, maxBytes: number): string {
  let descriptor: number | undefined
  try {
    descriptor = fs.openSync(file, 'r')
    const size = fs.fstatSync(descriptor).size
    const length = Math.min(size, maxBytes)
    const buffer = Buffer.allocUnsafe(length)
    const bytesRead = fs.readSync(descriptor, buffer, 0, length, fromEnd ? size - length : 0)
    return buffer.toString('utf8', 0, bytesRead)
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor)
  }
}

// The desktop client can append runtime metadata to a submitted prompt. It is
// useful to the client, but is not task content and should not appear in Relay
// transcripts or be replayed as part of a resumed task.
export function stripInjectedPromptContext(text: string): string {
  return text
    .replace(/<recommended_plugins\b[^>]*>[\s\S]*?<\/recommended_plugins\s*>/gi, '')
    .replace(/<environment_context\b[^>]*>[\s\S]*?<\/environment_context\s*>/gi, '')
    .replace(/<relay_(?:shared_memory|handoff|checkpoint)\b[^>]*>[\s\S]*?<\/relay_(?:shared_memory|handoff|checkpoint)\s*>/gi, '')
    .replace(/<relay_recovery>[\s\S]*?<\/relay_recovery>/gi, '')
    .replace(/<relay_checkpoint_context>[\s\S]*?<\/relay_checkpoint_context>/gi, '')
    .trim()
}

function rolloutFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return []
  const files: string[] = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...rolloutFiles(target))
    else if (entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) files.push(target)
  }
  return files
}

export function readCodexProjectInstructionBlock(sessionId: string, projectPath: string, codexHome = defaultCodexHome) {
  try {
    const now = Date.now()
    let cache = sessionCaches.get(codexHome)
    if (!cache || now - cache.loadedAt > 60_000) {
      cache = { loadedAt: now, data: readSessionData(codexHome) }
      sessionCaches.set(codexHome, cache)
    }
    let session = cache.data.get(sessionId)
    // A new rollout may appear after the history index was read.
    if (!session) {
      const file = rolloutFiles(path.join(codexHome, 'sessions')).find(file => file.endsWith(`-${sessionId}.jsonl`))
      if (!file) return undefined
      const metadata = readSessionMetadata(file)
      if (metadata?.sessionId !== sessionId) return undefined
      session = { cwd: metadata.cwd, file }
      cache.data.set(sessionId, session)
    }
    if (session.cwd !== projectPath) return undefined
    return codexProjectInstructionBlock(readFileSlice(session.file, false, 2 * 1024 * 1024), projectPath)
  } catch {
    return undefined
  }
}

const instructionHeader = (projectPath?: string) => `# AGENTS.md instructions${projectPath ? ` for ${projectPath}` : ''}\n\n<INSTRUCTIONS>\n`

export function isCodexProjectInstructionMessage(text: string, projectPath: string) {
  return text.startsWith(instructionHeader(projectPath)) || text.startsWith(instructionHeader())
}

export function codexProjectInstructionBlock(prefix: string, projectPath: string) {
  let turnStarted = false
  for (const line of prefix.split('\n')) {
    try {
      const row = JSON.parse(line)
      if (row.type === 'turn_context' || (row.type === 'event_msg' && row.payload?.type === 'user_message')) break
      if (row.type === 'event_msg' && row.payload?.type === 'task_started') {
        if (turnStarted) break
        turnStarted = true
      }
      if (row.type !== 'response_item' || row.payload?.type !== 'message' || row.payload?.role !== 'user') continue
      if (!turnStarted) continue
      // Codex can put environment metadata in a separate part of the same message.
      const instructions = Array.isArray(row.payload.content) ? row.payload.content[0] : undefined
      if (instructions?.type !== 'input_text' || typeof instructions.text !== 'string') break
      const text = instructions.text.trimEnd()
      const header = instructionHeader(projectPath)
      if (text.startsWith(header) && text.endsWith('</INSTRUCTIONS>')) {
        return text.slice(header.length, -'</INSTRUCTIONS>'.length).trim()
      }
      break
    } catch { /* A final line may be partial while Codex writes it. */ }
  }
  return undefined
}

function readSessionMetadata(file: string) {
  // Read only the first row. Active transcripts can be large or partially written.
  const firstLine = readFileSlice(file, false, MAX_SESSION_METADATA_BYTES).split('\n', 1)[0]
  const record = JSON.parse(firstLine) as { type?: string; payload?: { id?: string; session_id?: string; cwd?: string } }
  const sessionId = record.payload?.id ?? record.payload?.session_id
  if (record.type === 'session_meta' && record.payload?.cwd && sessionId) return { sessionId, cwd: record.payload.cwd }
  return undefined
}

function readSessionData(codexHome: string) {
  const result = new Map<string, { cwd: string; file: string }>()
  for (const file of rolloutFiles(path.join(codexHome, 'sessions'))) {
    try {
      const metadata = readSessionMetadata(file)
      if (metadata) result.set(metadata.sessionId, { cwd: metadata.cwd, file })
    } catch { /* Ignore partially written or old rollout files. */ }
  }
  return result
}

export function refreshCodexSessionCache(codexHome?: string) {
  if (codexHome) sessionCaches.delete(codexHome)
  else sessionCaches.clear()
}

function readCodexSessionTitle(file: string) {
  const lines = readFileSlice(file, false, 2 * 1024 * 1024).split('\n')
  for (const line of lines.slice(1)) {
    try {
      const row = JSON.parse(line) as {
        type?: string
        payload?: { type?: string; role?: string; message?: string; content?: Array<{ text?: string }> }
      }
      const payload = row.payload
      const text = row.type === 'event_msg' && payload?.type === 'user_message'
        ? payload.message ?? ''
        : row.type === 'response_item' && payload?.type === 'message' && payload.role === 'user'
          ? payload.content?.map(part => part.text ?? '').filter(Boolean).join('\n') ?? ''
          : ''
      const title = stripInjectedPromptContext(text).replace(/\s+/g, ' ').trim()
      if (title && !/^(?:the following is the codex agent history\b|<turn_aborted\b|the user interrupted the previous turn\b)/i.test(title)) return Array.from(title).slice(0, 100).join('')
    } catch { /* Ignore malformed or partial rollout rows. */ }
  }
  return undefined
}

export function discoverCodexTasks(projectId: string, projectPath: string, codexHome = defaultCodexHome, accountId?: string): Task[] {
  const now = Date.now()
  let sessionCache = sessionCaches.get(codexHome)
  if (!sessionCache || now - sessionCache.loadedAt > 60_000) { sessionCache = { loadedAt: now, data: readSessionData(codexHome) }; sessionCaches.set(codexHome, sessionCache) }
  const sessionData = sessionCache.data
  const indexed = new Map<string, SessionIndexEntry>()
  const indexPath = path.join(codexHome, 'session_index.jsonl')
  const indexContents = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, 'utf8') : ''
  for (const line of indexContents.split('\n')) {
    try {
      const entry = JSON.parse(line) as SessionIndexEntry
      if (entry.id) indexed.set(entry.id, entry)
    } catch { /* Ignore malformed index rows. */ }
  }
  const matches: Task[] = []
  for (const [sessionId, session] of sessionData) {
    if (session.cwd !== projectPath) continue
    const entry = indexed.get(sessionId)
    let fileUpdatedAt = now
    try {
      fileUpdatedAt = fs.statSync(session.file).mtimeMs
    } catch { /* Fall back to the current time for an unreadable rollout file. */ }
    const indexedTime = entry?.updated_at ? Date.parse(entry.updated_at) : 0
    const updatedAt = new Date(Math.max(fileUpdatedAt, Number.isFinite(indexedTime) ? indexedTime : 0)).toISOString()
    const title = entry?.thread_name?.trim() || readCodexSessionTitle(session.file) || 'Codex session'
    matches.push({ id: `codex-${sessionId}`, remoteSessionId: sessionId, projectId, title, agent: 'Codex', ...(accountId ? { accountId } : {}), status: 'completed', createdAt: updatedAt, lastActivityAt: updatedAt })
  }
  return matches.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))
}

export function readCodexSessionHistory(sessionId: string, codexHome = defaultCodexHome): Array<{ role: 'user' | 'assistant'; text: string }> {
  const messages: Array<{ role: 'user' | 'assistant'; text: string }> = []
  const now = Date.now()
  let sessionCache = sessionCaches.get(codexHome)
  if (!sessionCache || now - sessionCache.loadedAt > 60_000) { sessionCache = { loadedAt: now, data: readSessionData(codexHome) }; sessionCaches.set(codexHome, sessionCache) }
  const session = sessionCache.data.get(sessionId)
  if (!session) return messages
  try {
    const fileSize = fs.statSync(session.file).size
    const contents = readFileSlice(session.file, true, MAX_HISTORY_BYTES)
    const lines = contents.split('\n')
    // The first line may start partway through a JSON record when reading a tail.
    if (fileSize > MAX_HISTORY_BYTES) lines.shift()
    for (const line of lines) {
        try {
          const row = JSON.parse(line) as {
            type?: string
            payload?: {
              type?: string
              role?: string
              message?: string
              content?: Array<{ type?: string; text?: string }>
            }
          }
          const payload = row.payload
          let role: 'user' | 'assistant' | undefined
          let text = ''
          if (row.type === 'response_item' && payload?.type === 'message') {
            role = payload.role === 'user' ? 'user' : payload.role === 'assistant' ? 'assistant' : undefined
            text = payload.content?.map(part => part.text ?? '').filter(Boolean).join('\n') ?? ''
          } else if (row.type === 'event_msg') {
            role = payload?.type === 'user_message' ? 'user' : payload?.type === 'agent_message' ? 'assistant' : undefined
            text = payload?.message ?? ''
          }
          const cleanText = role === 'user' ? stripInjectedPromptContext(text) : text
          if (role && cleanText) {
            const visibleText = cleanText.length > MAX_HISTORY_MESSAGE_CHARS
              ? `${cleanText.slice(0, MAX_HISTORY_MESSAGE_CHARS)}\n\n[Earlier content omitted for display.]`
              : cleanText
            messages.push({ role, text: visibleText })
            if (messages.length > MAX_HISTORY_MESSAGES) messages.shift()
          }
        } catch { /* Ignore malformed or partial rollout rows. */ }
    }
  } catch { /* Ignore unreadable rollout files. */ }
  let totalCharacters = messages.reduce((total, message) => total + message.text.length, 0)
  while (messages.length && totalCharacters > MAX_HISTORY_TOTAL_CHARS) {
    totalCharacters -= messages.shift()!.text.length
  }
  return messages
}

export function readCodexSessionHistoryPage(sessionId: string, before?: number, codexHome = defaultCodexHome): { items: Array<{ role: 'user' | 'assistant'; text: string }>; nextCursor: string | null; available: boolean } {
  let sessionCache = sessionCaches.get(codexHome)
  if (!sessionCache || Date.now() - sessionCache.loadedAt > 60_000) { sessionCache = { loadedAt: Date.now(), data: readSessionData(codexHome) }; sessionCaches.set(codexHome, sessionCache) }
  const session = sessionCache.data.get(sessionId)
  if (!session) return { items: [], nextCursor: null, available: false }
  let descriptor: number | undefined
  try {
    descriptor = fs.openSync(session.file, 'r')
    const fileSize = fs.fstatSync(descriptor).size
    const end = Math.min(Math.max(0, before ?? fileSize), fileSize)
    if (!end) return { items: [], nextCursor: null, available: true }
    const start = Math.max(0, end - MAX_HISTORY_BYTES)
    const buffer = Buffer.allocUnsafe(end - start)
    fs.readSync(descriptor, buffer, 0, buffer.length, start)
    const firstNewline = start > 0 ? buffer.indexOf(10) : -1
    const usableStart = start > 0 && firstNewline >= 0 ? start + firstNewline + 1 : start
    const lines = buffer.toString('utf8').split('\n')
    const items: Array<{ role: 'user' | 'assistant'; text: string; start: number }> = []
    let byteOffset = start
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]
      const lineStart = byteOffset
      byteOffset += Buffer.byteLength(line, 'utf8') + (index < lines.length - 1 ? 1 : 0)
      if (lineStart < usableStart) continue
      try {
        const row = JSON.parse(line) as { type?: string; payload?: { type?: string; role?: string; message?: string; content?: Array<{ text?: string }> } }
        const payload = row.payload
        const role: 'user' | 'assistant' | undefined = row.type === 'response_item' && payload?.type === 'message'
          ? payload.role === 'user' ? 'user' : payload.role === 'assistant' ? 'assistant' : undefined
          : row.type === 'event_msg' ? payload?.type === 'user_message' ? 'user' : payload?.type === 'agent_message' ? 'assistant' : undefined
            : undefined
        const text = row.type === 'event_msg' ? payload?.message ?? '' : payload?.content?.map(part => part.text ?? '').filter(Boolean).join('\n') ?? ''
        const cleaned = role === 'user' ? stripInjectedPromptContext(text) : text
        if (!role || !cleaned) continue
        items.push({ role, text: cleaned.length > MAX_HISTORY_MESSAGE_CHARS ? `${cleaned.slice(0, MAX_HISTORY_MESSAGE_CHARS)}\n\n[Earlier content omitted for display.]` : cleaned, start: lineStart })
      } catch { /* Ignore partial or malformed rows. */ }
    }
    const page = items.slice(-HISTORY_PAGE_MESSAGES)
    let totalCharacters = page.reduce((total, item) => total + item.text.length, 0)
    while (page.length && totalCharacters > MAX_HISTORY_TOTAL_CHARS) totalCharacters -= page.shift()!.text.length
    const pageStart = page[0]?.start ?? usableStart
    const nextCursor = pageStart > 0 ? `file:${pageStart}` : null
    return { items: page.map(({ role, text }) => ({ role, text })), nextCursor, available: true }
  } catch {
    return { items: [], nextCursor: null, available: false }
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor)
  }
}

export function readCodexSessionTokenUsage(sessionId: string, codexHome = defaultCodexHome): TokenUsage | undefined {
  return readCodexSessionUsage(sessionId, codexHome)?.tokenUsage
}

export function readCodexSessionUsage(sessionId: string, codexHome = defaultCodexHome) {
  const now = Date.now()
  let sessionCache = sessionCaches.get(codexHome)
  if (!sessionCache || now - sessionCache.loadedAt > 60_000) { sessionCache = { loadedAt: now, data: readSessionData(codexHome) }; sessionCaches.set(codexHome, sessionCache) }
  const session = sessionCache.data.get(sessionId)
  if (!session) return undefined
  const tail = readFileSlice(session.file, true, 64 * 1024).split('\n').reverse()
  for (const line of tail) {
    try {
      const row = JSON.parse(line) as { type?: string; payload?: { info?: { total_token_usage?: Record<string, number> } } }
      const source = row.payload?.info?.total_token_usage
      if (row.type !== 'event_msg') continue
      const context = codexContext(row.payload?.info)
      if (!context && !source?.total_tokens) continue
      return { context, tokenUsage: source?.total_tokens ? {
        inputTokens: source.input_tokens ?? 0,
        cachedInputTokens: source.cached_input_tokens ?? 0,
        outputTokens: source.output_tokens ?? 0,
        totalTokens: source.total_tokens,
      } : undefined }
    } catch { /* Ignore malformed or partial rollout rows. */ }
  }
  return undefined
}
