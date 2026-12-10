export type AgentName = 'Codex' | 'Claude'

/** What Relay sends the agent around the model. `native`: the agent's own setup with Relay's context; `lean`: short instructions and no tools. */
export type HarnessId = 'native' | 'lean'

export type TaskStatus = 'running' | 'completed' | 'failed' | 'interrupted' | 'waiting_for_approval'

export type TokenUsage = {
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  totalTokens: number
}

export type PendingApproval = {
  id: string
  kind: 'command' | 'file_change' | 'permissions' | 'mcp_form' | 'mcp_url' | 'user_input'
  reason?: string
  command?: string
  cwd?: string
  networkContext?: Record<string, unknown>
  permissions?: Record<string, unknown>
  changes?: Array<{ path: string; kind: string; diff: string }>
  serverName?: string
  message?: string
  requestedSchema?: Record<string, unknown>
  url?: string
  elicitationId?: string
  questions?: Array<{ id: string; header: string; question: string; isOther?: boolean; isSecret?: boolean; options?: Array<{ label: string; description: string }> }>
  canApprove: boolean
}

export type Machine = {
  id: string
  name: string
  status: 'connected' | 'offline'
  platform: string
  architecture: string
}

export type Project = {
  id: string
  machineId: string
  name: string
  path: string
  branch: string
  clean: boolean
}

export type ProjectInstructionFile = {
  path: string
  version: string
  /** Fingerprint of the trimmed text as it appears inside the Codex instruction block. */
  contextVersion?: string
  contextLength?: number
}

export type ProjectInstructionContent = {
  version: string
  text: string
}

export type LoadedProjectInstruction = { path: string; version?: string }

export type ProjectInstructionSnapshot = {
  files: ProjectInstructionFile[]
  incomplete: boolean
}

export type ProjectInstructionStatus = {
  current: ProjectInstructionFile[]
  comparison: 'unchanged' | 'changed' | 'unrecorded' | 'unavailable'
  sessionStart?: ProjectInstructionFile[]
  loaded?: { source: 'codex-transcript' | 'claude-hook'; files: LoadedProjectInstruction[] }
  canReload?: boolean
  reloadPending?: boolean
}

export type Task = {
  id: string
  projectId: string
  title: string
  agent: AgentName
  /** Local CLI account profile used by this task. */
  accountId?: string
  status: TaskStatus
  createdAt: string
  lastActivityAt: string
  remoteSessionId?: string
  remoteSessionAliases?: string[]
  /** Files on disk when Relay started each native session. */
  projectInstructionSnapshots?: Record<string, ProjectInstructionSnapshot>
  loadedClaudeInstructions?: Record<string, string[]>
  projectInstructionReloadPending?: boolean
  /** Keep the original transcript available after a rules reload opens a fresh session. */
  projectInstructionHistorySource?: { agent: AgentName; accountId?: string; sessionId: string }
  model?: string
  /** Chosen when the task starts and kept for its life, across agent switches. Absent means `native`. */
  harness?: HarnessId
  /** Estimated extra tokens spent on shared project memory: injected context and memory reads/writes. */
  memoryTokens?: { injected: number; tools: number }
  /** Memory directory the agent's session already knows about (set at session start or by a one-time primer). */
  memorySession?: string
  /** Whether the current agent session already received the checkpoint rule. */
  checkpointSession?: boolean
  /** The latest compaction boundary whose working notes still need to be carried forward. */
  checkpointAfterCompact?: string
  /**
   * Sessions of the agents this task is not currently using, so switching back
   * resumes them. `lastSequence` is the last event that agent saw.
   */
  agentSessions?: Record<string, { sessionId?: string; lastSequence: number; memorySession?: string; checkpointSession?: boolean; checkpointAfterCompact?: string; accountId?: string }>
  /** Set by an agent switch; the next turn receives a handoff built from events after `sinceSequence`. */
  handoffPending?: { from: AgentName; sinceSequence: number }
  /** Estimated tokens spent on agent handoffs and checkpoint rules. */
  handoffTokens?: number
  /** Codex model provider the thread was last started or resumed with. */
  modelProvider?: string
  reasoningEffort?: string
  tokenUsage?: TokenUsage
  activeTurnId?: string
  executionStartedAt?: string
  executionDurationMs?: number
  pendingApprovals?: PendingApproval[]
}

export type SessionEvent = {
  id: string
  taskId: string
  type: 'assistant_message' | 'file_change' | 'test_result' | 'user_message' | 'approval_request' | 'error'
  payload: Record<string, unknown>
  sequence: number
  createdAt: string
}
