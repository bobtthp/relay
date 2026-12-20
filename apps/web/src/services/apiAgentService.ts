import { byRecentMessage, messageTime, type AgentName, type AgentService, type Task, type TaskContextStatus } from './agentService'
export type { AgentName }
import type { PendingApproval, ProjectInstructionContent, ProjectInstructionStatus } from '../../../../packages/protocol/src/types.js'
import { isFinalAssistantMessage, isStreamingDelta, type TranscriptMessage } from './chatTranscript.js'
import { authenticatedFetch } from './auth'

type ApiTask = TaskContextStatus & {
  id: string
  remoteSessionId?: string
  title: string
  agent: AgentName
  accountId?: string
  status: 'running' | 'completed' | 'failed' | 'interrupted' | 'waiting_for_approval'
  lastMessageAt?: string
  lastActivityAt: string
  createdAt?: string
  model?: string
  reasoningEffort?: string
  tokenUsage?: { inputTokens: number; cachedInputTokens: number; outputTokens: number; totalTokens: number }
  executionStartedAt?: string
  executionDurationMs?: number
  pendingApprovals?: PendingApproval[]
  handoffTokens?: number
}

/** An API error that keeps the backend's machine-readable `code` (e.g. claude_not_installed). */
export class AgentRequestError extends Error {
  constructor(message: string, readonly code?: string) { super(message) }
}

const requestError = async (response: Response, fallback: string) => {
  try {
    const body = await response.json() as { error?: string; code?: string }
    return new AgentRequestError(body.error || fallback, body.code)
  } catch { return new AgentRequestError(fallback) }
}

const toTask = (task: ApiTask): Task => ({
  id: task.id,
  remoteSessionId: task.remoteSessionId,
  title: task.title,
  agent: task.agent,
  accountId: task.accountId,
  lastMessageAt: messageTime(task.lastMessageAt) ?? messageTime(task.lastActivityAt) ?? messageTime(task.createdAt),
  state: task.status,
  color: task.agent === 'Codex' ? 'violet' : 'orange',
  model: task.model,
  reasoningEffort: task.reasoningEffort,
  tokenUsage: task.tokenUsage,
  context: task.context,
  autoCompact: task.autoCompact !== false,
  compacting: task.compacting,
  executionStartedAt: task.executionStartedAt,
  executionDurationMs: task.executionDurationMs,
  pendingApprovals: task.pendingApprovals,
  handoffTokens: task.handoffTokens,
})

export const apiAgentService: AgentService = {
  async listTasks(projectId) {
    const response = await authenticatedFetch(`/api/projects/${encodeURIComponent(projectId)}/tasks`)
    if (!response.ok) throw await requestError(response, 'Unable to load tasks')
    const body = await response.json() as { items: ApiTask[] }
    return body.items.map(toTask).sort(byRecentMessage)
  },
  async listDeletedTasks(projectId) {
    const response = await authenticatedFetch(`/api/projects/${encodeURIComponent(projectId)}/deleted-tasks`)
    if (!response.ok) throw new Error('Unable to load Codex history')
    const body = await response.json() as { items: Array<{ id: string; title: string; lastActivityAt: string; deletedAt: string }> }
    return body.items
  },
  async restoreDeletedTask(projectId, sessionId) {
    const response = await authenticatedFetch(`/api/projects/${encodeURIComponent(projectId)}/deleted-tasks/${encodeURIComponent(sessionId)}/restore`, { method: 'POST' })
    if (!response.ok) {
      const body = await response.json() as { error?: string }
      throw new Error(body.error ?? 'Unable to restore task')
    }
    return toTask(await response.json() as ApiTask)
  },
  async createTask(projectId, agent, title, model, reasoningEffort, accountId) {
    const response = await authenticatedFetch(`/api/projects/${encodeURIComponent(projectId)}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent, title, model, reasoningEffort, accountId }),
    })
    if (!response.ok) throw await requestError(response, 'Unable to create task')
    return toTask(await response.json() as ApiTask)
  },
  async updateTaskModel(task, model, reasoningEffort) {
    if (!task.id) throw new Error('Task id is missing')
    const response = await authenticatedFetch(`/api/tasks/${encodeURIComponent(task.id)}/model`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, reasoningEffort }),
    })
    if (!response.ok) {
      const body = await response.json() as { error?: string }
      throw new Error(body.error ?? 'Unable to save task model')
    }
    return toTask(await response.json() as ApiTask)
  },
  async switchAgent(task, agent, model, reasoningEffort, accountId) {
    if (!task.id) throw new Error('Task id is missing')
    const response = await authenticatedFetch(`/api/tasks/${encodeURIComponent(task.id)}/agent`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent, model, reasoningEffort, accountId }),
    })
    if (!response.ok) throw await requestError(response, 'Unable to switch agent')
    return toTask(await response.json() as ApiTask)
  },
  async sendMessage(task, message, model, reasoningEffort, clientMessageId) {
    if (!task.id) throw new Error('Task id is missing')
    const response = await authenticatedFetch(`/api/tasks/${task.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, model, reasoningEffort, clientMessageId }),
    })
    if (!response.ok) throw await requestError(response, 'Unable to send message')
    const { event } = await response.json() as { event: { id: string; sequence: number; createdAt: string; payload: { text: string } } }
    return { id: event.id, sequence: event.sequence, taskId: task.id, role: 'user', text: event.payload.text, createdAt: event.createdAt, clientMessageId }
  },
  async interruptTask(task) {
    if (!task.id) throw new Error('Task id is missing')
    const response = await authenticatedFetch(`/api/tasks/${task.id}/interrupt`, { method: 'POST' })
    if (!response.ok) {
      const body = await response.json() as { error?: string }
      throw new Error(body.error ?? 'Unable to interrupt task')
    }
  },
  async compactTask(task) {
    if (!task.id) throw new Error('Task id is missing')
    const response = await authenticatedFetch(`/api/tasks/${encodeURIComponent(task.id)}/compact`, { method: 'POST' })
    if (!response.ok) throw await requestError(response, 'Unable to compact context')
  },
  async deleteTask(task) {
    if (!task.id) throw new Error('Task id is missing')
    const response = await authenticatedFetch(`/api/tasks/${encodeURIComponent(task.id)}`, { method: 'DELETE' })
    if (!response.ok) {
      const bodyText = await response.text()
      let detail = ''
      try {
        const body = JSON.parse(bodyText) as { error?: string }
        detail = body.error ?? ''
      } catch { /* Older backends may return an HTML error page. */ }
      if (response.status === 404 && !detail) throw new Error('The running Relay backend does not have the task delete endpoint yet. Restart the backend and try again.')
      throw new Error(detail || `Unable to delete task (HTTP ${response.status})`)
    }
  },
  async respondToApproval(task, approvalId, approvalResponse) {
    if (!task.id) throw new Error('Task id is missing')
    const response = await authenticatedFetch(`/api/tasks/${task.id}/approvals/${encodeURIComponent(approvalId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(approvalResponse),
    })
    if (!response.ok) {
      const body = await response.json() as { error?: string }
      throw new Error(body.error ?? 'Unable to respond to approval')
    }
  },
}

export type CodexModel = { model: string; agent?: AgentName; displayName: string; description?: string; isDefault?: boolean; hidden?: boolean; defaultReasoningEffort?: string; supportedReasoningEfforts?: Array<{ reasoningEffort: string; description: string }> }

export type AgentAccount = { id: string; name: string; agent: AgentName; configDirectory: string; isDefault?: boolean; createdAt: string; loginCommand: string }

export async function listAgentAccounts(): Promise<AgentAccount[]> {
  const response = await authenticatedFetch('/api/agent-accounts')
  if (!response.ok) throw new Error('Unable to load agent accounts')
  return ((await response.json()) as { items: AgentAccount[] }).items
}

export async function listCodexModels(accountId?: string): Promise<CodexModel[]> {
  const response = await authenticatedFetch(`/api/models${accountId ? `?accountId=${encodeURIComponent(accountId)}` : ''}`)
  if (!response.ok) throw new Error('Unable to load Codex models')
  const body = await response.json() as { items?: CodexModel[] }
  return body.items ?? []
}

export async function listClaudeModels(accountId?: string): Promise<CodexModel[]> {
  const response = await authenticatedFetch(`/api/models?agent=Claude${accountId ? `&accountId=${encodeURIComponent(accountId)}` : ''}`)
  if (!response.ok) throw new Error('Unable to load Claude models')
  const body = await response.json() as { items?: CodexModel[] }
  return body.items ?? []
}

export type Skill = { name: string; description: string; content: string }

export async function listSkills(): Promise<Skill[]> {
  const response = await authenticatedFetch('/api/skills')
  if (!response.ok) throw new Error('Unable to load skills')
  const body = await response.json() as { items?: Skill[] }
  return body.items ?? []
}

export async function getSkill(skillName: string): Promise<Skill> {
  const response = await authenticatedFetch(`/api/skills/${encodeURIComponent(skillName)}`)
  if (!response.ok) throw new Error('Skill not found')
  return response.json() as Promise<Skill>
}

export async function listTaskEvents(taskId: string) {
  return (await listTaskEventPage(taskId)).items
}

export async function listTaskEventPage(taskId: string, before?: number) {
  const response = await authenticatedFetch(`/api/tasks/${taskId}/events${before == null ? '' : '?before=' + before}`)
  if (!response.ok) throw new Error('Unable to load task events')
  const body = await response.json() as { nextBefore?: number | null; items: Array<{ id: string; sequence?: number; taskId: string; type?: string; createdAt: string; payload?: { text?: string; clientMessageId?: string; raw?: unknown; method?: string; itemId?: string; logType?: 'command' | 'test' | 'warning' | 'error' | 'status' | 'change' | 'tool'; progressState?: 'running' | 'completed'; error?: boolean; stderr?: boolean; agent?: AgentName; tokenUsage?: TranscriptMessage['tokenUsage'] } }> }
  const items = body.items.reduce<TranscriptMessage[]>((result, event) => {
    const text = event.payload?.text ?? (event.payload?.raw ? JSON.stringify(event.payload.raw) : '')
    const method = event.payload?.method
    if (!text) return result
    const role = event.type === 'user_message' ? 'user' as const : isFinalAssistantMessage(method) ? 'assistant' as const : 'progress' as const
    const logType = event.payload?.error || event.type === 'error' ? 'error' as const : event.type === 'test_result' ? 'test' as const : event.payload?.logType ?? (event.payload?.stderr ? 'warning' as const : undefined)
    const previous = result.at(-1)
    const deltaMessage = isStreamingDelta(method)
      ? event.payload?.itemId
        ? result.find(item => item.taskId === event.taskId && item.method === method && item.itemId === event.payload?.itemId)
        : previous?.taskId === event.taskId && previous.method === method ? previous : undefined
      : undefined
    if (deltaMessage) {
      deltaMessage.text += text
      deltaMessage.createdAt = event.createdAt
    } else result.push({ id: event.id, sequence: event.sequence, taskId: event.taskId, text, clientMessageId: event.payload?.clientMessageId, method, itemId: event.payload?.itemId, createdAt: event.createdAt, role, eventType: event.type, logType, progressState: event.payload?.progressState, agent: event.payload?.agent, tokenUsage: event.payload?.tokenUsage })
    return result
  }, [])
  return { items, nextBefore: body.nextBefore ?? null }
}

export async function listTaskHistory(taskId: string, before?: string) {
  const query = before == null ? '' : `?before=${encodeURIComponent(String(before))}`
  const response = await authenticatedFetch(`/api/tasks/${taskId}/history${query}`)
  if (!response.ok) throw new Error('Unable to load Codex session history')
  const body = await response.json() as { items: Array<{ role: 'user' | 'assistant'; text: string }>; nextCursor?: string | null }
  return { items: Array.isArray(body.items) ? body.items : [], nextCursor: typeof body.nextCursor === 'string' ? body.nextCursor : null }
}

export async function getTaskProjectInstructions(taskId: string): Promise<ProjectInstructionStatus | null> {
  const response = await authenticatedFetch(`/api/tasks/${encodeURIComponent(taskId)}/project-instructions`, { cache: 'no-store' })
  if (!response.ok) return null
  const status = await response.json() as ProjectInstructionStatus
  return Array.isArray(status?.current) ? status : null
}

export async function getTaskProjectInstructionContent(taskId: string, path: string, signal: AbortSignal): Promise<ProjectInstructionContent> {
  const query = new URLSearchParams({ path })
  const response = await authenticatedFetch(`/api/tasks/${encodeURIComponent(taskId)}/project-instructions/content?${query}`, { signal, cache: 'no-store' })
  if (!response.ok) throw new Error('Unable to load project instruction file')
  return await response.json() as ProjectInstructionContent
}

export async function requestTaskProjectInstructionReload(taskId: string): Promise<void> {
  const response = await authenticatedFetch(`/api/tasks/${encodeURIComponent(taskId)}/project-instructions/reload`, { method: 'POST' })
  if (!response.ok) throw await requestError(response, 'Unable to reload project instructions')
}

export async function getTaskUsage(taskId: string) {
  const response = await authenticatedFetch(`/api/tasks/${taskId}/usage`)
  if (!response.ok) return undefined
  const { tokenUsage, ...status } = await response.json() as TaskContextStatus & { tokenUsage?: Task['tokenUsage'] | null }
  return { ...status, tokenUsage: tokenUsage ?? undefined }
}

export async function setTaskAutoCompact(taskId: string, autoCompact: boolean) {
  const response = await authenticatedFetch(`/api/tasks/${encodeURIComponent(taskId)}/context`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ autoCompact }),
  })
  if (!response.ok) throw await requestError(response, 'Unable to update automatic compaction')
  return await response.json() as TaskContextStatus
}
