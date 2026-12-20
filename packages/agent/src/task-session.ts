import type { AgentName, Task } from '../../protocol/src/types.js'

export const taskAccountKey = (agent: AgentName, accountId?: string) =>
  `${agent}:${accountId ?? (agent === 'Claude' ? 'claude-default' : 'codex-default')}`

/** A cursor belongs to a native session, never just an agent type. */
export function switchSession(task: Task, agent: AgentName, accountId: string, lastSequence: number, model?: string, effort?: string) {
  const sessions = { ...task.agentSessions }
  const from = task.agent
  const outgoingKey = taskAccountKey(from, task.accountId)
  const incomingKey = taskAccountKey(agent, accountId)
  if (outgoingKey === incomingKey) return
  sessions[outgoingKey] = {
    accountId: task.accountId, sessionId: task.remoteSessionId, aliases: task.remoteSessionAliases,
    lastSequence: task.remoteSessionId ? task.handoffPending?.sinceSequence ?? lastSequence : 0,
    model: task.model, modelProvider: task.modelProvider, reasoningEffort: task.reasoningEffort,
    context: task.context, memorySession: task.memorySession, memoryRevision: task.memoryRevision,
    checkpointSession: task.checkpointSession, checkpointAfterCompact: task.checkpointAfterCompact,
    historySource: task.projectInstructionHistorySource, reloadPending: task.projectInstructionReloadPending,
  }
  // Unqualified legacy entries are owned by the default account unless explicitly marked.
  const legacy = sessions[agent]
  const key = !sessions[incomingKey] && legacy && taskAccountKey(agent, legacy.accountId) === incomingKey ? agent : incomingKey
  const incoming = sessions[key]
  delete sessions[key]
  task.agent = agent
  task.accountId = accountId
  task.agentSessions = sessions
  task.remoteSessionId = incoming?.sessionId
  task.remoteSessionAliases = incoming?.aliases
  task.projectInstructionReloadPending = incoming?.reloadPending
  task.projectInstructionHistorySource = incoming?.historySource
  task.memorySession = incoming?.memorySession
  task.memoryRevision = incoming?.memoryRevision
  task.checkpointSession = incoming?.checkpointSession
  task.checkpointAfterCompact = incoming?.checkpointAfterCompact
  task.activeTurnId = undefined
  task.model = model || incoming?.model
  task.context = incoming?.model === task.model ? incoming?.context : {}
  task.modelProvider = incoming?.modelProvider
  task.reasoningEffort = effort || (task.model === incoming?.model ? incoming?.reasoningEffort : undefined)
  task.handoffPending = { from: task.handoffPending?.from ?? from, sinceSequence: incoming?.sessionId ? incoming.lastSequence : 0 }
}

// Persist handoffPending until THIS session has finished a turn with the handoff.
// A retry, crash, or immediate second switch must not lose unseen work.
const sent = new WeakMap<Task, NonNullable<Task['handoffPending']>>()
export function markHandoffSent(task: Task) {
  if (task.handoffPending) sent.set(task, task.handoffPending)
}
export function finishHandoff(task: Task, completed: boolean) {
  if (completed && sent.get(task) === task.handoffPending) task.handoffPending = undefined
  sent.delete(task)
}
