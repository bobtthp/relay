import { logParts } from './logFormatting'

export type TokenUsage = { inputTokens: number; cachedInputTokens: number; outputTokens: number; totalTokens: number }

export type TranscriptMessage = {
  id?: string
  taskId?: string
  sequence?: number
  clientMessageId?: string
  delivery?: 'sending' | 'unconfirmed'
  role: 'user' | 'assistant' | 'progress'
  text: string
  createdAt?: string
  method?: string
  itemId?: string
  eventType?: string
  logType?: 'command' | 'test' | 'warning' | 'error' | 'status' | 'change' | 'tool'
  progressState?: 'running' | 'completed'
  /** The agent that produced this message; a task can switch agents mid-way. */
  agent?: 'Codex' | 'Claude'
  /** On a turn-usage log entry: that turn's tokens. On a reply: the tokens of the turn it ended. */
  tokenUsage?: TokenUsage
}

export const TURN_USAGE_METHOD = 'relay/turnUsage'

export function mergeSessionTimeline(history: Array<{ role: 'user' | 'assistant'; text: string }>, events: TranscriptMessage[]): TranscriptMessage[] {
  if (!events.length) return history
  if (!history.length) return events
  // Relay's persisted event stream is the canonical copy of every turn it
  // captured. Keep it intact after completion; only prepend Codex-only turns
  // from before Relay's first matching user message.
  const normalize = (text: string) => text.replace(/\s+/g, ' ').trim()
  const historyUserMessages = new Set(history.filter(message => message.role === 'user').map(message => normalize(message.text)))
  const eventStart = events.findIndex(event => event.role === 'user' && historyUserMessages.has(normalize(event.text)))
  if (eventStart < 0) {
    const merged: TranscriptMessage[] = history.map((message, index) => ({ ...message, id: `history-${index}` }))
    const seen = new Set(merged.map(message => `${message.role}\0${normalize(message.text)}`))
    for (const event of events) {
      // Identical follow-ups are separate requests. There is no shared user
      // message in this branch, so none of them can duplicate native history.
      if (event.role === 'progress' || event.role === 'user') {
        merged.push(event)
        continue
      }
      const key = `${event.role}\0${normalize(event.text)}`
      if (!seen.has(key)) {
        seen.add(key)
        merged.push(event)
      }
    }
    return merged
  }
  const firstHistoryMatch = history.findIndex(message => message.role === 'user' && normalize(message.text) === normalize(events[eventStart].text))
  // Keep every captured event: after an agent switch the current session's
  // history starts mid-task, and earlier turns exist only in Relay's events.
  return [...history.slice(0, firstHistoryMatch), ...events]
}

/**
 * The conversation without execution logs, each turn's token usage moved onto
 * the last reply before it. A turn with no reply of its own keeps no figure.
 */
export function chatMessagesWithUsage(messages: TranscriptMessage[]): TranscriptMessage[] {
  const chat: TranscriptMessage[] = []
  let lastReply: number | undefined
  for (const message of messages) {
    if (message.method === TURN_USAGE_METHOD) {
      if (message.tokenUsage && lastReply !== undefined && chat[lastReply].taskId === message.taskId) chat[lastReply] = { ...chat[lastReply], tokenUsage: message.tokenUsage }
      lastReply = undefined
      continue
    }
    if (isExecutionLog(message)) continue
    if (message.role === 'user') lastReply = undefined
    chat.push(message)
    if (message.role === 'assistant') lastReply = chat.length - 1
  }
  return chat
}

export const isExecutionLog = (message: TranscriptMessage) => message.role === 'progress' || message.logType != null
export const isFinalAssistantMessage = (method?: string) => method === 'item/agentMessage/delta' || method === 'relay/localModel/messageDelta'
export const isStreamingDelta = (method?: string) => isFinalAssistantMessage(method) || method?.endsWith('/outputDelta') === true

export function mergeEventSnapshots(snapshot: TranscriptMessage[], live: TranscriptMessage[], nextBefore?: number | null): TranscriptMessage[] {
  const merged = snapshot.map(message => ({ ...message }))
  for (const message of live) {
    // A reconnect fetches the latest page. Older pages are available again
    // via the cursor and must not be appended after the latest user message.
    if (nextBefore != null && message.sequence != null && message.sequence < nextBefore) continue
    const index = merged.findIndex(item => item.id === message.id || (
      isFinalAssistantMessage(message.method) && item.method === message.method && item.taskId === message.taskId && item.itemId === message.itemId
    ))
    if (index < 0) {
      merged.push(message)
      continue
    }
    const current = merged[index]
    if (message.text.startsWith(current.text) || !current.text.startsWith(message.text)) merged[index] = message
  }
  return merged
}

// A delayed HTTP receipt can arrive after newer socket events.
export function insertUserEvent(current: TranscriptMessage[], event: TranscriptMessage): TranscriptMessage[] {
  if (event.id && current.some(item => item.id === event.id)) return current
  const sequence = event.sequence
  const index = sequence == null ? -1 : current.findIndex(item =>
    item.taskId === event.taskId && item.sequence != null && item.sequence > sequence)
  return index < 0 ? [...current, event] : [...current.slice(0, index), event, ...current.slice(index)]
}

// A completed progress event carries the result for its matching start event.
// Keep separate output streams and never pair commands across turns.
export function executionLogs(messages: TranscriptMessage[]) {
  const pending = new Map<string, { index: number; stream?: number }>()
  const redundant = new Set<number>()
  const rows: Array<TranscriptMessage & { startId?: string }> = []
  for (const message of messages) {
    if (message.role === 'user') pending.clear()
    if (!isExecutionLog(message)) continue
    if (message.itemId) {
      const key = JSON.stringify([message.taskId, message.agent, message.itemId])
      const start = pending.get(key)
      if (message.method === 'item/commandExecution/outputDelta' && start) start.stream = rows.length
      if (message.method === 'relay/progress') {
        if (message.progressState === 'running') pending.set(key, { index: rows.length })
        if (message.progressState === 'completed' && start) {
          // Codex can send both streamed output and the same final aggregate.
          // Keep distinct output, even when the command text happens to match.
          if (start.stream != null) {
            const { command, output } = logParts(message.text)
            if (command != null && output === rows[start.stream].text) redundant.add(start.stream)
          }
          rows[start.index] = { ...message, startId: rows[start.index].id }
          pending.delete(key)
          continue
        }
      }
    }
    rows.push(message)
  }
  return redundant.size ? rows.filter((_, index) => !redundant.has(index)) : rows
}

// Pages are disjoint by sequence. A streamed message can span the page boundary.
export function prependEventPage(older: TranscriptMessage[], newer: TranscriptMessage[]) {
  const result = older.map(item => ({ ...item }))
  for (const item of newer) {
    const previous = isStreamingDelta(item.method) && item.itemId
      ? older.findIndex(entry => entry.taskId === item.taskId && entry.method === item.method && entry.itemId === item.itemId && entry.agent === item.agent)
      : -1
    if (previous >= 0) result[previous] = { ...result[previous], text: result[previous].text + item.text, createdAt: item.createdAt }
    else result.push(item)
  }
  return result
}
