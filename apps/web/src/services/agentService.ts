export type AgentName = 'Codex' | 'Claude'

export type TaskContextStatus = {
  context?: import('../../../../packages/protocol/src/types.js').ContextUsage & { threshold?: number; thresholdPercent?: number }
  autoCompact?: boolean
  compacting?: boolean
}

export type Task = TaskContextStatus & {
  id?: string
  remoteSessionId?: string
  title: string
  agent: AgentName
  accountId?: string
  lastMessageAt?: number
  state: 'running' | 'completed' | 'failed' | 'interrupted' | 'waiting_for_approval'
  color: 'violet' | 'orange'
  model?: string
  reasoningEffort?: string
  tokenUsage?: { inputTokens: number; cachedInputTokens: number; outputTokens: number; totalTokens: number }
  executionStartedAt?: string
  executionDurationMs?: number
  /** Estimated tokens spent on agent handoffs and checkpoint rules. */
  handoffTokens?: number
  pendingApprovals?: Array<{ id: string; kind: 'command' | 'file_change' | 'permissions' | 'mcp_form' | 'mcp_url' | 'user_input'; reason?: string; command?: string; cwd?: string; networkContext?: Record<string, unknown>; permissions?: Record<string, unknown>; changes?: Array<{ path: string; kind: string; diff: string }>; serverName?: string; message?: string; requestedSchema?: Record<string, unknown>; url?: string; elicitationId?: string; questions?: Array<{ id: string; header: string; question: string; isOther?: boolean; isSecret?: boolean; options?: Array<{ label: string; description: string }> }>; canApprove: boolean }>
}

export type AgentService = {
  listTasks(projectId: string): Promise<Task[]>
  listDeletedTasks(projectId: string): Promise<Array<{ id: string; title: string; lastActivityAt: string; deletedAt: string }>>
  restoreDeletedTask(projectId: string, sessionId: string): Promise<Task>
  createTask(projectId: string, agent: AgentName, title: string, model?: string, reasoningEffort?: string, accountId?: string): Promise<Task>
  updateTaskModel(task: Task, model: string, reasoningEffort: string): Promise<Task>
  switchAgent(task: Task, agent: AgentName, model?: string, reasoningEffort?: string, accountId?: string): Promise<Task>
  sendMessage(task: Task, message: string, model?: string, reasoningEffort?: string, clientMessageId?: string): Promise<import('./chatTranscript').TranscriptMessage>
  interruptTask(task: Task): Promise<void>
  compactTask(task: Task): Promise<void>
  deleteTask(task: Task): Promise<void>
  respondToApproval(task: Task, approvalId: string, response: Record<string, unknown>): Promise<void>
}

export function messageTime(value?: string) {
  const time = Date.parse(value ?? '')
  return Number.isFinite(time) ? time : undefined
}

export function byRecentMessage(a: Task, b: Task) {
  if (a.lastMessageAt === b.lastMessageAt) return 0
  return (b.lastMessageAt ?? -Infinity) - (a.lastMessageAt ?? -Infinity)
}
