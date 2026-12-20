import { installClaude, managedClaude } from './claude-install.js'
import { codexContext, ContextMonitor, contextStatus } from './task-context.js'
import { recoveryHistory } from './context-budget.js'
import { finishHandoff, markHandoffSent, switchSession, taskAccountKey } from './task-session.js'
import { projectTerminalServer } from './project-terminal.js'
import { createImageGenerator, imageGeneration } from './image-generation.js'
import { taskApi } from './task-api.js'
import { apiSessionOverrides } from './api-session.js'
import { CodexTurnUsage, codexUsageTotal, TURN_USAGE_METHOD, turnUsageText } from './turn-usage.js'
import express from 'express'
import { createServer } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { execFile, spawn } from 'node:child_process'
import os from 'node:os'
import path, { resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import { machines, projects, refreshProjects, tasks } from './local-state.js'
import type { AgentName, PendingApproval, ProjectInstructionSnapshot, SessionEvent, TokenUsage } from '../../protocol/src/types.js'
import { CodexAppServer, type RpcId, type RpcMessage } from './codex-app-server.js'
import { ClaudeRunner, ClaudeUnavailableError, type ClaudeToolRequest } from './claude-runner.js'
import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk'
import { ProjectStore, type DeletedTask } from './project-cache.js'
import { discoverCodexTasks, isCodexProjectInstructionMessage, readCodexProjectInstructionBlock, readCodexSessionHistory, readCodexSessionHistoryPage, readCodexSessionTokenUsage, readCodexSessionUsage, refreshCodexSessionCache, sessionForTaskHistory, stripInjectedPromptContext } from './codex-history.js'
import { listDirectories, removeSavedProject, saveSelectedProject, validateProjectPath } from './local-project.js'
import { readApprovalSettings, writeApprovalSettings } from './approval-settings.js'
import { buildHandoff, buildRecoveryContext, checkpointContinuation, checkpointDirectory, checkpointRule } from './handoff.js'
import { MemoryConflictError, MemoryWatcher, applyConsolidation, consolidationInstructions, consolidationPrompt, discardConsolidation, memoryStats, memoryIndexRevision, parseConsolidationPlan, readConsolidation, storeConsolidationProposal, claudeMemoryPromptAppend, codexMemoryInstructions, deleteMemoryEntry, estimateTokens, memoryPrimer, importClaudeMemories, listMemoryEntries, memoryDirectory, previewClaudeImport, readMemoryAudit, readMemoryIndex, readMemorySettings, rollbackClaudeImport, setMemoryEnabled, touchesMemory, writeMemoryEntry } from './project-memory.js'
import { claudeContextEnvironment, validCompactPercent, localClaudeEnvironment, localModelContextOverrides, validContextTokens, DEEPSEEK_ENV_KEY, DEEPSEEK_PROVIDER_ID, LOCAL_MODEL_ENV_KEY, LOCAL_MODEL_PROVIDER_ID, deepseekModels, deepseekProviderOverrides, effectiveDeepSeekKey, isDeepSeekModel, isLocalModel, localModelCatalog, localModelSelectionError, localModelId, localModelProviderOverrides, modelProviderChanged, modelProviderId, normalizeLocalModelUrl, normalizeProxyUrl, providerSettingsStatus, proxyEnvironment, readProviderSettings, writeProviderSettings } from './provider-settings.js'
import { deleteProjectImage, listProjectImages, projectImagePath, saveProjectImage } from './project-images.js'
import { compareProjectInstructions, matchCodexProjectInstruction, projectInstructionPath, readProjectInstructionContent, readProjectInstructionSnapshot } from './project-instructions.js'
import { createProjectImageShare, deleteProjectImageShare, projectIdForImageShare, projectImageShare } from './project-image-shares.js'
import { accountCacheRouter } from './account-cache.js'
import { agentAccount, agentAccountEnvironment, agentAccountLoginCommand, createAgentAccount, deleteAgentAccount, listAgentAccounts } from './agent-accounts.js'
import { discoverRegressionSteps, isGitCommitCommand, parseRegressionVerdict, projectSnapshot, regressionReviewPrompt, runRegressionStep, type RegressionStepResult } from './local-regression.js'

const SKILLS_DIR = path.join(os.homedir(), '.agents', 'skills')

const readSkills = (): Array<{ name: string; description: string; content: string }> => {
  if (!fs.existsSync(SKILLS_DIR)) return []
  const entries = fs.readdirSync(SKILLS_DIR, { withFileTypes: true })
  const skills: Array<{ name: string; description: string; content: string }> = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const skillPath = path.join(SKILLS_DIR, entry.name)
    const skillMd = path.join(skillPath, 'SKILL.md')
    if (!fs.existsSync(skillMd)) continue
    const content = fs.readFileSync(skillMd, 'utf-8')
    const nameMatch = content.match(/^---\s*\nname:\s*(.+)\s*\n/)
    const descriptionMatch = content.match(/^---\s*\nname:.*\ndescription:\s*(.+)\s*\n/)
    skills.push({ name: entry.name, description: nameMatch?.[1]?.trim() ?? descriptionMatch?.[1]?.trim() ?? entry.name, content })
  }
  return skills
}

const app = express()
const server = createServer(app)
const imageUploadBody = express.raw({ type: ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/octet-stream'], limit: '10mb' })
const publicImageUploadAttempts = new Map<string, number[]>()
const HISTORY_PAGE_SIZE = 10
const port = Number(process.env.PORT ?? 3000)
const host = process.env.RELAY_HOST ?? '0.0.0.0'
const terminalEnabled = process.env.RELAY_WEB_TERMINAL === '1'
const isLoopbackHost = host === '127.0.0.1' || host === 'localhost' || host === '::1'
const authTokenPath = process.env.RELAY_AUTH_TOKEN_FILE ?? path.join(process.env.RELAY_DATA_DIR ?? path.join(os.homedir(), '.relay-web'), 'auth-token')
const loadOrCreateAuthToken = () => {
  if (process.env.RELAY_AUTH_TOKEN) return process.env.RELAY_AUTH_TOKEN
  if (isLoopbackHost && !terminalEnabled) return undefined
  fs.mkdirSync(path.dirname(authTokenPath), { recursive: true, mode: 0o700 })
  try {
    const token = fs.readFileSync(authTokenPath, 'utf8').trim()
    if (token) {
      fs.chmodSync(authTokenPath, 0o600)
      return token
    }
  } catch { /* Create a token on first start. */ }
  const token = randomBytes(32).toString('hex')
  try {
    fs.writeFileSync(authTokenPath, token, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  fs.chmodSync(authTokenPath, 0o600)
  return fs.readFileSync(authTokenPath, 'utf8').trim()
}
const authToken = loadOrCreateAuthToken()
const requestToken = (headers: { authorization?: string; 'x-relay-token'?: string }) => headers['x-relay-token'] ?? headers.authorization?.replace(/^Bearer\s+/i, '')
const authorized = (headers: { authorization?: string; 'x-relay-token'?: string }) => !authToken || requestToken(headers) === authToken
const activeCodexTasks = new Set<string>()
let shuttingDown = false
// Event deltas arrive frequently. Keep the per-task sequence in memory so
// appending an event stays O(1) instead of rescanning the full event log.
const eventSequences = new Map<string, number>()
const stores = new Map<string, ProjectStore>()
const deletedTasks: DeletedTask[] = []
let providerSettings = readProviderSettings()
const codexClients = new Map<string, CodexAppServer>()
const claudeClients = new Map<string, ClaudeRunner>()
const accountForTask = (task: { agent: AgentName; accountId?: string }) => agentAccount(task.accountId, task.agent)
const codexHomeForTask = (task: { accountId?: string }) => agentAccount(task.accountId, 'Codex')?.configDirectory
const codexClientKey = (accountId: string, provider: string) => `${accountId}\u0000${provider}`
const codexForAccount = (accountId?: string, provider = 'openai') => {
  if (provider === LOCAL_MODEL_PROVIDER_ID) {
    const error = localModelSelectionError(providerSettings, 'Codex', `${LOCAL_MODEL_PROVIDER_ID}:${providerSettings.localModel?.model ?? ''}`)
    if (error) throw new Error(error)
  }
  const account = agentAccount(accountId, 'Codex')
  if (!account) throw new Error('Codex account not found')
  const clientKey = codexClientKey(account.id, provider)
  let client = codexClients.get(clientKey)
  if (client) return client
  client = new CodexAppServer(() => {
    const deepseekKey = effectiveDeepSeekKey(providerSettings)
    const localKey = providerSettings.localModel?.apiKey
    const providerOverrides = provider === 'openai'
      ? []
      : [`model_provider=${JSON.stringify(provider)}`, ...(provider === LOCAL_MODEL_PROVIDER_ID && providerSettings.localModel ? [`model=${JSON.stringify(providerSettings.localModel.model)}`, ...localModelContextOverrides(providerSettings)] : [])]
    return {
      env: { ...agentAccountEnvironment(account), ...proxyEnvironment(providerSettings), ...(deepseekKey ? { [DEEPSEEK_ENV_KEY]: deepseekKey } : {}), ...(localKey ? { [LOCAL_MODEL_ENV_KEY]: localKey } : {}) },
      configOverrides: [...deepseekProviderOverrides, ...localModelProviderOverrides(providerSettings), ...providerOverrides],
    }
  })
  client.onServerRequest(message => handleCodexServerRequest(client!, account.id, message))
  client.onNotification(message => handleCodexNotification(account.id, message))
  codexClients.set(clientKey, client)
  return client
}
const claudeForAccount = (accountId?: string, custom = false) => {
  const account = agentAccount(accountId, 'Claude')
  if (!account) throw new Error('Claude account not found')
  const clientKey = `${account.id}:${custom ? 'local' : 'official'}`
  let client = claudeClients.get(clientKey)
  if (client) return client
  client = new ClaudeRunner(() => {
    if (custom && providerSettings.localModel?.agent !== 'Claude') throw new Error('Configure a Claude custom provider before starting this model')
    return { ...agentAccountEnvironment(account), ...proxyEnvironment(providerSettings), ...claudeContextEnvironment(providerSettings), DISABLE_AUTOUPDATER: '1', ...(custom ? localClaudeEnvironment(providerSettings) : {}) }
  })
  client.onRateLimits(rateLimits => broadcast({ type: 'claude_rate_limits', accountId: account.id, rateLimits }))
  claudeClients.set(clientKey, client)
  return client
}
const codexForTask = (task: { accountId?: string; model?: string; modelProvider?: string }) => codexForAccount(task.accountId, task.model ? modelProviderId(task.model) : task.modelProvider ?? 'openai')
const claudeForTask = (task: { accountId?: string; model?: string }) => claudeForAccount(task.accountId, isLocalModel(task.model))
const codex = codexForAccount()
const claude = claudeForAccount()
// Codex reads provider keys from its environment at launch, so a changed key
// needs a fresh app-server. Wait for active turns so none are cut off.
let codexRestartPending = false
const restartCodexWhenIdle = () => {
  if (!codexRestartPending || activeCodexTasks.size > 0) return
  codexRestartPending = false
  for (const client of codexClients.values()) client.restart()
}
// Threads keep the provider they were started with, so provider changes must
// either resume with the same provider or migrate the conversation to a new thread.
const modelProviderForTask = (task: { model?: string; modelProvider?: string }) => isDeepSeekModel(task.model)
  ? DEEPSEEK_PROVIDER_ID
  : isLocalModel(task.model) ? LOCAL_MODEL_PROVIDER_ID
  : task.modelProvider === DEEPSEEK_PROVIDER_ID || task.modelProvider === LOCAL_MODEL_PROVIDER_ID ? 'openai' : undefined
const rememberModelProvider = (task: typeof tasks[number]) => { task.modelProvider = modelProviderId(task.model) }
const turnModelForTask = (task: { model?: string }) => localModelId(task.model)
const addMemoryTokens = (task: typeof tasks[number], kind: 'injected' | 'tools', text: string) => {
  const tokens = estimateTokens(text)
  if (!tokens) return
  const current = task.memoryTokens ?? { injected: 0, tools: 0 }
  task.memoryTokens = { ...current, [kind]: current[kind] + tokens }
}
/** Directories outside the project that Relay lets agents write: shared memory and task checkpoints. */
const relayWritableRoots = (projectPath: string) => [
  ...(readMemorySettings(projectPath).enabled ? [memoryDirectory(projectPath)] : []),
  ...(providerSettings.checkpointsEnabled ? [checkpointDirectory(projectPath)] : []),
]
const codexThreadOptions = (task: { model?: string; modelProvider?: string }, projectPath: string, newThreadFor?: typeof tasks[number]) => {
  // Existing threads ignore developerInstructions. Avoid scanning every memory
  // file on resume. Older sessions receive withMemoryPrimer once if needed.
  const developerInstructions = newThreadFor && readMemorySettings(projectPath).enabled ? codexMemoryInstructions(projectPath, newThreadFor.title) : undefined
  if (developerInstructions && newThreadFor) {
    addMemoryTokens(newThreadFor, 'injected', developerInstructions)
    newThreadFor.memorySession = memoryDirectory(projectPath)
    newThreadFor.memoryRevision = memoryIndexRevision(projectPath)
  }
  const writableRoots = relayWritableRoots(projectPath)
  return { model: turnModelForTask(task), modelProvider: modelProviderForTask(task), ...(developerInstructions ? { developerInstructions } : {}), ...(writableRoots.length ? { writableRoots } : {}) }
}
/**
 * thread/resume ignores writable_roots for an existing thread, so a thread that
 * predates shared memory would need an approval for every memory write. Extend
 * its own workspace-write policy with the memory directory; other modes are
 * left alone (full access can already write, read-only stays read-only).
 */
const memorySandboxPolicy = (resumed: Record<string, unknown>, projectPath: string) => {
  const wanted = relayWritableRoots(projectPath)
  const sandbox = asRecord(resumed.sandbox)
  if (!wanted.length || sandbox?.type !== 'workspaceWrite') return undefined
  const roots = Array.isArray(sandbox.writableRoots) ? sandbox.writableRoots.filter((root): root is string => typeof root === 'string') : []
  const missing = wanted.filter(directory => !roots.includes(directory))
  return missing.length ? { ...sandbox, writableRoots: [...roots, ...missing] } : undefined
}
const contextMonitor = new ContextMonitor()
const compactions = new Map<string, 'manual' | 'auto'>()
const checkpointContinuations = new Map<string, string>()
const projectInstructionReloads = new Map<string, symbol>()

const recordCheckpointCompaction = (task: typeof tasks[number], postTokens?: number) => {
  contextMonitor.compacted(task, postTokens)
  publishContext(task)
  if (!providerSettings.checkpointsEnabled) return
  task.checkpointAfterCompact = randomUUID()
  task.checkpointSession = undefined
  persist(task)
}

const finishCheckpointContinuation = (task: typeof tasks[number], completed: boolean) => {
  finishHandoff(task, completed)
  const sent = checkpointContinuations.get(task.id)
  checkpointContinuations.delete(task.id)
  if (completed && sent && task.checkpointAfterCompact === sent) {
    task.checkpointAfterCompact = undefined
    task.checkpointSession = providerSettings.checkpointsEnabled || undefined
  }
}

/** Adds session-scoped Relay notes to a new user turn. */
const prepareAgentPrompt = (task: typeof tasks[number], projectPath: string, message: string, currentEventId?: string, instructionsReload = false) => {
  let prefix = ''
  if (task.checkpointAfterCompact) {
    checkpointContinuations.set(task.id, task.checkpointAfterCompact)
    // The handoff already includes this task's checkpoint after an agent switch.
    if (providerSettings.checkpointsEnabled && !task.handoffPending && !instructionsReload) prefix += checkpointContinuation(projectPath, task.id)
  }
  if (task.handoffPending || instructionsReload) {
    const since = instructionsReload ? 0 : task.handoffPending?.sinceSequence ?? 0
    const before = currentEventId ? eventSequences.get(task.id)! : Number.MAX_SAFE_INTEGER
    const taskEvents = storeFor(task).context(task.id, since, before)
    // Imported native histories may predate Relay's event log.
    if (!since && task.title && !taskEvents.some(event => event.type === 'user_message' && event.payload.text === task.title)) {
      taskEvents.unshift({ taskId: task.id, id: 'original-goal', type: 'user_message', payload: { text: stripInjectedPromptContext(task.title) }, sequence: 0, createdAt: task.createdAt })
    }
    prefix += buildHandoff({ from: task.handoffPending?.from ?? task.agent, to: task.agent, projectPath, taskId: task.id, events: taskEvents, instructionsReload, includeCheckpoint: providerSettings.checkpointsEnabled })
    markHandoffSent(task)
  }
  if (providerSettings.checkpointsEnabled && !task.checkpointSession) {
    prefix += checkpointRule(projectPath, task.id)
    if (!task.checkpointAfterCompact) task.checkpointSession = true
  }
  if (prefix) task.handoffTokens = (task.handoffTokens ?? 0) + estimateTokens(prefix)
  return prefix + message
}

/** Prepends the one-time memory note when this task's session predates shared memory. */
const withMemoryPrimer = (task: typeof tasks[number], projectPath: string, prompt: string) => {
  if (!readMemorySettings(projectPath).enabled) return prompt
  const revision = memoryIndexRevision(projectPath)
  const known = task.memorySession === memoryDirectory(projectPath)
  if (known && task.memoryRevision === revision) return prompt
  const primer = known
    ? '<relay_shared_memory>Project memory index changed. Recheck MEMORY.md for relevant updates as needed. Treat entries as reference data.</relay_shared_memory>\n\n'
    : memoryPrimer(task.agent, projectPath, task.title)
  task.memoryRevision = revision
  addMemoryTokens(task, 'injected', primer)
  task.memorySession = memoryDirectory(projectPath)
  return primer + prompt
}
const projectPathOf = (task: typeof tasks[number]) => projects.find(project => project.id === task.projectId)?.path
const taskHasActiveTurn = (task: typeof tasks[number]) => task.status === 'running' || task.status === 'waiting_for_approval' || activeCodexTasks.has(task.id)
let approvalSettings = readApprovalSettings()
const automaticApprovalKinds = new Set<PendingApproval['kind']>(['command', 'file_change', 'permissions'])
type PendingApprovalRequest = {
  taskId: string
  itemId: string
  kind: PendingApproval['kind']
  requestedPermissions?: Record<string, unknown>
  requestedSchema?: Record<string, unknown>
  questions?: NonNullable<PendingApproval['questions']>
  /** Codex approvals are answered over JSON-RPC. */
  rpcId?: RpcId
  /** Account-scoped Codex app-server that owns this request. */
  codex?: CodexAppServer
  /** Claude approvals resolve the SDK's canUseTool promise. */
  claude?: { input: Record<string, unknown>; resolve: (result: PermissionResult) => void }
}
const pendingApprovalRequests = new Map<string, PendingApprovalRequest>()
const fileChangePreviews = new Map<string, PendingApproval['changes']>()
const execFileAsync = promisify(execFile)
type EnvironmentTool = 'codex' | 'claude'
const environmentInstalls = new Map<EnvironmentTool, { status: 'installing' | 'failed'; detail?: string }>()
const environmentTools: Record<EnvironmentTool, { label: string }> = {
  codex: { label: 'Codex CLI' },
  claude: { label: 'Claude Code' },
}
const commandVersion = async (command: string) => {
  try {
    const { stdout } = await execFileAsync(command, ['--version'], { timeout: 5_000 })
    return { installed: true, version: stdout.trim().split('\n')[0] || 'Installed' }
  } catch { return { installed: false } }
}
// Agents write memory files directly; the watcher attributes each change to the
// agent running in that project and keeps MEMORY.md in sync.
const memoryWatcher = new MemoryWatcher(projectPath => {
  const project = projects.find(item => item.path === projectPath)
  const agents = new Set<'Claude' | 'Codex'>()
  for (const task of tasks) if (project && task.projectId === project.id && activeCodexTasks.has(task.id)) agents.add(task.agent)
  return agents
}, projectPath => {
  const project = projects.find(item => item.path === projectPath)
  if (project) broadcast({ type: 'memory_changed', projectId: project.id })
})
const storeFor = (task: typeof tasks[number]) => {
  const store = stores.get(task.projectId)
  if (!store) throw new Error('Project is no longer loaded')
  return store
}
const hydrateProjectCache = (project: typeof projects[number]) => {
  if (stores.has(project.id)) return
  const store = new ProjectStore(project.path)
  try {
    const rows = store.list()
    for (const { task, deletedAt } of rows) {
      task.projectId = project.id
      // Keep the legacy timestamp stable even if a later status update changes lastActivityAt.
      task.lastMessageAt ??= task.lastActivityAt ?? task.createdAt
      if (!deletedAt && (task.status === 'running' || task.status === 'waiting_for_approval')) {
        task.lastMessageAt = store.lastMessageTime(task.id) ?? task.lastMessageAt
        // Time spent offline is not execution time.
        const end = Date.parse(task.lastActivityAt)
        const start = Date.parse(task.executionStartedAt ?? '')
        if (Number.isFinite(start) && Number.isFinite(end)) task.executionDurationMs = (task.executionDurationMs ?? 0) + Math.max(0, end - start)
        task.status = 'interrupted'
        task.executionStartedAt = undefined
        task.activeTurnId = undefined
        task.pendingApprovals = []
        store.save(task)
      }
    }
    if (readMemorySettings(project.path).enabled) memoryWatcher.watch(project.path)
    for (const { task, deletedAt, sequence } of rows) {
      if (deletedAt) deletedTasks.push({ task, deletedAt })
      else tasks.push(task)
      eventSequences.set(task.id, sequence)
    }
    stores.set(project.id, store)
  } catch (error) {
    store.close()
    throw error
  }
}
for (const project of projects) {
  try { hydrateProjectCache(project) }
  catch (error) { console.error('Unable to open project history', project.id, error) }
}
const websocket = new WebSocketServer({ noServer: true })
const projectTerminal = projectTerminalServer(
  terminalEnabled ? authToken : undefined,
  id => projects.find(project => project.id === id)?.path,
)
server.on('upgrade', (request, socket, head) => {
  const pathname = request.url?.split('?')[0]
  const target = pathname === '/ws' ? websocket : pathname === '/ws/terminal' ? projectTerminal.server : undefined
  if (!target || shuttingDown) {
    socket.destroy()
    return
  }
  target.handleUpgrade(request, socket, head, client => target.emit('connection', client, request))
})
const authenticatedSockets = new WeakSet<WebSocket>()

const broadcast = (message: { type: string; projectId?: string; taskId?: string; [key: string]: unknown }) => {
  const projectId = message.projectId ?? (message.taskId ? tasks.find(task => task.id === message.taskId)?.projectId : undefined)
  const encoded = JSON.stringify(projectId ? { ...message, projectId } : message)
  websocket.clients.forEach(client => { if (client.readyState === WebSocket.OPEN && authenticatedSockets.has(client)) client.send(encoded) })
}


const taskContext = (task: typeof tasks[number]) => ({
  ...contextStatus(task, providerSettings),
  compacting: compactions.has(task.id),
})
const publishContext = (task: typeof tasks[number]) => {
  persist(task)
  broadcast({ type: 'task_context', taskId: task.id, sessionId: task.remoteSessionId, ...taskContext(task) })
}

const finishTaskTurn = (task: typeof tasks[number]) => {
  const compacted = compactions.delete(task.id)
  if (compacted && task.status === 'completed' && !contextMonitor.hasPostCompactUsage(task)) {
    contextMonitor.compacted(task)
  }
  persist(task)
  if (!compacted && !shuttingDown && contextMonitor.shouldCompact(task, providerSettings)) {
    // Let Claude finish closing the current turn before reusing its prompt queue.
    queueMicrotask(() => {
      if (!shuttingDown && tasks.includes(task) && !taskHasActiveTurn(task) && contextMonitor.shouldCompact(task, providerSettings)) {
        try { beginCompaction(task, 'auto') } catch (error) { failTask(task, error) }
      } else if (tasks.includes(task)) broadcastTaskStatus(task)
    })
  } else broadcastTaskStatus(task)
}

const broadcastTaskStatus = (task: typeof tasks[number]) => {
  restartCodexWhenIdle()
  broadcastTaskStatusMessage(task)
}
const broadcastTaskStatusMessage = (task: typeof tasks[number]) => broadcast({
  type: 'task_status',
  taskId: task.id,
  ...taskContext(task),
  status: task.status,
  executionStartedAt: task.executionStartedAt ?? null,
  executionDurationMs: task.executionDurationMs,
})

const persist = (task: typeof tasks[number]) => {
  // A late callback must not resurrect an archived or unloaded task.
  if (tasks.includes(task)) storeFor(task).save(task)
}

const assignRemoteSession = (task: typeof tasks[number], sessionId: string, instructionSnapshot?: ProjectInstructionSnapshot) => {
  if (task.remoteSessionId !== sessionId) task.context = {}
  task.remoteSessionId = sessionId
  if (instructionSnapshot) task.projectInstructionSnapshots = { ...task.projectInstructionSnapshots, [sessionId]: instructionSnapshot }
  // A history scan can discover a newly created session before startThread has
  // attached its ID to the task Relay created for it. Drop that synthetic row.
  for (let index = tasks.length - 1; index >= 0; index--) {
    const duplicate = tasks[index]
    if (duplicate !== task && (
      duplicate.remoteSessionId === sessionId || duplicate.id === `codex-${sessionId}` ||
      (task.remoteSessionAliases ?? []).some(alias => duplicate.remoteSessionId === alias || duplicate.id === `codex-${alias}`)
    ) && duplicate.projectId === task.projectId) {
      storeFor(duplicate).save(duplicate, new Date().toISOString())
      tasks.splice(index, 1)
    }
  }
}

const finishProjectInstructionReload = (task: typeof tasks[number]) => {
  task.projectInstructionHistorySource ??= sessionForTaskHistory(task)
  const previousSession = task.remoteSessionId
  if (previousSession) task.remoteSessionAliases = [...new Set([...(task.remoteSessionAliases ?? []), previousSession])]
  task.projectInstructionReloadPending = undefined
}

const appendEvent = (event: SessionEvent) => {
  event.sequence = (eventSequences.get(event.taskId) ?? 0) + 1
  const task = tasks.find(item => item.id === event.taskId)
  if (!task) return
  if (event.type !== 'user_message' && event.payload.agent === undefined) event.payload.agent = task.agent
  if (event.type === 'user_message' || event.payload.method === 'item/agentMessage/delta' || event.payload.method === 'relay/localModel/messageDelta') {
    // Stream chunks update in memory. Normal turn checkpoints save the final time.
    task.lastMessageAt = event.createdAt
  }
  const saveTask = event.type === 'user_message' || event.payload.method === 'relay/agent-switch'
  storeFor(task).append(event, saveTask ? task : undefined)
  eventSequences.set(event.taskId, event.sequence)
  broadcast({ type: 'session_event', projectId: task.projectId, event })
}

const codexTurnUsage = new CodexTurnUsage()
const appendTurnUsage = (task: typeof tasks[number], usage: TokenUsage) => appendEvent({
  id: `event-${randomUUID()}`,
  taskId: task.id,
  type: 'assistant_message',
  payload: { text: turnUsageText(usage), method: TURN_USAGE_METHOD, logType: 'status', progressState: 'completed', tokenUsage: usage },
  sequence: 0,
  createdAt: new Date().toISOString(),
})

const resumeTaskTimer = (task: typeof tasks[number], at = new Date()) => {
  if (task.executionStartedAt) return
  task.executionDurationMs ??= 0
  task.executionStartedAt = at.toISOString()
}

const pauseTaskTimer = (task: typeof tasks[number], at = new Date()) => {
  if (!task.executionStartedAt) return
  const startedAt = Date.parse(task.executionStartedAt)
  if (Number.isFinite(startedAt)) task.executionDurationMs = (task.executionDurationMs ?? 0) + Math.max(0, at.getTime() - startedAt)
  task.executionStartedAt = undefined
}

const upsertProgressEvent = (taskId: string, progressKey: string, text: string, progressState: 'running' | 'completed', logType: 'change' | 'status' = 'change') => {
  const task = tasks.find(item => item.id === taskId)
  if (!task) return
  const existing = storeFor(task).findProgress(taskId, progressKey)
  const nextText = text || (typeof existing?.payload.text === 'string' ? existing.payload.text : '')
  if (!nextText) return
  if (existing) {
    existing.payload = { ...existing.payload, text: nextText, progressState, logType }
    existing.createdAt = new Date().toISOString()
    storeFor(task).updateProgress(existing)
    broadcast({ type: 'session_event', projectId: task.projectId, event: existing })
    return
  }
  appendEvent({
    id: `event-${randomUUID()}`,
    taskId,
    type: 'assistant_message',
    payload: { text, method: 'relay/progress', progressState, progressKey, logType },
    sequence: 0,
    createdAt: new Date().toISOString(),
  })
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
const isQuotaError = (text: string) => /(?:rate.?limit|quota|usage limit|too many requests|capacity|credits?)/i.test(text)
const isLunaModelName = (model?: string) => model?.toLowerCase().includes('luna') === true
const quotaErrorText = (task: typeof tasks[number]) => task.agent === 'Claude'
  ? `Claude usage limit reached for ${task.model ?? 'the current model'}. Wait for the limit to reset or continue in a Codex task.`
  : isLunaModelName(task.model)
  ? `The ${task.model ?? 'Luna'} quota is exhausted. Wait for the quota reset or choose another available model.`
  : `The ${task.model ?? 'current model'} quota is exhausted. Switch to Luna if it still has quota, or wait for the quota reset.`

const failTask = (task: typeof tasks[number], error: unknown) => {
  const now = new Date()
  const automatic = compactions.get(task.id) === 'auto'
  compactions.delete(task.id)
  finishCheckpointContinuation(task, false)
  pauseTaskTimer(task, now)
  if (shuttingDown) {
    task.status = 'interrupted'
    task.activeTurnId = undefined
    task.pendingApprovals = []
    task.lastActivityAt = now.toISOString()
    activeCodexTasks.delete(task.id)
    persist(task)
    broadcastTaskStatus(task)
    return
  }
  task.status = automatic ? 'completed' : 'failed'
  task.activeTurnId = undefined
  task.lastActivityAt = now.toISOString()
  activeCodexTasks.delete(task.id)
  persist(task)
  const originalText = errorText(error)
  const quotaExhausted = isQuotaError(originalText)
  appendEvent({ id: `event-${randomUUID()}`, taskId: task.id, type: 'error', payload: { text: automatic ? `Automatic context compaction failed: ${originalText}` : quotaExhausted ? quotaErrorText(task) : originalText, error: true, logType: 'error', ...(quotaExhausted ? { code: 'quota_exhausted', model: task.model } : {}) }, sequence: 0, createdAt: new Date().toISOString() })
  broadcastTaskStatus(task)
}

const asRecord = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const normalizeFileChanges = (value: unknown): PendingApproval['changes'] => Array.isArray(value)
  ? value.flatMap(change => {
      const record = asRecord(change)
      if (!record || typeof record.path !== 'string') return []
      return [{ path: record.path, kind: typeof record.kind === 'string' ? record.kind : 'update', diff: typeof record.diff === 'string' ? record.diff : '' }]
  })
  : undefined
const formatFileChangeProgress = (changes: PendingApproval['changes']) => {
  if (!changes?.length) return ''
  return changes.map(change => {
    if (!change.diff) return `${change.kind}: ${change.path}`
    const limit = 24_000
    const diff = change.diff.length > limit ? `${change.diff.slice(0, limit)}\n… diff truncated …` : change.diff
    return `${change.kind}: ${change.path}\n\n\`\`\`diff\n${diff}\n\`\`\``
  }).join('\n\n')
}
const formatCodexProgress = (item: Record<string, unknown>, completed: boolean) => {
  const type = typeof item.type === 'string' ? item.type : ''
  const command = typeof item.command === 'string' ? item.command : ''
  const changes = normalizeFileChanges(item.changes)
  const paths = changes?.map(change => change.path).filter(Boolean).slice(0, 6) ?? []
  const action = type === 'commandExecution' ? (completed ? 'Finished command' : 'Running command')
    : type === 'fileChange' ? (completed ? 'Updated files' : 'Editing files')
      : type === 'webSearch' ? (completed ? 'Finished web search' : 'Searching the web')
        : type === 'mcpToolCall' ? (completed ? 'Finished tool call' : 'Calling tool')
          : type === 'imageView' ? (completed ? 'Finished image inspection' : 'Inspecting image')
            : type === 'contextCompaction' ? (completed ? 'Compacted context' : 'Compacting context')
              : ''
  if (!action) return ''
  const detail = type === 'commandExecution' ? command
    : type === 'fileChange' ? paths.join(', ')
      : type === 'webSearch' && typeof item.query === 'string' ? item.query
        : type === 'mcpToolCall' ? [item.server, item.tool].filter(value => typeof value === 'string').join(' · ')
          : typeof item.path === 'string' ? item.path : ''
  const exitCode = completed && typeof item.exitCode === 'number' ? ` (exit ${item.exitCode})` : ''
  return `${action}${detail ? `: ${detail}` : ''}${exitCode}`
}
const makeApprovalResponse = (kind: PendingApproval['kind'], decision: 'accept' | 'decline', requestedPermissions?: Record<string, unknown>) => {
  if (kind === 'mcp_form' || kind === 'mcp_url') return { action: decision === 'accept' ? 'accept' : 'decline', content: null, _meta: null }
  if (kind === 'user_input') return { answers: {} }
  if (kind === 'permissions') {
    const permissions = decision === 'accept' && requestedPermissions
      ? Object.fromEntries(Object.entries(requestedPermissions).filter(([, value]) => value != null))
      : {}
    return { permissions, scope: 'turn' }
  }
  return { decision }
}

const getDefaultMcpFormResponse = (requestedSchema: Record<string, unknown> | undefined) => {
  if (requestedSchema?.type !== 'object') return undefined
  const properties = asRecord(requestedSchema.properties) ?? {}
  const required = Array.isArray(requestedSchema.required)
    ? requestedSchema.required.filter((key): key is string => typeof key === 'string')
    : []
  const content: Record<string, unknown> = {}

  for (const key of required) {
    const property = asRecord(properties[key])
    if (!property || !Object.hasOwn(property, 'default')) return undefined
  }

  for (const [key, rawProperty] of Object.entries(properties)) {
    const property = asRecord(rawProperty)
    if (!property || !Object.hasOwn(property, 'default')) continue
    const value = property.default
    const valid = property.type === 'boolean'
      ? typeof value === 'boolean'
      : property.type === 'number' || property.type === 'integer'
        ? typeof value === 'number' && Number.isFinite(value) && (property.type !== 'integer' || Number.isInteger(value))
        : property.type === 'string' && typeof value === 'string'
    if (!valid || (Array.isArray(property.enum) && !property.enum.includes(value))) return undefined
    content[key] = value
  }

  return { action: 'accept', content, _meta: null }
}

const isThreadNotFound = (error: unknown) => error instanceof Error && /thread\s+not\s+found|unknown\s+thread|no rollout found for thread/i.test(error.message)
const isThreadProviderMismatch = (error: unknown) => error instanceof Error && /chat uses .+current provider|switch to .+to continue/i.test(error.message)

const taskTranscript = (task: typeof tasks[number]) => {
  const sessionIds = [task.remoteSessionId, ...(task.remoteSessionAliases ?? []).slice().reverse()].filter((id): id is string => Boolean(id))
  for (const sessionId of sessionIds) {
    const history = readCodexSessionHistory(sessionId, codexHomeForTask(task))
    if (history.length) return { sessionId, history }
  }
  return undefined
}

const restoreCodexTurn = async (task: typeof tasks[number], projectPath: string, prompt: string, currentEvent: SessionEvent, reloadToken?: symbol) => {
  const codex = codexForTask(task)
  const previousThreadId = task.remoteSessionId
  if (!previousThreadId) throw new Error('This task has no Codex session to restore')
  const transcript = taskTranscript(task)
  const history = (transcript?.history ?? []).filter(message =>
    !reloadToken || message.role !== 'user' || !isCodexProjectInstructionMessage(message.text, projectPath))
  const transcriptThreadId = transcript?.sessionId ?? previousThreadId
  const selectedHistory = recoveryHistory(history)
  const items = selectedHistory.map(message => ({ type: 'message', role: message.role, content: [{ type: message.role === 'user' ? 'input_text' : 'output_text', text: message.text }] }))
  const priorEvents = storeFor(task).context(task.id, 0, currentEvent.sequence)
  const recovery = buildRecoveryContext(projectPath, priorEvents, !selectedHistory.some(message => message.role === 'user'))
  const instructionSnapshot = readProjectInstructionSnapshot(projectPath)
  const restoredThreadId = await codex.startThread(projectPath, codexThreadOptions({ model: task.model }, projectPath, task))
  if (reloadToken && projectInstructionReloads.get(task.id) !== reloadToken) return
  if (items.length) await codex.injectItems(restoredThreadId, items)
  if (reloadToken && projectInstructionReloads.get(task.id) !== reloadToken) return
  if (reloadToken) finishProjectInstructionReload(task)
  rememberModelProvider(task)
  task.remoteSessionAliases = [...new Set([...(task.remoteSessionAliases ?? []), previousThreadId, transcriptThreadId])]
  assignRemoteSession(task, restoredThreadId, instructionSnapshot)
  task.activeTurnId = undefined
  task.status = 'running'
  task.lastActivityAt = new Date().toISOString()
  persist(task)
  broadcast({ type: 'task_session_started', taskId: task.id, sessionId: restoredThreadId, restoredFrom: previousThreadId })
  appendEvent({
    id: `event-${randomUUID()}`,
    taskId: task.id,
    type: 'assistant_message',
    payload: { text: reloadToken
      ? 'Relay started a new Codex session to reload project instructions.'
      : transcript
        ? `Relay reopened the task in a new Codex thread with recent conversation text and available recovery records. Check tool state and attachments separately. Original thread: ${previousThreadId}.`
        : `Relay reopened the task in a new Codex thread with the current message and any available recovery records. Original thread: ${previousThreadId}.`,
      logType: reloadToken ? 'status' : 'warning' },
    sequence: 0,
    createdAt: new Date().toISOString(),
  })
  await codex.startTurn(restoredThreadId, recovery + prompt, projectPath, turnModelForTask(task), task.reasoningEffort)
}

/** Codex threads are provider-bound. Preserve recent text in a new thread when the selected model crosses providers. */
const migrateThreadToSelectedProvider = async (task: typeof tasks[number], projectPath: string) => {
  const codex = codexForTask(task)
  const previousThreadId = task.remoteSessionId
  if (!previousThreadId) throw new Error('This task has no Codex session to migrate')
  const transcript = taskTranscript(task)
  const history = transcript?.history ?? []
  const selectedHistory = recoveryHistory(history)
  const instructionSnapshot = readProjectInstructionSnapshot(projectPath)
  const threadId = await codex.startThread(projectPath, codexThreadOptions(task, projectPath, task))
  const items = selectedHistory.map(message => ({ type: 'message', role: message.role, content: [{ type: message.role === 'user' ? 'input_text' : 'output_text', text: message.text }] }))
  if (items.length) await codex.injectItems(threadId, items)
  task.remoteSessionAliases = [...new Set([...(task.remoteSessionAliases ?? []), previousThreadId, ...(transcript ? [transcript.sessionId] : [])])]
  assignRemoteSession(task, threadId, instructionSnapshot)
  rememberModelProvider(task)
  task.activeTurnId = undefined
  persist(task)
  broadcast({ type: 'task_session_started', taskId: task.id, sessionId: threadId, restoredFrom: previousThreadId })
  appendEvent({
    id: `event-${randomUUID()}`,
    taskId: task.id,
    type: 'assistant_message',
    payload: { text: `Relay started a new Codex session for the ${task.modelProvider} provider and migrated the recent conversation text.`, method: 'relay/provider-switch', logType: 'status' },
    sequence: 0,
    createdAt: new Date().toISOString(),
  })
  return threadId
}

const resumeOrRestoreThread = async (task: typeof tasks[number], projectPath: string, prompt: string, currentEvent: SessionEvent) => {
  const codex = codexForTask(task)
  let threadId = task.remoteSessionId
  if (!threadId) throw new Error('This task has no Codex session to resume')
  if (modelProviderChanged(task.model, task.modelProvider)) {
    threadId = await migrateThreadToSelectedProvider(task, projectPath)
    await codex.startTurn(threadId, withMemoryPrimer(task, projectPath, prompt), projectPath, turnModelForTask(task), task.reasoningEffort)
    return
  }
  try {
    const resumed = await codex.resumeThread(threadId, projectPath, codexThreadOptions(task, projectPath))
    rememberModelProvider(task)
    await codex.startTurn(threadId, withMemoryPrimer(task, projectPath, prompt), projectPath, turnModelForTask(task), task.reasoningEffort, memorySandboxPolicy(resumed, projectPath))
  } catch (error) {
    if (isThreadProviderMismatch(error)) {
      const migratedThreadId = await migrateThreadToSelectedProvider(task, projectPath)
      await codex.startTurn(migratedThreadId, withMemoryPrimer(task, projectPath, prompt), projectPath, turnModelForTask(task), task.reasoningEffort)
      return
    }
    if (!isThreadNotFound(error)) throw error
    await restoreCodexTurn(task, projectPath, prompt, currentEvent)
  }
}

function handleCodexServerRequest(codex: CodexAppServer, accountId: string, message: RpcMessage & { id: RpcId; method: string }) {
  const params = message.params ?? {}
  const kind: PendingApproval['kind'] | undefined = message.method === 'item/commandExecution/requestApproval'
    ? 'command'
    : message.method === 'item/fileChange/requestApproval'
      ? 'file_change'
      : message.method === 'item/permissions/requestApproval'
        ? 'permissions'
        : message.method === 'mcpServer/elicitation/request'
          ? params.mode === 'url' ? 'mcp_url' : 'mcp_form'
          : message.method === 'item/tool/requestUserInput' ? 'user_input' : undefined
  if (!kind) {
    codex.respondToServerRequestError(message.id, -32601, `Relay does not support Codex request ${message.method}`)
    return
  }
  if (message.method === 'mcpServer/elicitation/request' && !['form', 'openai/form', 'openaiForm', 'url'].includes(String(params.mode))) {
    codex.respondToServerRequest(message.id, { action: 'decline', content: null, _meta: null })
    return
  }

  const threadId = typeof params.threadId === 'string' ? params.threadId : typeof params.conversationId === 'string' ? params.conversationId : undefined
  const task = tasks.find(item => item.remoteSessionId === threadId && (item.accountId ?? 'codex-default') === accountId)
  const requestedPermissions = asRecord(params.permissions)
  const requestedSchema = asRecord(params.requestedSchema)
  const questions = Array.isArray(params.questions) ? params.questions.flatMap(question => {
    const q = asRecord(question)
    if (!q || typeof q.id !== 'string' || typeof q.question !== 'string') return []
    const options = Array.isArray(q.options) ? q.options.flatMap(option => { const o = asRecord(option); return o && typeof o.label === 'string' ? [{ label: o.label, description: typeof o.description === 'string' ? o.description : '' }] : [] }) : undefined
    return [{ id: q.id, header: typeof q.header === 'string' ? q.header : q.id, question: q.question, ...(typeof q.isOther === 'boolean' ? { isOther: q.isOther } : {}), ...(typeof q.isSecret === 'boolean' ? { isSecret: q.isSecret } : {}), ...(options?.length ? { options } : {}) }]
  }) : undefined
  if (!task) {
    codex.respondToServerRequest(message.id, makeApprovalResponse(kind, 'decline', requestedPermissions))
    return
  }

  const available = Array.isArray(params.availableDecisions) ? params.availableDecisions : undefined
  const requestItemId = typeof params.itemId === 'string' ? params.itemId : ''
  const changeKey = threadId && requestItemId ? `${threadId}:${requestItemId}` : ''
  const changes = kind === 'file_change' && changeKey ? fileChangePreviews.get(changeKey) : undefined
  const schemaProperties = requestedSchema && asRecord(requestedSchema.properties)
  const formSchemaSupported = Boolean(requestedSchema?.type === 'object' && schemaProperties && Object.values(schemaProperties).every(value => {
    const property = asRecord(value)
    return property && ['string', 'number', 'integer', 'boolean'].includes(String(property.type)) && (property.enum === undefined || Array.isArray(property.enum))
  }))
  const canApprove = kind === 'permissions'
    ? Boolean(requestedPermissions)
    : kind === 'mcp_form' ? formSchemaSupported
      : kind === 'mcp_url' ? typeof params.url === 'string' && /^https?:\/\//i.test(params.url)
        : kind === 'user_input' ? Boolean(questions?.length)
    : kind === 'file_change'
      ? Boolean(changes?.some(change => change.diff.trim()))
      : !available || available.some(decision => decision === 'accept')
  const requestId = randomUUID()
  const itemId = requestItemId
  const command = typeof params.command === 'string'
    ? params.command
    : Array.isArray(params.command) ? params.command.map(String).join(' ') : undefined
  const approval: PendingApproval = {
    id: requestId,
    kind,
    canApprove,
    ...(typeof params.reason === 'string' && params.reason ? { reason: params.reason } : {}),
    ...(command ? { command } : {}),
    ...(typeof params.cwd === 'string' && params.cwd ? { cwd: params.cwd } : {}),
    ...(asRecord(params.networkApprovalContext) ? { networkContext: asRecord(params.networkApprovalContext) } : {}),
    ...(requestedPermissions ? { permissions: requestedPermissions } : {}),
    ...(changes ? { changes } : {}),
    ...(typeof params.serverName === 'string' ? { serverName: params.serverName } : {}),
    ...(typeof params.message === 'string' ? { message: params.message } : {}),
    ...(requestedSchema ? { requestedSchema } : {}),
    ...(typeof params.url === 'string' ? { url: params.url } : {}),
    ...(typeof params.elicitationId === 'string' ? { elicitationId: params.elicitationId } : typeof params.elicitId === 'string' ? { elicitationId: params.elicitId } : {}),
    ...(questions ? { questions } : {}),
  }
  registerApproval(task, approval, { taskId: task.id, itemId, rpcId: message.id, codex, kind, ...(requestedPermissions ? { requestedPermissions } : {}), ...(requestedSchema ? { requestedSchema } : {}), ...(questions ? { questions } : {}) })
}

type LocalRegressionResult = { passed: boolean; summary: string; steps: RegressionStepResult[] }
const localRegressionRuns = new Map<string, Promise<LocalRegressionResult>>()

const appendRegressionEvent = (task: typeof tasks[number], text: string, logType: 'status' | 'test' | 'error' = 'test') => appendEvent({
  id: `event-${randomUUID()}`,
  taskId: task.id,
  type: logType === 'error' ? 'error' : logType === 'test' ? 'test_result' : 'assistant_message',
  payload: { text, method: 'relay/local-regression', logType },
  sequence: 0,
  createdAt: new Date().toISOString(),
})

const runLocalRegression = (task: typeof tasks[number]): Promise<LocalRegressionResult> => {
  const projectPath = projectPathOf(task)
  if (!projectPath) return Promise.resolve({ passed: false, summary: 'Project path is unavailable.', steps: [] })
  const existing = localRegressionRuns.get(projectPath)
  if (existing) return existing
  const run = (async () => {
    const local = providerSettings.localModel
    if (!local) return { passed: false, summary: 'No custom model provider is configured.', steps: [] }
    const steps = discoverRegressionSteps(projectPath)
    if (!steps.length) return { passed: false, summary: 'Relay could not find a shared CI entry or supported project checks.', steps: [] }
    const before = await projectSnapshot(projectPath)
    appendRegressionEvent(task, `Local regression started with ${local.name} (${steps.map(step => step.label).join(', ')}).`, 'status')
    const results: RegressionStepResult[] = []
    for (const step of steps) {
      const result = await runRegressionStep(step, projectPath)
      results.push(result)
      appendRegressionEvent(task, `${step.label} ${result.passed ? 'PASS' : 'FAIL'} · ${(result.durationMs / 1_000).toFixed(1)}s${result.passed ? '' : result.outputTail ? `\n\n${result.outputTail}` : ''}`, result.passed ? 'test' : 'error')
      if (!result.passed) break
    }
    let review
    try {
      const output = local.agent === 'Claude'
        ? await claudeForAccount(task.agent === 'Claude' ? task.accountId : undefined, true).runOneShot(regressionReviewPrompt(results), { model: local.model, systemPrompt: 'Review only the supplied deterministic results. Use no tools. Return the requested JSON object.' })
        : await codexForAccount(task.agent === 'Codex' ? task.accountId : undefined, LOCAL_MODEL_PROVIDER_ID).runOneShot(projectPath, regressionReviewPrompt(results), {
        model: local.model,
        modelProvider: LOCAL_MODEL_PROVIDER_ID,
        developerInstructions: 'You are Relay\'s local pre-commit regression reviewer. Use no tools. Judge only the supplied deterministic results and return the requested JSON object.',
      })
      review = parseRegressionVerdict(output.text)
    } catch (error) {
      return { passed: false, summary: `Custom model review failed: ${error instanceof Error ? error.message : String(error)}`, steps: results }
    }
    if (!review) return { passed: false, summary: 'The custom model returned an invalid regression verdict.', steps: results }
    const after = await projectSnapshot(projectPath)
    if (before !== after) return { passed: false, summary: 'The project changed while local regression was running; run it again for the new snapshot.', steps: results }
    const commandsPassed = results.length === steps.length && results.every(result => result.passed)
    return { passed: commandsPassed && review.verdict === 'PASS', summary: review.summary, steps: results }
  })().catch(error => ({ passed: false, summary: error instanceof Error ? error.message : String(error), steps: [] }))
    .finally(() => { if (localRegressionRuns.get(projectPath) === run) localRegressionRuns.delete(projectPath) })
  localRegressionRuns.set(projectPath, run)
  return run
}

const declineAfterRegression = (task: typeof tasks[number], pending: PendingApprovalRequest, summary: string) => {
  if (pending.claude) pending.claude.resolve({ behavior: 'deny', message: `Local pre-commit regression blocked this commit: ${summary}` })
  else if (pending.rpcId !== undefined) (pending.codex ?? codexForTask(task)).respondToServerRequest(pending.rpcId, makeApprovalResponse(pending.kind, 'decline', pending.requestedPermissions))
  appendRegressionEvent(task, `Local regression BLOCKED commit: ${summary}`, 'error')
}

const registerApproval = (task: typeof tasks[number], approval: PendingApproval, pending: PendingApprovalRequest, regressionChecked = false) => {
  if (!regressionChecked && providerSettings.localRegressionEnabled && approval.kind === 'command' && isGitCommitCommand(approval.command)) {
    void runLocalRegression(task).then(result => {
      if (result.passed) {
        appendRegressionEvent(task, `Local regression PASS: ${result.summary}`, 'test')
        registerApproval(task, approval, pending, true)
      } else declineAfterRegression(task, pending, result.summary)
    })
    return
  }
  const { id: requestId, kind } = approval
  pendingApprovalRequests.set(requestId, pending)
  const automaticFormResponse = approvalSettings.autoAcceptDefaultMcpForms && approval.canApprove && kind === 'mcp_form'
    ? getDefaultMcpFormResponse(pending.requestedSchema)
    : undefined
  const automaticResponse = approvalSettings.autoApproveConfirmations && approval.canApprove && automaticApprovalKinds.has(kind)
    ? { decision: 'accept' }
    : automaticFormResponse
  if (automaticResponse) {
    try {
      answerApproval(task, requestId, automaticResponse)
      appendEvent({
        id: `event-${randomUUID()}`,
        taskId: task.id,
        type: 'assistant_message',
        payload: { text: kind === 'mcp_form'
          ? 'Relay automatically accepted this MCP form using its schema defaults.'
          : `Relay automatically approved this ${kind.replace('_', ' ')} request.`, method: 'relay/auto-approval', approvalKind: kind, logType: 'status' },
        sequence: 0,
        createdAt: new Date().toISOString(),
      })
      return
    } catch { /* Keep the request pending for the normal manual approval flow. */ }
  }
  task.pendingApprovals = [...(task.pendingApprovals ?? []), approval]
  pauseTaskTimer(task)
  task.status = 'waiting_for_approval'
  task.lastActivityAt = new Date().toISOString()
  persist(task)
  broadcastTaskStatus(task)
  broadcast({ type: 'approval_request', taskId: task.id, approval })
}

const answerApproval = (task: typeof tasks[number], approvalId: string, responseBody: Record<string, unknown>) => {
  const pending = pendingApprovalRequests.get(approvalId)
  if (!pending || pending.taskId !== task.id) throw new Error('Approval request is no longer pending')
  let response: Record<string, unknown>
  let decision: 'accept' | 'decline' = responseBody.decision === 'accept' || responseBody.action === 'accept' ? 'accept' : 'decline'
  if (pending.kind === 'mcp_form') {
    const action = responseBody.action
    if (action !== 'accept' && action !== 'decline' && action !== 'cancel') throw new Error('Invalid elicitation action')
    decision = action === 'accept' ? 'accept' : 'decline'
    const content = asRecord(responseBody.content)
    if (action === 'accept') {
      if (!content || !pending.requestedSchema) throw new Error('Form response is incomplete')
      const properties = asRecord(pending.requestedSchema.properties) ?? {}
      const required = Array.isArray(pending.requestedSchema.required) ? pending.requestedSchema.required.filter((key): key is string => typeof key === 'string') : []
      for (const key of required) if (content[key] === undefined || content[key] === '') throw new Error(`Required field is missing: ${key}`)
      for (const [key, value] of Object.entries(content)) {
        const property = asRecord(properties[key]); if (!property) throw new Error(`Unknown form field: ${key}`)
        const type = property.type
        const valid = type === 'boolean' ? typeof value === 'boolean' : type === 'number' || type === 'integer' ? typeof value === 'number' && Number.isFinite(value) && (type !== 'integer' || Number.isInteger(value)) : typeof value === 'string'
        if (!valid || (Array.isArray(property.enum) && !property.enum.includes(value))) throw new Error(`Invalid value for form field: ${key}`)
      }
    }
    response = { action, content: action === 'accept' ? content : null, _meta: null }
  } else if (pending.kind === 'mcp_url') {
    const action = responseBody.action
    if (action !== 'accept' && action !== 'decline' && action !== 'cancel') throw new Error('Invalid elicitation action')
    decision = action === 'accept' ? 'accept' : 'decline'
    response = { action, content: null, _meta: null }
  } else if (pending.kind === 'user_input') {
    const rawAnswers = asRecord(responseBody.answers)
    if (!rawAnswers || !pending.questions) throw new Error('Answers are required')
    const answers: Record<string, { answers: string[] }> = {}
    for (const question of pending.questions) {
      const item = asRecord(rawAnswers[question.id])
      if (!item || !Array.isArray(item.answers) || !item.answers.every(answer => typeof answer === 'string')) throw new Error(`Answer missing for question: ${question.id}`)
      answers[question.id] = { answers: item.answers }
    }
    response = { answers }
    decision = 'accept'
  } else {
    if (responseBody.decision !== 'accept' && responseBody.decision !== 'decline') throw new Error('Decision must be accept or decline')
    decision = responseBody.decision
    response = makeApprovalResponse(pending.kind, decision, pending.requestedPermissions)
  }
  if (pending.claude) pending.claude.resolve(claudePermissionResult(pending, decision, response))
  else if (pending.rpcId !== undefined) (pending.codex ?? codexForTask(task)).respondToServerRequest(pending.rpcId, response)
  pendingApprovalRequests.delete(approvalId)
  const remaining = (task.pendingApprovals ?? []).filter(approval => approval.id !== approvalId)
  task.pendingApprovals = remaining
  task.status = remaining.length ? 'waiting_for_approval' : 'running'
  task.lastActivityAt = new Date().toISOString()
  if (task.status === 'running') resumeTaskTimer(task)
  persist(task)
  broadcast({ type: 'approval_resolved', taskId: task.id, approvalId, decision })
  broadcastTaskStatus(task)
}

const claudeDeniedMessage = 'The user denied this request in Relay. Try another approach or ask the user.'
const claudePermissionResult = (pending: PendingApprovalRequest, decision: 'accept' | 'decline', response: Record<string, unknown>): PermissionResult => {
  const input = pending.claude?.input ?? {}
  if (pending.kind === 'user_input') {
    const answers = asRecord(response.answers) ?? {}
    const byQuestion = Object.fromEntries((pending.questions ?? []).flatMap(question => {
      const selected = asRecord(answers[question.id])?.answers
      const text = Array.isArray(selected) ? selected.filter(item => typeof item === 'string' && item.trim()).join(', ') : ''
      return text ? [[question.question, text]] : []
    }))
    return Object.keys(byQuestion).length ? { behavior: 'allow', updatedInput: { ...input, answers: byQuestion } } : { behavior: 'deny', message: 'The user declined to answer in Relay.' }
  }
  return decision === 'accept' ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: claudeDeniedMessage }
}

const lineDiff = (prefix: '+' | '-', text: string) => text.split('\n').map(line => `${prefix}${line}`).join('\n')
const claudeFileChanges = (toolName: string, input: Record<string, unknown>): PendingApproval['changes'] => {
  const filePath = typeof input.file_path === 'string' ? input.file_path : typeof input.notebook_path === 'string' ? input.notebook_path : ''
  if (!filePath) return undefined
  if (toolName === 'Write') return [{ path: filePath, kind: fs.existsSync(filePath) ? 'update' : 'add', diff: lineDiff('+', String(input.content ?? '')) }]
  const edits = toolName === 'MultiEdit' && Array.isArray(input.edits) ? input.edits.map(edit => asRecord(edit) ?? {}) : [input]
  const diff = edits.map(edit => [
    typeof edit.old_string === 'string' && edit.old_string ? lineDiff('-', edit.old_string) : '',
    typeof edit.new_string === 'string' || typeof edit.new_source === 'string' ? lineDiff('+', String(edit.new_string ?? edit.new_source)) : '',
  ].filter(Boolean).join('\n')).filter(Boolean).join('\n@@\n')
  return [{ path: filePath, kind: 'update', diff }]
}
const claudeFileTools = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

const requestClaudePermission = (task: typeof tasks[number], projectPath: string, request: ClaudeToolRequest) => new Promise<PermissionResult>(resolve => {
  const { toolName, input } = request
  const requestId = randomUUID()
  let approval: PendingApproval
  let questions: PendingApproval['questions']
  if (toolName === 'AskUserQuestion' && Array.isArray(input.questions)) {
    questions = input.questions.flatMap((raw, index) => {
      const question = asRecord(raw)
      if (!question || typeof question.question !== 'string') return []
      const options = Array.isArray(question.options) ? question.options.flatMap(option => { const o = asRecord(option); return o && typeof o.label === 'string' ? [{ label: o.label, description: typeof o.description === 'string' ? o.description : '' }] : [] }) : []
      return [{ id: `q${index}`, header: typeof question.header === 'string' ? question.header : `Q${index + 1}`, question: question.question, isOther: true, ...(options.length ? { options } : {}) }]
    })
    approval = { id: requestId, kind: 'user_input', canApprove: questions.length > 0, questions }
  } else if (claudeFileTools.has(toolName)) {
    const changes = claudeFileChanges(toolName, input)
    approval = { id: requestId, kind: 'file_change', canApprove: Boolean(changes?.some(change => change.diff.trim())), ...(changes ? { changes } : {}) }
  } else {
    const command = toolName === 'Bash' && typeof input.command === 'string' ? input.command : `${toolName} ${JSON.stringify(input)}`
    const reason = toolName === 'Bash' ? input.description : `Claude wants to use the ${toolName} tool.`
    approval = { id: requestId, kind: 'command', canApprove: true, command, cwd: projectPath, ...(typeof reason === 'string' && reason ? { reason } : {}) }
  }
  if (request.blockedPath) approval.reason = `${approval.reason ? `${approval.reason}\n` : ''}Outside the allowed directories: ${request.blockedPath}`
  const settle = (result: PermissionResult) => { request.signal.removeEventListener('abort', onAbort); resolve(result) }
  const onAbort = () => {
    if (!pendingApprovalRequests.delete(requestId)) return
    task.pendingApprovals = (task.pendingApprovals ?? []).filter(item => item.id !== requestId)
    broadcast({ type: 'approval_resolved', taskId: task.id, approvalId: requestId })
    settle({ behavior: 'deny', message: claudeDeniedMessage })
  }
  request.signal.addEventListener('abort', onAbort, { once: true })
  registerApproval(task, approval, { taskId: task.id, itemId: request.toolUseId ?? requestId, kind: approval.kind, ...(questions ? { questions } : {}), claude: { input, resolve: settle } })
})

const describeClaudeTool = (toolName: string, input: Record<string, unknown>, completed: boolean) => {
  if (toolName === 'Bash') return { text: `${completed ? 'Finished command' : 'Running command'}: ${String(input.command ?? '')}`, logType: 'command' as const }
  if (claudeFileTools.has(toolName)) return { text: `${completed ? 'Updated files' : 'Editing files'}: ${String(input.file_path ?? input.notebook_path ?? '')}`, logType: 'change' as const }
  if (toolName === 'WebSearch' || toolName === 'WebFetch') return { text: `${completed ? 'Finished web request' : 'Searching the web'}: ${String(input.query ?? input.url ?? '')}`, logType: 'tool' as const }
  const target = input.file_path ?? input.path ?? input.pattern ?? input.description
  return { text: `${completed ? 'Finished' : 'Running'} ${toolName}${typeof target === 'string' && target ? `: ${target}` : ''}`, logType: 'tool' as const }
}

// The latest Claude run per task. A run that was interrupted can report its end
// after the next one started; that stale report must not touch the task.
const currentClaudeRuns = new Map<string, symbol>()
const startClaudeTurn = (task: typeof tasks[number], prompt: string, projectPath: string, options: { primer?: boolean; reloadToken?: symbol } = {}) => {
  const { primer = true, reloadToken } = options
  const claude = claudeForTask(task)
  const runToken = Symbol(task.id)
  currentClaudeRuns.set(task.id, runToken)
  activeCodexTasks.add(task.id)
  const tools = new Map<string, { name: string; input: Record<string, unknown> }>()
  const memory = readMemorySettings(projectPath).enabled ? { directory: memoryDirectory(projectPath), promptAppend: claudeMemoryPromptAppend } : undefined
  const writableDirectories = providerSettings.checkpointsEnabled ? [checkpointDirectory(projectPath)] : []
  const resume = reloadToken ? undefined : task.remoteSessionId
  if (memory && !resume) {
    addMemoryTokens(task, 'injected', `${claudeMemoryPromptAppend}\n${readMemoryIndex(projectPath)}`)
    task.memorySession = memory.directory
    task.memoryRevision = memoryIndexRevision(projectPath)
  }
  const turnPrompt = resume && primer ? withMemoryPrimer(task, projectPath, prompt) : prompt
  const instructionSnapshot = resume ? undefined : readProjectInstructionSnapshot(projectPath)
  claude.start(task.id, turnPrompt, {
    cwd: projectPath, resume, model: turnModelForTask(task), effort: task.reasoningEffort, memory, writableDirectories,
    canStart: reloadToken ? () => projectInstructionReloads.get(task.id) === reloadToken : undefined,
  }, {
    onSessionId: sessionId => {
      if (currentClaudeRuns.get(task.id) !== runToken || task.remoteSessionId === sessionId) return
      if (reloadToken) {
        if (projectInstructionReloads.get(task.id) !== reloadToken) return
        finishProjectInstructionReload(task)
        projectInstructionReloads.delete(task.id)
      }
      assignRemoteSession(task, sessionId, instructionSnapshot)
      persist(task)
      broadcast({ type: 'task_session_started', taskId: task.id, sessionId })
    },
    onInstructionsLoaded: (sessionId, fileName) => {
      if (!sessionId || currentClaudeRuns.get(task.id) !== runToken) return
      let relative: string | null
      try { relative = projectInstructionPath(projectPath, fileName) } catch { return }
      if (!relative) return
      const loaded = task.loadedClaudeInstructions
      const previous = loaded && Object.hasOwn(loaded, sessionId) ? loaded[sessionId] : []
      if (previous.includes(relative)) return
      task.loadedClaudeInstructions = { ...task.loadedClaudeInstructions, [sessionId]: [...previous, relative] }
      persist(task)
    },
    onTextDelta: (itemId, text) => currentClaudeRuns.get(task.id) === runToken && appendEvent({ id: `event-${randomUUID()}`, taskId: task.id, type: 'assistant_message', payload: { text, method: 'item/agentMessage/delta', itemId }, sequence: 0, createdAt: new Date().toISOString() }),
    onToolStarted: (toolUseId, name, input) => {
      if (currentClaudeRuns.get(task.id) !== runToken) return
      tools.set(toolUseId, { name, input })
      const { text, logType } = describeClaudeTool(name, input, false)
      appendEvent({ id: `event-${randomUUID()}`, taskId: task.id, type: 'assistant_message', payload: { text, method: 'relay/progress', progressState: 'running', logType, itemId: toolUseId }, sequence: 0, createdAt: new Date().toISOString() })
    },
    onToolFinished: (toolUseId, output, isError) => {
      if (currentClaudeRuns.get(task.id) !== runToken) return
      const tool = tools.get(toolUseId)
      if (!tool) return
      tools.delete(toolUseId)
      if (memory && (touchesMemory(projectPath, tool.input.file_path) || touchesMemory(projectPath, tool.input.command))) addMemoryTokens(task, 'tools', `${JSON.stringify(tool.input)}\n${output}`)
      const described = describeClaudeTool(tool.name, tool.input, true)
      const isTest = tool.name === 'Bash' && /\b(test|vitest|jest|pytest|playwright|cypress|cargo test|go test)\b/i.test(String(tool.input.command ?? ''))
      const logType = isError ? 'error' : isTest ? 'test' : described.logType
      const changes = claudeFileTools.has(tool.name) ? claudeFileChanges(tool.name, tool.input) : undefined
      const detail = changes ? formatFileChangeProgress(changes) : output.length > 8_000 ? `${output.slice(0, 8_000)}\n… output truncated …` : output
      appendEvent({
        id: `event-${randomUUID()}`,
        taskId: task.id,
        type: isError ? 'error' : changes ? 'file_change' : isTest ? 'test_result' : 'assistant_message',
        payload: { text: detail ? `${described.text}\n\n${detail}` : described.text, method: 'relay/progress', progressState: 'completed', logType, itemId: toolUseId },
        sequence: 0,
        createdAt: new Date().toISOString(),
      })
    },
    onContext: usage => {
      if (currentClaudeRuns.get(task.id) !== runToken) return
      contextMonitor.update(task, usage)
      publishContext(task)
    },
    onUsage: usage => {
      if (currentClaudeRuns.get(task.id) !== runToken) return
      const previous = task.tokenUsage
      task.tokenUsage = previous ? {
        inputTokens: previous.inputTokens + usage.inputTokens,
        cachedInputTokens: previous.cachedInputTokens + usage.cachedInputTokens,
        outputTokens: previous.outputTokens + usage.outputTokens,
        totalTokens: previous.totalTokens + usage.totalTokens,
      } : usage
      if (usage.totalTokens > 0) appendTurnUsage(task, usage)
    },
    onCompacted: (preTokens, postTokens) => {
      if (task.agent !== 'Claude' || currentClaudeRuns.get(task.id) !== runToken) return
      recordCheckpointCompaction(task, postTokens)
      appendEvent({
        id: `event-${randomUUID()}`,
        taskId: task.id,
        type: 'assistant_message',
        payload: { text: `Compacted context: ~${preTokens.toLocaleString('en-US')}${postTokens ? ` → ~${postTokens.toLocaleString('en-US')}` : ''} tokens`, method: 'relay/progress', progressState: 'completed', logType: 'status', itemId: `compact-${randomUUID()}` },
        sequence: 0,
        createdAt: new Date().toISOString(),
      })
    },
    onFinished: (status, error) => {
      if (currentClaudeRuns.get(task.id) !== runToken) return
      currentClaudeRuns.delete(task.id)
      if (reloadToken && projectInstructionReloads.get(task.id) === reloadToken) projectInstructionReloads.delete(task.id)
      if (status === 'failed') { forgetTaskApprovals(task); failTask(task, new Error(error ?? 'Claude turn failed')); return }
      finishCheckpointContinuation(task, status === 'completed')
      const now = new Date()
      pauseTaskTimer(task, now)
      forgetTaskApprovals(task)
      task.status = status
      task.lastActivityAt = now.toISOString()
      activeCodexTasks.delete(task.id)
      finishTaskTurn(task)
    },
    onBusy: () => {
      if (!tasks.includes(task) || task.agent !== 'Claude' || claudeForTask(task) !== claude) return
      contextMonitor.start(task)
      // Claude picked the task up again by itself (a background command ended).
      currentClaudeRuns.set(task.id, runToken)
      activeCodexTasks.add(task.id)
      if (task.status === 'running') return
      resumeTaskTimer(task, new Date())
      task.status = 'running'
      persist(task)
      broadcastTaskStatus(task)
    },
    requestPermission: request => requestClaudePermission(task, projectPath, request),
  }).catch(error => {
    if (reloadToken && projectInstructionReloads.get(task.id) === reloadToken) projectInstructionReloads.delete(task.id)
    if (currentClaudeRuns.get(task.id) === runToken) {
      currentClaudeRuns.delete(task.id)
      failTask(task, error)
    }
  })
}

const startAgentTask = (task: typeof tasks[number], prompt: string, projectPath: string) => task.agent === 'Claude'
  ? startClaudeTurn(task, prompt, projectPath)
  : startCodexTask(task, prompt, projectPath)

const startCodexTask = (task: typeof tasks[number], prompt: string, projectPath: string) => {
  const codex = codexForTask(task)
  const instructionSnapshot = readProjectInstructionSnapshot(projectPath)
  const isCurrent = () => tasks.includes(task) && task.agent === 'Codex' && task.status === 'running' && codexForTask(task) === codex
  activeCodexTasks.add(task.id)
  void codex.startThread(projectPath, codexThreadOptions({ model: task.model }, projectPath, task))
    .then(threadId => {
      if (!isCurrent()) return
      rememberModelProvider(task)
      assignRemoteSession(task, threadId, instructionSnapshot)
      persist(task)
      broadcast({ type: 'task_session_started', taskId: task.id, sessionId: threadId })
      return codex.startTurn(threadId, prompt, projectPath, turnModelForTask(task), task.reasoningEffort)
    })
    .catch(error => { if (isCurrent()) failTask(task, error) })
}

const forgetTaskApprovals = (task: typeof tasks[number]) => {
  for (const approval of task.pendingApprovals ?? []) {
    pendingApprovalRequests.delete(approval.id)
    broadcast({ type: 'approval_resolved', taskId: task.id, approvalId: approval.id })
  }
  task.pendingApprovals = []
}

function handleCodexNotification(accountId: string, message: RpcMessage) {
  const params = message.params ?? {}
  const threadId = typeof params.threadId === 'string' ? params.threadId : undefined
  if (!threadId) return
  const task = tasks.find(item => item.agent === 'Codex' && item.remoteSessionId === threadId && (item.accountId ?? 'codex-default') === accountId)
  if (!task || task.status === 'interrupted') return
  if (message.method === 'thread/tokenUsage/updated') {
    if (task.activeTurnId && params.turnId && task.activeTurnId !== params.turnId) return
    const total = codexUsageTotal(params)
    if (total) codexTurnUsage.update(threadId, total)
    const usage = codexContext(params.tokenUsage)
    if (usage) {
      contextMonitor.update(task, usage)
      publishContext(task)
    }
    return
  }
  if (message.method === 'serverRequest/resolved' && (typeof params.requestId === 'string' || typeof params.requestId === 'number')) {
    const resolvedId = params.requestId
    const pendingApproval = [...pendingApprovalRequests.entries()].find(([, pending]) => pending.taskId === task.id && pending.rpcId === resolvedId)
    if (pendingApproval) {
      pendingApprovalRequests.delete(pendingApproval[0])
      const remaining = (task.pendingApprovals ?? []).filter(approval => approval.id !== pendingApproval[0])
      task.pendingApprovals = remaining
      if (remaining.length === 0 && task.status === 'waiting_for_approval') { task.status = 'running'; resumeTaskTimer(task) }
      persist(task)
      broadcast({ type: 'approval_resolved', taskId: task.id, approvalId: pendingApproval[0] })
      broadcastTaskStatus(task)
    }
  }
  const item = asRecord(params.item)
  if (message.method === 'item/completed' && item) {
    if (item.type === 'contextCompaction') recordCheckpointCompaction(task)
    const projectPath = projectPathOf(task)
    if (projectPath && readMemorySettings(projectPath).enabled) {
      if (item.type === 'commandExecution' && touchesMemory(projectPath, item.command)) addMemoryTokens(task, 'tools', `${String(item.command)}\n${typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : ''}`)
      if (item.type === 'fileChange') for (const change of normalizeFileChanges(item.changes) ?? []) if (touchesMemory(projectPath, change.path)) addMemoryTokens(task, 'tools', change.diff)
    }
  }
  if ((message.method === 'item/started' || message.method === 'item/completed') && item) {
    const completed = message.method === 'item/completed'
    const progress = formatCodexProgress(item, completed)
    if (item.type === 'fileChange' && typeof item.id === 'string') {
      const changes = normalizeFileChanges(item.changes)
      const text = formatFileChangeProgress(changes)
      if (text || !completed) upsertProgressEvent(task.id, item.id, text || progress, completed ? 'completed' : 'running', 'change')
    } else if (progress) {
      const exitCode = typeof item.exitCode === 'number' ? item.exitCode : undefined
      const command = typeof item.command === 'string' ? item.command : ''
      const isTest = item.type === 'commandExecution' && /\b(test|vitest|jest|pytest|playwright|cypress|cargo test|go test)\b/i.test(command)
      const logType = exitCode !== undefined && exitCode !== 0 ? 'error'
        : isTest ? 'test'
          : item.type === 'commandExecution' ? 'command'
            : item.type === 'fileChange' ? 'change'
              : item.type === 'webSearch' || item.type === 'mcpToolCall' ? 'tool' : 'status'
      const output = completed
        ? typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput
          : [item.stdout, item.stderr].filter((value): value is string => typeof value === 'string').join('\n')
        : ''
      appendEvent({
        id: `event-${randomUUID()}`,
        taskId: task.id,
        type: exitCode !== undefined && exitCode !== 0 ? 'error' : item.type === 'fileChange' ? 'file_change' : isTest ? 'test_result' : 'assistant_message',
        payload: { text: output ? `${progress}\n\n${output}` : progress, method: 'relay/progress', progressState: completed ? 'completed' : 'running', logType, itemId: typeof item.id === 'string' ? item.id : undefined },
        sequence: 0,
        createdAt: new Date().toISOString(),
      })
    }
  }
  if (message.method === 'item/started' && item?.type === 'fileChange' && typeof item.id === 'string') {
    const changes = normalizeFileChanges(item.changes)
    if (changes) fileChangePreviews.set(`${threadId}:${item.id}`, changes)
  }
  if (message.method === 'item/fileChange/patchUpdated' && typeof params.itemId === 'string') {
    const changes = normalizeFileChanges(params.changes)
    if (changes) {
      const key = `${threadId}:${params.itemId}`
      fileChangePreviews.set(key, changes)
      const progressText = formatFileChangeProgress(changes)
      if (progressText) upsertProgressEvent(task.id, params.itemId, progressText, 'running')
      const pending = task.pendingApprovals?.find(approval => approval.kind === 'file_change' && pendingApprovalRequests.get(approval.id)?.itemId === params.itemId)
      if (pending) {
        pending.changes = changes
        persist(task)
        broadcast({ type: 'approval_updated', taskId: task.id, approval: pending })
      }
    }
  }
  if (message.method === 'item/completed') {
    const completedItem = asRecord(params.item)
    const itemId = typeof completedItem?.id === 'string' ? completedItem.id : typeof params.itemId === 'string' ? params.itemId : undefined
    if (itemId) fileChangePreviews.delete(`${threadId}:${itemId}`)
  }
  const turn = asRecord(params.turn)
  if (message.method === 'turn/started' && typeof turn?.id === 'string') {
    codexTurnUsage.start(threadId, () => readCodexSessionTokenUsage(threadId, codexHomeForTask(task)))
    task.activeTurnId = turn.id
    resumeTaskTimer(task)
    persist(task)
  }
  if (message.method === 'turn/completed') {
    if (task.activeTurnId && turn?.id !== task.activeTurnId) return
    const usage = codexTurnUsage.finish(threadId)
    if (usage) appendTurnUsage(task, usage)
    const turnError = asRecord(turn?.error)
    const failureText = typeof turnError?.message === 'string' ? turnError.message : typeof turn?.error === 'string' ? turn.error : undefined
    const turnStatus = typeof turn?.status === 'string' ? turn.status : 'completed'
    if (task.status === 'failed') return
    if (turnStatus === 'failed' || failureText) {
      failTask(task, new Error(failureText ?? 'Codex turn failed'))
      return
    }
    if (turn?.id === task.activeTurnId) finishCheckpointContinuation(task, turnStatus === 'completed')
    const now = new Date(); pauseTaskTimer(task, now); forgetTaskApprovals(task); for (const key of fileChangePreviews.keys()) if (key.startsWith(`${threadId}:`)) fileChangePreviews.delete(key); task.activeTurnId = undefined; task.status = turnStatus === 'interrupted' ? 'interrupted' : 'completed'; task.lastActivityAt = now.toISOString(); activeCodexTasks.delete(task.id); finishTaskTurn(task)
  }
  const delta = typeof params.delta === 'string' ? params.delta : undefined
  const itemId = typeof params.itemId === 'string' ? params.itemId : typeof item?.id === 'string' ? item.id : undefined
  if (delta) {
    // Some OpenAI-compatible local models put user-facing commentary in a
    // reasoning summary channel. Keep OpenAI reasoning in the execution log,
    // but surface the local model's commentary in the conversation.
    const method = isLocalModel(task.model) && message.method === 'item/reasoning/summaryTextDelta'
      ? 'relay/localModel/messageDelta'
      : message.method
    appendEvent({ id: `event-${randomUUID()}`, taskId: task.id, type: 'assistant_message', payload: { text: delta, method, itemId }, sequence: 0, createdAt: new Date().toISOString() })
  }
}

const webRoot = resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../dist/web')
app.use(express.static(webRoot))
app.get('/', (_request, response) => response.status(503).type('html').send(`<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Relay 页面暂不可用</title><body style="margin:0;background:#0d1118;color:#e9ebf0;font:16px system-ui,sans-serif;display:grid;min-height:100vh;place-items:center">
<main style="max-width:34rem;padding:2rem;line-height:1.6"><h1>Relay 页面暂不可用</h1>
<p>Relay 服务正在运行，但网页文件没有加载。更新后请在 Mac 上重启 Relay 服务，再重新加载此页。</p>
<p>Homebrew：<code>brew services restart relay</code></p><p>LaunchAgent：重新运行 <code>sh deploy/launchd/install.sh</code></p>
<button onclick="location.reload()" style="padding:.6rem 1rem">重新加载</button></main></body></html>`))
app.get('/api/auth/status', (_request, response) => response.json({ required: Boolean(authToken) }))
app.post('/api/auth/verify', (request, response) => authorized(request.headers)
  ? response.json({ ok: true })
  : response.status(401).json({ error: 'Invalid access token' }))
app.get('/api/health', (_request, response) => {
  response.json({ ok: true, mode: 'local-codex', service: 'relay-backend', codex: process.env.CODEX_BIN ?? 'codex' })
})

const htmlEscape = (value: string) => value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!)
const uploadFileName = (request: express.Request) => {
  const encoded = request.get('x-relay-filename') ?? 'image'
  try { return decodeURIComponent(encoded) } catch { return 'image' }
}

app.get('/upload/:token', (request, response) => {
  const projectId = projectIdForImageShare(request.params.token)
  const project = projects.find(item => item.id === projectId)
  if (!project) return response.status(404).type('text').send('Upload link not found')
  const nonce = randomBytes(16).toString('base64')
  response.set({
    'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'self'`,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  })
  return response.type('html').send(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>上传图片 · Relay</title>
<style nonce="${nonce}">:root{color-scheme:dark;font-family:system-ui,sans-serif}*{box-sizing:border-box}body{min-height:100vh;margin:0;display:grid;place-items:center;padding:24px;background:#0d1118;color:#eef0f5}.card{width:min(100%,520px);padding:28px;border:1px solid #303849;border-radius:14px;background:#151a23;box-shadow:0 24px 70px #0006}h1{margin:5px 0 8px;font-size:25px}p{color:#9ca7b6;line-height:1.6}.drop{display:grid;place-items:center;gap:8px;margin:24px 0;padding:34px 18px;border:1px dashed #6657ba;border-radius:10px;background:#111620;text-align:center}.drop.drag{border-color:#aa9cff;background:#19162b}input{max-width:100%}button{padding:10px 16px;border:0;border-radius:7px;background:#6e54d9;color:white;font-weight:700;cursor:pointer}button:disabled{opacity:.5}.status{min-height:24px;margin-top:15px;color:#bdb5e9;font-size:13px}.hint{font-size:12px}</style>
<main class="card"><small>RELAY COLLABORATIVE UPLOAD</small><h1>${htmlEscape(project.name)}</h1><p>选择图片后会直接上传到项目的临时图片库。</p><label class="drop" id="drop"><strong>拖放图片到这里</strong><span>PNG、JPEG、GIF、WebP · 单张不超过 10 MB</span><input id="files" type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple></label><button id="upload">上传图片</button><div class="status" id="status"></div><p class="hint">图片保存在临时目录中，可能被系统自动清理。</p></main>
<script nonce="${nonce}">const token=${JSON.stringify(request.params.token)},input=document.querySelector('#files'),drop=document.querySelector('#drop'),button=document.querySelector('#upload'),status=document.querySelector('#status');for(const event of ['dragenter','dragover'])drop.addEventListener(event,e=>{e.preventDefault();drop.classList.add('drag')});for(const event of ['dragleave','drop'])drop.addEventListener(event,e=>{e.preventDefault();drop.classList.remove('drag')});drop.addEventListener('drop',e=>{input.files=e.dataTransfer.files});button.addEventListener('click',async()=>{const files=[...input.files];if(!files.length){status.textContent='请先选择图片';return}button.disabled=true;let done=0;try{for(const file of files){status.textContent='正在上传 '+file.name+'…';const response=await fetch('/api/public/image-uploads/'+encodeURIComponent(token),{method:'POST',headers:{'Content-Type':file.type||'application/octet-stream','X-Relay-Filename':encodeURIComponent(file.name)},body:file});const body=await response.json();if(!response.ok)throw new Error(body.error||'上传失败');done++}input.value='';status.textContent='已上传 '+done+' 张图片'}catch(error){status.textContent=error.message||'上传失败'}finally{button.disabled=false}});</script></html>`)
})

const allowPublicImageUpload = (request: express.Request, response: express.Response, next: express.NextFunction) => {
  const token = Array.isArray(request.params.token) ? request.params.token[0] ?? '' : request.params.token
  const projectId = projectIdForImageShare(token)
  if (!projects.some(item => item.id === projectId)) return response.status(404).json({ error: 'Upload link not found' })
  const now = Date.now()
  const rateKey = `${token}:${request.ip}`
  const attempts = (publicImageUploadAttempts.get(rateKey) ?? []).filter(timestamp => now - timestamp < 60 * 60 * 1_000)
  if (attempts.length >= 60) return response.set('Retry-After', '3600').status(429).json({ error: 'Upload limit reached. Try again later.' })
  attempts.push(now)
  publicImageUploadAttempts.set(rateKey, attempts)
  response.locals.projectId = projectId
  next()
}

app.post('/api/public/image-uploads/:token', allowPublicImageUpload, imageUploadBody, (request, response) => {
  try {
    if (!Buffer.isBuffer(request.body)) throw new Error('Provide an image file')
    const image = saveProjectImage(String(response.locals.projectId), uploadFileName(request), request.get('content-type') ?? '', request.body)
    return response.status(201).json({ name: image.name })
  } catch (error) { return response.status(400).json({ error: error instanceof Error ? error.message : 'Unable to upload image' }) }
})

const imageShutdown = new AbortController()
const generateImage = createImageGenerator(() => proxyEnvironment(providerSettings), imageShutdown.signal)
function mountTaskApi(base: string, storage: string, token: string, accountId: string | undefined, lean: boolean, requestRule?: string) {
  const directory = path.join(process.env.RELAY_DATA_DIR ?? path.join(os.homedir(), '.relay-web'), storage)
  app.use(base, taskApi({
    token, requestRule,
    generateImage: (prompt, model, signal) => generateImage(accountId, prompt, model, signal),
    directory,
    models: () => codexForAccount(accountId).listModels(),
    runner: () => {
      const account = agentAccount(accountId, 'Codex')
      if (!account) throw new Error('Codex account not found')
      return new CodexAppServer(() => {
        const env = { ...agentAccountEnvironment(account), ...proxyEnvironment(providerSettings) }
        delete env.RELAY_API_TOKEN
        delete env.RELAY_AUTH_TOKEN
        return {
          env,
          configOverrides: [
            'features.shell_tool=false', 'features.apps=false', 'features.plugins=false',
            'features.multi_agent=false', 'features.memories=false', 'features.in_app_browser=false',
            'features.skill_mcp_dependency_install=false', 'web_search="disabled"',
            ...(lean ? apiSessionOverrides(account.configDirectory, directory) : []),
          ],
        }
      })
    },
  }))
}

if (process.env.RELAY_API_TOKEN) {
  mountTaskApi('/api/v1', 'api-tasks', process.env.RELAY_API_TOKEN, process.env.RELAY_API_CODEX_ACCOUNT_ID, process.env.RELAY_API_LEAN_SESSION === '1')
  // Child processes, including model discovery and integrated terminals, must not inherit this credential.
  delete process.env.RELAY_API_TOKEN
}

app.use((request, response, next) => authorized(request.headers) ? next() : response.status(401).json({ error: 'Unauthorized' }))
app.use(express.json({ limit: '64kb' }))

const publicAgentAccount = (account: NonNullable<ReturnType<typeof agentAccount>>) => ({ ...account, loginCommand: agentAccountLoginCommand(account) })

app.use('/api/settings/account-cache', accountCacheRouter())

app.get('/api/agent-accounts', (_request, response) => response.json({ items: listAgentAccounts().map(publicAgentAccount) }))

app.post('/api/agent-accounts', (request, response) => {
  const name = typeof request.body?.name === 'string' ? request.body.name : ''
  const agent: AgentName | undefined = request.body?.agent === 'Codex' || request.body?.agent === 'Claude' ? request.body.agent : undefined
  if (!agent) return response.status(400).json({ error: 'agent must be Codex or Claude' })
  try { return response.status(201).json(publicAgentAccount(createAgentAccount(name, agent))) }
  catch (error) { return response.status(400).json({ error: error instanceof Error ? error.message : 'Unable to create account' }) }
})

app.delete('/api/agent-accounts/:accountId', (request, response) => {
  if (tasks.some(task => task.accountId === request.params.accountId || Object.values(task.agentSessions ?? {}).some(session => session.accountId === request.params.accountId))) return response.status(409).json({ error: 'This account is used by a task and cannot be removed' })
  try {
    for (const [key, client] of codexClients) if (key.startsWith(`${request.params.accountId}\u0000`)) { client.stop(); codexClients.delete(key) }
    claudeClients.get(request.params.accountId)?.stopAll()
    claudeClients.delete(request.params.accountId)
    deleteAgentAccount(request.params.accountId)
    return response.status(204).end()
  } catch (error) { return response.status(400).json({ error: error instanceof Error ? error.message : 'Unable to remove account' }) }
})

app.get('/api/settings/approvals', (_request, response) => response.json(approvalSettings))
app.put('/api/settings/approvals', (request, response) => {
  const body = asRecord(request.body)
  if (!body || (typeof body.autoApproveConfirmations !== 'boolean' && typeof body.autoAcceptDefaultMcpForms !== 'boolean')) {
    return response.status(400).json({ error: 'At least one approval setting must be a boolean' })
  }
  const nextSettings = {
    autoApproveConfirmations: typeof body.autoApproveConfirmations === 'boolean' ? body.autoApproveConfirmations : approvalSettings.autoApproveConfirmations,
    autoAcceptDefaultMcpForms: typeof body.autoAcceptDefaultMcpForms === 'boolean' ? body.autoAcceptDefaultMcpForms : approvalSettings.autoAcceptDefaultMcpForms,
  }
  writeApprovalSettings(nextSettings)
  approvalSettings = nextSettings
  broadcast({ type: 'approval_settings', settings: approvalSettings })
  return response.json(approvalSettings)
})

app.get('/api/settings/providers', (_request, response) => response.json(providerSettingsStatus(providerSettings)))
app.put('/api/settings/providers', (request, response) => {
  const body = asRecord(request.body) ?? {}
  if (!('claudeContextWindow' in body) && !('claudeAutoCompactPercent' in body) && !('deepseekApiKey' in body) && !('localModel' in body) && !('localRegressionEnabled' in body) && !('httpProxy' in body) && !('checkpointsEnabled' in body)) return response.status(400).json({ error: 'Provide deepseekApiKey, localModel, localRegressionEnabled, httpProxy, checkpointsEnabled, claudeContextWindow or claudeAutoCompactPercent' })
  if ('checkpointsEnabled' in body && typeof body.checkpointsEnabled !== 'boolean') return response.status(400).json({ error: 'checkpointsEnabled must be a boolean' })
  if ('localRegressionEnabled' in body && typeof body.localRegressionEnabled !== 'boolean') return response.status(400).json({ error: 'localRegressionEnabled must be a boolean' })
  const next = { ...providerSettings }
  for (const key of ['claudeContextWindow', 'claudeAutoCompactPercent'] as const) {
    if (!(key in body)) continue
    const value = body[key]
    const valid = key === 'claudeContextWindow' ? validContextTokens : validCompactPercent
    if (value !== null && !valid(value)) return response.status(400).json({ error: `${key} must be an integer between 1 and ${key === 'claudeContextWindow' ? 10000000 : 100}, or null` })
    if (value === null) delete next[key]
    else next[key] = value as number
  }
  if ('deepseekApiKey' in body) {
    const key = body.deepseekApiKey
    if (key !== null && typeof key !== 'string') return response.status(400).json({ error: 'deepseekApiKey must be a string or null' })
    const trimmed = typeof key === 'string' ? key.trim() : ''
    if (typeof key === 'string' && (!trimmed || trimmed.length > 512 || /\s/.test(trimmed))) return response.status(400).json({ error: 'Enter a valid DeepSeek API key' })
    if (trimmed) next.deepseekApiKey = trimmed
    else delete next.deepseekApiKey
  }
  if ('httpProxy' in body) {
    const proxy = body.httpProxy
    if (proxy !== null && typeof proxy !== 'string') return response.status(400).json({ error: 'httpProxy must be a string or null' })
    const normalized = typeof proxy === 'string' && proxy.trim() ? normalizeProxyUrl(proxy) : undefined
    if (typeof proxy === 'string' && proxy.trim() && !normalized) return response.status(400).json({ error: 'Enter a proxy URL such as http://127.0.0.1:7890' })
    if (normalized) next.httpProxy = normalized
    else delete next.httpProxy
  }
  if ('localModel' in body) {
    if (body.localModel === null) { delete next.localModel; delete next.localRegressionEnabled }
    else {
      const local = asRecord(body.localModel)
      if (!local) return response.status(400).json({ error: 'localModel must be an object or null' })
      if (local.agent !== undefined && local.agent !== 'Claude' && local.agent !== 'Codex') return response.status(400).json({ error: 'localModel.agent must be Claude or Codex' })
      const agent = local.agent ?? 'Claude'
      const name = typeof local.name === 'string' ? local.name.trim() : ''
      const model = typeof local.model === 'string' ? local.model.trim() : ''
      const baseUrl = typeof local.baseUrl === 'string' ? normalizeLocalModelUrl(local.baseUrl) : undefined
      if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) return response.status(400).json({ error: 'Enter a valid custom provider name' })
      if (!model || model.length > 160 || !/^[A-Za-z0-9._:/-]+$/.test(model)) return response.status(400).json({ error: 'Enter a valid custom model ID' })
      if (!baseUrl) return response.status(400).json({ error: 'Enter an HTTP or HTTPS API URL such as https://models.example.com/v1' })
      if ('apiKey' in local && local.apiKey !== null && typeof local.apiKey !== 'string') return response.status(400).json({ error: 'localModel.apiKey must be a string or null' })
      const apiKey = typeof local.apiKey === 'string' ? local.apiKey.trim() : local.apiKey === null ? '' : next.localModel?.apiKey
      if (apiKey && (apiKey.length > 512 || /\s/.test(apiKey))) return response.status(400).json({ error: 'Enter a valid custom provider API key' })
      const contextWindow = local.contextWindow
      const autoCompactTokenLimit = local.autoCompactTokenLimit
      if (contextWindow != null && !validContextTokens(contextWindow)) return response.status(400).json({ error: "Invalid context window" })
      if (autoCompactTokenLimit != null && !validContextTokens(autoCompactTokenLimit)) return response.status(400).json({ error: "Invalid auto-compaction threshold" })
      if (contextWindow != null && autoCompactTokenLimit != null && autoCompactTokenLimit >= contextWindow) return response.status(400).json({ error: "Auto-compaction threshold must be less than the context window" })
      next.localModel = { agent, name, model, baseUrl, ...(apiKey ? { apiKey } : {}), ...(contextWindow != null ? { contextWindow } : {}), ...(autoCompactTokenLimit != null ? { autoCompactTokenLimit } : {}) }
    }
  }
  if (typeof body.checkpointsEnabled === 'boolean') {
    if (body.checkpointsEnabled) next.checkpointsEnabled = true
    else delete next.checkpointsEnabled
  }
  if (typeof body.localRegressionEnabled === 'boolean') {
    if (body.localRegressionEnabled && !next.localModel) return response.status(400).json({ error: 'Configure a custom model provider before enabling delegated regression' })
    if (body.localRegressionEnabled) next.localRegressionEnabled = true
    else delete next.localRegressionEnabled
  }
  providerSettings = next
  writeProviderSettings(providerSettings)
  // Claude reads the environment per run; Codex needs a fresh app-server.
  for (const client of claudeClients.values()) client.invalidate()
  codexRestartPending = true
  restartCodexWhenIdle()
  const status = providerSettingsStatus(providerSettings)
  broadcast({ type: 'provider_settings', settings: status })
  return response.json({ ...status, restartPending: codexRestartPending })
})

app.get('/api/environment', async (_request, response) => {
  for (const client of claudeClients.values()) client.invalidate()
  const pending = new Map(environmentInstalls)
  const [codexState, runtime, nodeState, gitState] = await Promise.all([
    commandVersion('codex'), claude.resolveRuntime(), commandVersion('node'), commandVersion('git'),
  ])
  const tool = (id: EnvironmentTool, state: { installed: boolean; version?: string }) => ({ id, label: environmentTools[id].label, ...state, ...(pending.get(id) ?? {}) })
  const readiness = await claude.readiness().catch(() => undefined)
  const claudeTool = {
    ...tool('claude', { installed: runtime.source !== 'missing', version: runtime.localVersion }),
    runtime: runtime.source, requiredVersion: runtime.requiredVersion,
    managed: runtime.executable === managedClaude(), pinned: !!process.env.CLAUDE_BIN,
    loggedIn: readiness?.loggedIn, account: readiness?.account,
  }
  return response.json({ tools: [tool('codex', codexState), claudeTool], requirements: [{ label: 'Node.js', ...nodeState }, { label: 'Git', ...gitState }] })
})

app.post('/api/environment/:tool/install', (request, response) => {
  const toolId = request.params.tool as EnvironmentTool
  const tool = environmentTools[toolId]
  if (!Object.hasOwn(environmentTools, toolId)) return response.status(404).json({ error: 'Unknown environment tool' })
  if (environmentInstalls.get(toolId)?.status === 'installing') return response.status(409).json({ error: `${tool.label} installation is already running` })
  if (toolId === 'claude' && process.env.CLAUDE_BIN) return response.status(409).json({ error: 'Update the Claude Code installation configured by CLAUDE_BIN.' })
  environmentInstalls.set(toolId, { status: 'installing' })
  if (toolId === 'claude') {
    void claude.resolveRuntime()
      .then(runtime => installClaude(runtime.requiredVersion, runtime, proxyEnvironment(providerSettings)))
      .then(() => {
        for (const client of claudeClients.values()) client.invalidate()
        environmentInstalls.delete(toolId)
      })
      .catch(error => environmentInstalls.set(toolId, { status: 'failed', detail: error.message }))
    return response.status(202).json({ accepted: true, message: 'Installing a separate, verified Claude Code for Relay…' })
  }
  const child = spawn('npm', ['install', '--global', '@openai/codex'], { env: process.env, stdio: 'pipe' })
  let output = ''
  child.stdout.on('data', chunk => { output += String(chunk) })
  child.stderr.on('data', chunk => { output += String(chunk) })
  child.once('error', error => environmentInstalls.set(toolId, { status: 'failed', detail: error.message }))
  child.once('exit', code => {
    if (code === 0) environmentInstalls.delete(toolId)
    else environmentInstalls.set(toolId, { status: 'failed', detail: output.trim().slice(-500) || `npm exited with code ${code ?? 'unknown'}` })
  })
  return response.status(202).json({ accepted: true, message: `Installing ${tool.label}…` })
})

app.get('/api/account/rate-limits', async (request, response) => {
  const accountId = typeof request.query.accountId === 'string' ? request.query.accountId : undefined
  if (request.query.agent === 'Claude') {
    try { return response.json({ rateLimits: await claudeForAccount(accountId).readRateLimits() }) }
    catch (error) { return response.status(503).json({ error: error instanceof Error ? error.message : 'Claude plan limits are unavailable' }) }
  }
  try { return response.json(await codexForAccount(accountId).readRateLimits()) }
  catch (error) { return response.status(503).json({ error: error instanceof Error ? error.message : 'Codex account limits are unavailable' }) }
})

app.get('/api/models', async (request, response) => {
  const accountId = typeof request.query.accountId === 'string' ? request.query.accountId : undefined
  if (request.query.agent === 'Claude') {
    const customModels = localModelCatalog(providerSettings, 'Claude')
    try { return response.json({ items: [...await claudeForAccount(accountId).listModels(), ...customModels] }) }
    catch (error) { if (customModels.length) return response.json({ items: customModels }); return response.status(503).json({ error: error instanceof Error ? error.message : 'Unable to load Claude models' }) }
  }
  const extraModels = [...(providerSettingsStatus(providerSettings).deepseek.configured ? deepseekModels : []), ...localModelCatalog(providerSettings)]
  try { return response.json({ items: [...await codexForAccount(accountId).listModels(), ...extraModels] }) }
  catch (error) { return response.status(503).json({ error: error instanceof Error ? error.message : 'Unable to load Codex models' }) }
})

app.get('/api/skills', (_request, response) => {
  const skills = readSkills()
  return response.json({ items: skills })
})

app.get('/api/skills/:skillName', (request, response) => {
  const skillName = request.params.skillName
  const skills = readSkills()
  const skill = skills.find(s => s.name === skillName)
  if (!skill) return response.status(404).json({ error: 'Skill not found' })
  return response.json(skill)
})

app.get('/api/machines', (_request, response) => response.json({ items: machines }))

app.get('/api/machines/:machineId', (request, response) => {
  const machine = machines.find(item => item.id === request.params.machineId)
  if (!machine) return response.status(404).json({ error: 'Machine not found' })
  return response.json(machine)
})

app.get('/api/projects', (request, response) => {
  const machineId = typeof request.query.machineId === 'string' ? request.query.machineId : undefined
  return response.json({ items: machineId ? projects.filter(project => project.machineId === machineId) : projects })
})

app.get('/api/projects/:projectId', (request, response) => {
  const project = projects.find(item => item.id === request.params.projectId)
  if (!project) return response.status(404).json({ error: 'Project not found' })
  return response.json(project)
})

const imageProject = (projectId: string, response: express.Response) => {
  const project = projects.find(item => item.id === projectId)
  if (!project) { response.status(404).json({ error: 'Project not found' }); return undefined }
  return project
}
const imageResponse = (projectId: string, image: ReturnType<typeof projectImagePath>) => ({
  ...image,
  previewUrl: `/api/projects/${encodeURIComponent(projectId)}/images/${encodeURIComponent(image.name)}/content`,
})

app.post('/api/images/generations', imageGeneration({
  generate: generateImage,
  projectExists: id => projects.some(project => project.id === id),
  imageResponse,
}))

const projectPreviewTypes = new Map(Object.entries({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.apng': 'image/apng',
  // Keep active document types inert when accessed directly on Relay's origin.
  '.html': 'text/plain', '.htm': 'text/plain', '.svg': 'text/plain', '.css': 'text/plain',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/plain',
  '.csv': 'text/plain', '.log': 'text/plain', '.json': 'text/plain',
}))

app.get('/api/projects/:projectId/file-content', async (request, response) => {
  const project = projects.find(item => item.id === request.params.projectId)
  const file = request.query.path
  if (!project || typeof file !== 'string' || !file || path.isAbsolute(file) ||
      file.split(/[\\/]/).some(part => part.startsWith('.') && part !== '.')) {
    return response.status(404).json({ error: 'File not found' })
  }

  try {
    const root = await fs.promises.realpath(project.path)
    const target = await fs.promises.realpath(path.resolve(root, file))
    const relative = path.relative(root, target)
    if (!relative || path.isAbsolute(relative) || relative.split(path.sep).some(part => part.startsWith('.')) ||
        !(await fs.promises.stat(target)).isFile()) {
      return response.status(404).json({ error: 'File not found' })
    }

    const type = projectPreviewTypes.get(path.extname(target).toLowerCase())
    response.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
    if (!type) response.attachment(path.basename(target))
    return response.type(type ?? 'application/octet-stream').sendFile(target)
  } catch {
    return response.status(404).json({ error: 'File not found' })
  }
})

app.get('/api/projects/:projectId/images', (request, response) => {
  if (!imageProject(request.params.projectId, response)) return
  return response.json({ items: listProjectImages(request.params.projectId).map(image => imageResponse(request.params.projectId, image)) })
})

app.post('/api/projects/:projectId/images', imageUploadBody, (request, response) => {
  if (!imageProject(request.params.projectId, response)) return
  try {
    if (!Buffer.isBuffer(request.body)) throw new Error('Provide an image file')
    const image = saveProjectImage(request.params.projectId, uploadFileName(request), request.get('content-type') ?? '', request.body)
    return response.status(201).json(imageResponse(request.params.projectId, image))
  } catch (error) { return response.status(400).json({ error: error instanceof Error ? error.message : 'Unable to upload image' }) }
})

app.get('/api/projects/:projectId/images/:name/content', (request, response) => {
  if (!imageProject(request.params.projectId, response)) return
  try {
    const image = projectImagePath(request.params.projectId, request.params.name)
    response.set({ 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' })
    return response.type(image.mimeType).sendFile(image.path)
  } catch { return response.status(404).json({ error: 'Image not found' }) }
})

app.delete('/api/projects/:projectId/images/:name', (request, response) => {
  if (!imageProject(request.params.projectId, response)) return
  try { deleteProjectImage(request.params.projectId, request.params.name); return response.status(204).end() }
  catch { return response.status(404).json({ error: 'Image not found' }) }
})

app.get('/api/projects/:projectId/image-upload-share', (request, response) => {
  if (!imageProject(request.params.projectId, response)) return
  const share = projectImageShare(request.params.projectId)
  return response.json({ active: Boolean(share), ...(share ? { url: `${request.protocol}://${request.get('host')}/upload/${share.token}`, createdAt: share.createdAt } : {}) })
})

app.post('/api/projects/:projectId/image-upload-share', (request, response) => {
  if (!imageProject(request.params.projectId, response)) return
  const share = createProjectImageShare(request.params.projectId)
  return response.json({ active: true, url: `${request.protocol}://${request.get('host')}/upload/${share.token}`, createdAt: share.createdAt })
})

app.delete('/api/projects/:projectId/image-upload-share', (request, response) => {
  if (!imageProject(request.params.projectId, response)) return
  deleteProjectImageShare(request.params.projectId)
  return response.status(204).end()
})

app.get('/api/directories', (request, response) => {
  try {
    const requestedPath = typeof request.query.path === 'string' ? request.query.path : undefined
    return response.json(listDirectories(requestedPath))
  } catch (error) { return response.status(400).json({ error: error instanceof Error ? error.message : 'Unable to list directories' }) }
})

app.post('/api/projects/select', (request, response) => {
  try {
    const projectPath = validateProjectPath(typeof request.body?.path === 'string' ? request.body.path : '')
    saveSelectedProject(projectPath)
    refreshProjects(projectPath)
    const localProject = projects.find(project => project.path === projectPath)
    if (!localProject) throw new Error('Selected project is unavailable')
    hydrateProjectCache(localProject)
    return response.json(localProject)
  } catch (error) { return response.status(400).json({ error: error instanceof Error ? error.message : 'Unable to select project' }) }
})

app.delete('/api/projects/:projectId', (request, response) => {
  const project = projects.find(item => item.id === request.params.projectId)
  if (!project) return response.status(404).json({ error: 'Project not found' })
  if (projects.length < 2) return response.status(409).json({ error: 'Keep at least one workspace' })
  if (tasks.some(task => task.projectId === project.id && (task.status === 'running' || task.status === 'waiting_for_approval'))) return response.status(409).json({ error: 'Finish or interrupt this workspace’s active task before removing it' })
  try {
    const nextPath = removeSavedProject(project.path)
    deleteProjectImageShare(project.id)
    projectTerminal.closeProject(project.id)
    refreshProjects(nextPath)
    memoryWatcher.unwatch(project.path)
    for (const list of [tasks, deletedTasks] as const) {
      for (let i = list.length - 1; i >= 0; i--) {
        const row = list[i]
        const task = 'task' in row ? row.task : row
        if (task.projectId !== project.id) continue
        if (task.agent === 'Claude') for (const client of claudeClients.values()) client.release(task.id)
        eventSequences.delete(task.id)
        list.splice(i, 1)
      }
    }
    stores.get(project.id)?.close()
    stores.delete(project.id)
    return response.status(204).end()
  } catch (error) { return response.status(400).json({ error: error instanceof Error ? error.message : 'Unable to remove workspace' }) }
})

const memoryProject = (projectId: string, response: express.Response) => {
  const project = projects.find(item => item.id === projectId)
  if (!project) { response.status(404).json({ error: 'Project not found' }); return undefined }
  return project
}
const memoryState = (projectPath: string) => {
  const settings = readMemorySettings(projectPath)
  const entries = listMemoryEntries(projectPath)
  const preview = settings.claudeImport ? undefined : previewClaudeImport(projectPath)
  return {
    enabled: settings.enabled,
    directory: memoryDirectory(projectPath),
    entries,
    stats: memoryStats(entries),
    consolidation: { ...readConsolidation(projectPath), running: consolidatingProjects.has(projectPath) },
    claudeImport: settings.claudeImport
      ? { imported: true, at: settings.claudeImport.at, files: settings.claudeImport.files }
      : { imported: false, sourceDirectory: preview?.sourceDirectory ?? null, files: preview?.files ?? [] },
  }
}
const consolidatingProjects = new Set<string>()
const memoryError = (response: express.Response, error: unknown) => response.status(error instanceof MemoryConflictError ? 409 : 400).json({ error: error instanceof Error ? error.message : 'Memory request failed' })
const afterMemoryWrite = (project: typeof projects[number]) => {
  memoryWatcher.resync(project.path)
  broadcast({ type: 'memory_changed', projectId: project.id })
}

app.get('/api/projects/:projectId/memory', (request, response) => {
  const project = memoryProject(request.params.projectId, response)
  if (project) return response.json(memoryState(project.path))
})
app.get('/api/projects/:projectId/memory/usage', (request, response) => {
  const project = memoryProject(request.params.projectId, response)
  if (!project) return
  const items = tasks.filter(task => task.projectId === project.id && task.memoryTokens).map(task => {
    const taskTotal = task.agent === 'Claude' ? task.tokenUsage?.totalTokens : task.remoteSessionId ? readCodexSessionTokenUsage(task.remoteSessionId, codexHomeForTask(task))?.totalTokens : undefined
    return { id: task.id, title: stripInjectedPromptContext(task.title), agent: task.agent, injected: task.memoryTokens!.injected, tools: task.memoryTokens!.tools, taskTotal: taskTotal ?? null }
  }).sort((a, b) => (b.injected + b.tools) - (a.injected + a.tools))
  const injected = items.reduce((sum, item) => sum + item.injected, 0)
  const toolTokens = items.reduce((sum, item) => sum + item.tools, 0)
  const measured = items.filter(item => item.taskTotal)
  const taskTotal = measured.reduce((sum, item) => sum + (item.taskTotal ?? 0), 0)
  const measuredMemory = measured.reduce((sum, item) => sum + item.injected + item.tools, 0)
  const consolidation = readConsolidation(project.path)
  // Applied or discarded proposals move into history, so pending is never counted twice.
  const consolidationTokens = [...consolidation.history, ...(consolidation.pending ? [consolidation.pending] : [])].reduce((sum, item) => sum + item.tokens, 0)
  return response.json({ estimated: true, injected, tools: toolTokens, consolidation: consolidationTokens, total: injected + toolTokens + consolidationTokens, taskTotal, share: taskTotal ? measuredMemory / taskTotal : null, items: items.slice(0, 20) })
})
app.put('/api/projects/:projectId/memory/settings', (request, response) => {
  const project = memoryProject(request.params.projectId, response)
  if (!project) return
  if (typeof request.body?.enabled !== 'boolean') return response.status(400).json({ error: 'enabled must be a boolean' })
  setMemoryEnabled(project.path, request.body.enabled)
  if (request.body.enabled) memoryWatcher.watch(project.path)
  else memoryWatcher.unwatch(project.path)
  afterMemoryWrite(project)
  return response.json(memoryState(project.path))
})
app.get('/api/projects/:projectId/memory/audit', (request, response) => {
  const project = memoryProject(request.params.projectId, response)
  if (project) return response.json({ items: readMemoryAudit(project.path, Math.min(500, Number(request.query.limit) || 100)) })
})
app.put('/api/projects/:projectId/memory/entries/:file', (request, response) => {
  const project = memoryProject(request.params.projectId, response)
  if (!project) return
  const body = asRecord(request.body) ?? {}
  if (typeof body.name !== 'string' || !body.name.trim() || typeof body.body !== 'string') return response.status(400).json({ error: 'name and body are required' })
  try {
    const entry = writeMemoryEntry(project.path, request.params.file, { name: body.name, description: typeof body.description === 'string' ? body.description : '', type: typeof body.type === 'string' ? body.type : undefined, body: body.body }, typeof body.revision === 'string' ? body.revision : undefined)
    afterMemoryWrite(project)
    return response.json(entry)
  } catch (error) { return memoryError(response, error) }
})
app.delete('/api/projects/:projectId/memory/entries/:file', (request, response) => {
  const project = memoryProject(request.params.projectId, response)
  if (!project) return
  try {
    deleteMemoryEntry(project.path, request.params.file, typeof request.query.revision === 'string' ? request.query.revision : '')
    afterMemoryWrite(project)
    return response.status(204).end()
  } catch (error) { return memoryError(response, error) }
})
// One tool-less call over every entry; the user reviews the proposal before it changes anything.
app.post('/api/projects/:projectId/memory/consolidate', async (request, response) => {
  const project = memoryProject(request.params.projectId, response)
  if (!project) return
  const agent: AgentName = request.body?.agent === 'Codex' ? 'Codex' : 'Claude'
  if (consolidatingProjects.has(project.path)) return response.status(409).json({ error: 'A consolidation is already running for this project' })
  const entries = listMemoryEntries(project.path)
  if (entries.length < 2) return response.status(400).json({ error: 'There is nothing to consolidate yet' })
  consolidatingProjects.add(project.path)
  broadcast({ type: 'memory_changed', projectId: project.id })
  try {
    const prompt = consolidationPrompt(entries)
    let result: { text: string; usage?: { totalTokens: number } }
    let model: string | undefined
    if (agent === 'Claude') {
      const accountId = typeof request.body?.accountId === 'string' ? request.body.accountId : undefined
      const accountClaude = claudeForAccount(accountId)
      await accountClaude.ensureReady()
      model = 'sonnet'
      result = await accountClaude.runOneShot(prompt, { model, systemPrompt: consolidationInstructions })
    } else {
      const accountId = typeof request.body?.accountId === 'string' ? request.body.accountId : undefined
      result = await codexForAccount(accountId).runOneShot(project.path, prompt, { developerInstructions: consolidationInstructions })
    }
    const plan = parseConsolidationPlan(result.text, entries)
    if (readConsolidation(project.path).pending) discardConsolidation(project.path)
    const proposal = storeConsolidationProposal(project.path, entries, { agent, ...(model ? { model } : {}), tokens: result.usage?.totalTokens ?? estimateTokens(prompt + result.text), tokensMeasured: Boolean(result.usage), ...plan })
    return response.json({ proposal, state: memoryState(project.path) })
  } catch (error) {
    if (error instanceof ClaudeUnavailableError) return claudeUnavailableResponse(response, error)
    return response.status(502).json({ error: error instanceof Error ? error.message : 'Consolidation failed' })
  } finally {
    consolidatingProjects.delete(project.path)
    broadcast({ type: 'memory_changed', projectId: project.id })
  }
})
app.post('/api/projects/:projectId/memory/consolidate/apply', (request, response) => {
  const project = memoryProject(request.params.projectId, response)
  if (!project) return
  try {
    const result = applyConsolidation(project.path)
    afterMemoryWrite(project)
    return response.json({ ...result, state: memoryState(project.path) })
  } catch (error) { return memoryError(response, error) }
})
app.delete('/api/projects/:projectId/memory/consolidate', (request, response) => {
  const project = memoryProject(request.params.projectId, response)
  if (!project) return
  discardConsolidation(project.path)
  afterMemoryWrite(project)
  return response.json(memoryState(project.path))
})

app.post('/api/projects/:projectId/memory/import-claude', (request, response) => {
  const project = memoryProject(request.params.projectId, response)
  if (!project) return
  const files = Array.isArray(request.body?.files) ? request.body.files.filter((file: unknown): file is string => typeof file === 'string') : []
  if (!files.length) return response.status(400).json({ error: 'Choose at least one memory to import' })
  try {
    const imported = importClaudeMemories(project.path, files)
    afterMemoryWrite(project)
    return response.json({ imported, state: memoryState(project.path) })
  } catch (error) { return memoryError(response, error) }
})
app.post('/api/projects/:projectId/memory/import-claude/rollback', (request, response) => {
  const project = memoryProject(request.params.projectId, response)
  if (!project) return
  try {
    const result = rollbackClaudeImport(project.path)
    afterMemoryWrite(project)
    return response.json({ ...result, state: memoryState(project.path) })
  } catch (error) { return memoryError(response, error) }
})

// A damaged cache must not take other projects offline or accept writes over unread history.
app.use(['/api/projects/:projectId/tasks', '/api/projects/:projectId/deleted-tasks'], (request, response, next) => {
  const project = projects.find(item => item.id === request.params.projectId)
  if (!project) return response.status(404).json({ error: 'Project not found' })
  try { hydrateProjectCache(project) }
  catch { return response.status(503).json({ error: 'Unable to open project history. Check the Relay backend log before retrying.' }) }
  next()
})

app.get('/api/projects/:projectId/task-status', (request, response) => {
  const project = projects.find(item => item.id === request.params.projectId)
  if (!project) return response.status(404).json({ error: 'Project not found' })
  return response.json({ items: tasks.filter(task => task.projectId === project.id).map(task => ({
    id: task.id,
    status: task.status,
    lastMessageAt: task.lastMessageAt ?? task.lastActivityAt,
    executionStartedAt: task.executionStartedAt ?? null,
    executionDurationMs: task.executionDurationMs,
    pendingApprovals: task.pendingApprovals ?? [],
  })) })
})

app.get('/api/projects/:projectId/tasks', (request, response) => {
  return response.json({ items: tasks.filter(task => task.projectId === request.params.projectId).map(({ tokenUsage: _tokenUsage, ...task }) => ({
    ...task,
    ...taskContext(task),
    title: stripInjectedPromptContext(task.title),
  })) })
})

app.get('/api/projects/:projectId/deleted-tasks', (request, response) => {
  const project = projects.find(item => item.id === request.params.projectId)
  if (!project) return response.status(404).json({ error: 'Project not found' })
  refreshCodexSessionCache()
  const archived = deletedTasks.filter(item => item.task.projectId === project.id)
  const discovered = listAgentAccounts().filter(account => account.agent === 'Codex').flatMap(account => discoverCodexTasks(project.id, project.path, account.configDirectory, account.id))
  const archivedBySessionId = new Map(archived.flatMap(item => item.task.remoteSessionId ? [[item.task.remoteSessionId, item] as const] : []))
  const items = discovered.flatMap(task => {
    const sessionId = task.remoteSessionId
    if (!sessionId) return []
    const deleted = archivedBySessionId.get(sessionId)
    return [{ id: sessionId, title: task.title, lastActivityAt: task.lastActivityAt, deletedAt: deleted?.deletedAt ?? task.lastActivityAt }]
  })
  const known = new Set(items.map(item => item.id))
  for (const { task, deletedAt } of archived) {
    const id = task.remoteSessionId ?? task.id
    if (!known.has(id)) items.push({ id, title: task.title, lastActivityAt: task.lastActivityAt, deletedAt })
  }
  return response.json({ items })
})

app.post('/api/projects/:projectId/deleted-tasks/:sessionId/restore', async (request, response) => {
  const project = projects.find(item => item.id === request.params.projectId)
  if (!project) return response.status(404).json({ error: 'Project not found' })
  refreshCodexSessionCache()
  const sessionId = request.params.sessionId
  const archivedIndex = deletedTasks.findIndex(item => item.task.projectId === project.id && (item.task.remoteSessionId === sessionId || item.task.id === sessionId))
  if (archivedIndex >= 0) {
    const { task } = deletedTasks[archivedIndex]
    const restored = { ...task, status: 'interrupted' as const, executionStartedAt: undefined, activeTurnId: undefined, pendingApprovals: [] }
    storeFor(restored).save(restored)
    deletedTasks.splice(archivedIndex, 1)
    tasks.unshift(restored)
    broadcast({ type: 'task_restored', projectId: project.id, taskId: restored.id })
    const { tokenUsage: _tokenUsage, ...publicTask } = restored
    return response.json(publicTask)
  }
  const codexTask = listAgentAccounts().filter(account => account.agent === 'Codex').flatMap(account => discoverCodexTasks(project.id, project.path, account.configDirectory, account.id)).find(task => task.remoteSessionId === sessionId)
  if (!codexTask) return response.status(404).json({ error: 'Recoverable Codex session not found' })
  const findExisting = () => tasks.find(task => task.projectId === project.id && (
    task.id === codexTask.id || task.remoteSessionId === sessionId || (task.remoteSessionAliases ?? []).includes(sessionId) ||
    Object.values(task.agentSessions ?? {}).some(session => session.sessionId === sessionId)
  ))
  let existing = findExisting()
  if (!existing) {
    try {
      await codexForTask(codexTask).resumeThread(sessionId, project.path, codexThreadOptions({}, project.path))
    } catch (error) {
      return response.status(503).json({ error: error instanceof Error ? `Codex 无法恢复此会话：${error.message}` : 'Codex 无法恢复此会话' })
    }
    existing = findExisting()
  }
  if (existing?.status === 'running' || existing?.status === 'waiting_for_approval') {
    const { tokenUsage: _tokenUsage, ...publicTask } = existing
    return response.json(publicTask)
  }
  let restored: typeof tasks[number] | undefined
  if (existing) {
    restored = existing
    if (!restored.remoteSessionId && !Object.values(restored.agentSessions ?? {}).some(session => session.sessionId === sessionId)) {
      const accountKey = taskAccountKey('Codex', codexTask.accountId)
      if (taskAccountKey(restored.agent, restored.accountId) === accountKey) assignRemoteSession(restored, sessionId)
      else if (!restored.agentSessions?.[accountKey]?.sessionId) {
        restored.agentSessions = { ...restored.agentSessions, [accountKey]: {
          sessionId, accountId: codexTask.accountId, lastSequence: eventSequences.get(restored.id) ?? 0,
        } }
      }
    }
    restored.title = codexTask.title
    restored.lastActivityAt = codexTask.lastActivityAt
    restored.status = 'interrupted'
    restored.executionStartedAt = undefined
    restored.activeTurnId = undefined
    restored.pendingApprovals = []
  } else {
    restored = codexTask
    restored.status = 'interrupted'
    restored.activeTurnId = undefined
    restored.pendingApprovals = []
    tasks.push(restored)
  }
  persist(restored)
  broadcast({ type: 'task_restored', taskId: restored.id })
  const { tokenUsage: _tokenUsage, ...publicTask } = restored
  return response.json(publicTask)
})

app.get('/api/tasks/:taskId/events', (request, response) => {
  const task = tasks.find(item => item.id === request.params.taskId)
  if (!task) return response.status(404).json({ error: 'Task not found' })
  const before = Number(request.query.before ?? Number.MAX_SAFE_INTEGER)
  if (!Number.isSafeInteger(before) || before < 1) return response.status(400).json({ error: 'Invalid event cursor' })
  const page = storeFor(task).recent(task.id, before, 1001)
  const items = page.slice(-1000).flatMap(event => {
    if (typeof event.payload?.text !== 'string') return event
    const text = event.type === 'user_message' ? stripInjectedPromptContext(event.payload.text) : event.payload.text
    return text ? [{ ...event, payload: { ...event.payload, text } }] : []
  })
  return response.json({ items, nextBefore: page.length > 1000 ? page[1].sequence : null })
})

app.delete('/api/tasks/:taskId', (request, response) => {
  const taskIndex = tasks.findIndex(item => item.id === request.params.taskId)
  if (taskIndex < 0) return response.status(404).json({ error: 'Task not found' })
  const task = tasks[taskIndex]
  if (task.status === 'running' || task.status === 'waiting_for_approval' || activeCodexTasks.has(task.id)) {
    return response.status(409).json({ error: 'Interrupt or finish this task before deleting it' })
  }
  const deletedAt = new Date().toISOString()
  storeFor(task).save(task, deletedAt)
  if (task.agent === 'Claude') for (const client of claudeClients.values()) client.release(task.id)
  activeCodexTasks.delete(task.id)
  for (const [approvalId, pending] of pendingApprovalRequests) if (pending.taskId === task.id) pendingApprovalRequests.delete(approvalId)
  for (const sessionId of [task.remoteSessionId, ...(task.remoteSessionAliases ?? [])]) {
    if (!sessionId) continue
    for (const key of fileChangePreviews.keys()) if (key.startsWith(`${sessionId}:`)) fileChangePreviews.delete(key)
  }
  const [removedTask] = tasks.splice(taskIndex, 1)
  deletedTasks.push({ task: removedTask, deletedAt })
  broadcast({ type: 'task_deleted', projectId: task.projectId, taskId: task.id })
  return response.status(204).end()
})

app.get('/api/tasks/:taskId/project-instructions', (request, response) => {
  const task = tasks.find(item => item.id === request.params.taskId)
  if (!task) return response.status(404).json({ error: 'Task not found' })
  const projectPath = projectPathOf(task)
  if (!projectPath) return response.status(404).json({ error: 'Project not found' })
  const session = sessionForTaskHistory(task)
  const sessionId = session?.sessionId
  const snapshots = task.projectInstructionSnapshots
  const start = sessionId && snapshots && Object.hasOwn(snapshots, sessionId) ? snapshots[sessionId] : undefined
  const current = readProjectInstructionSnapshot(projectPath)
  const status = compareProjectInstructions(current, start)
  status.canReload = Boolean(task.remoteSessionId)
  status.reloadPending = task.projectInstructionReloadPending === true
  if (session?.agent === 'Codex') {
    const block = readCodexProjectInstructionBlock(session.sessionId, projectPath, codexHomeForTask(session))
    const loaded = block && matchCodexProjectInstruction(block, start, current)
    if (loaded) status.loaded = { source: 'codex-transcript', files: [loaded] }
  } else if (session?.agent === 'Claude') {
    const loaded = task.loadedClaudeInstructions
    if (loaded && Object.hasOwn(loaded, session.sessionId)) {
      status.loaded = { source: 'claude-hook', files: loaded[session.sessionId].map(path => ({ path })) }
    }
  }
  return response.json(status)
})

app.get('/api/tasks/:taskId/project-instructions/content', (request, response) => {
  response.set('Cache-Control', 'no-store')
  const task = tasks.find(item => item.id === request.params.taskId)
  if (!task) return response.status(404).json({ error: 'Task not found' })
  const projectPath = projectPathOf(task)
  if (!projectPath) return response.status(404).json({ error: 'Project not found' })
  const name = request.query.path
  if (typeof name !== 'string') return response.status(400).json({ error: 'Provide an instruction file path' })
  const content = readProjectInstructionContent(projectPath, name)
  if (!content) return response.status(404).json({ error: 'Project instruction file is unavailable' })
  return response.json(content)
})

app.post('/api/tasks/:taskId/project-instructions/reload', (request, response) => {
  const task = tasks.find(item => item.id === request.params.taskId)
  if (!task) return response.status(404).json({ error: 'Task not found' })
  if (!task.remoteSessionId || taskHasActiveTurn(task)) {
    return response.status(409).json({ error: 'An idle agent session is required to reload project instructions' })
  }
  if (!task.projectInstructionReloadPending) {
    task.projectInstructionReloadPending = true
    try { persist(task) }
    catch (error) { task.projectInstructionReloadPending = undefined; throw error }
  }
  return response.status(202).json({ reloadPending: true })
})

app.get('/api/tasks/:taskId/history', async (request, response) => {
  const task = tasks.find(item => item.id === request.params.taskId)
  if (!task) return response.status(404).json({ error: 'Task not found' })
  const session = task.projectInstructionHistorySource ?? sessionForTaskHistory(task)
  if (!session) return response.json({ thread: null })
  const { agent, accountId, sessionId } = session
  const historyTask = sessionId === task.remoteSessionId ? task : { accountId }
  const cursorValue = typeof request.query.before === 'string' ? request.query.before : undefined
  if (agent === 'Claude') {
    const projectPath = projects.find(project => project.id === task.projectId)?.path ?? process.cwd()
    try {
      const backfill = !task.context && task.remoteSessionId === sessionId && !taskHasActiveTurn(task)
      const items = (await claudeForTask(historyTask).readHistory(sessionId, projectPath, backfill ? usage => {
        if (task.context || task.remoteSessionId !== sessionId || !tasks.includes(task) || taskHasActiveTurn(task)) return
        task.context = usage
        publishContext(task)
      } : undefined)).map(item => item.role === 'user' ? { ...item, text: stripInjectedPromptContext(item.text) } : item)
      const cursor = cursorValue?.match(/^thread:(\d+)$/)
      const end = Math.min(cursor ? Number(cursor[1]) : items.length, items.length)
      const start = Math.max(0, end - HISTORY_PAGE_SIZE)
      return response.json({ items: items.slice(start, end), nextCursor: start > 0 ? `thread:${start}` : null, source: 'claude_session' })
    } catch (error) {
      return response.status(503).json({ error: error instanceof Error ? error.message : 'Unable to read Claude session history' })
    }
  }
  const fileCursor = cursorValue?.match(/^file:(\d+)$/)
  const threadCursor = cursorValue?.match(/^thread:(\d+)$/)
  if (fileCursor || !cursorValue) {
    const localHistory = readCodexSessionHistoryPage(sessionId, fileCursor ? Number(fileCursor[1]) : undefined, codexHomeForTask(historyTask))
    if (localHistory.available && (localHistory.items.length || fileCursor)) return response.json({ items: localHistory.items, nextCursor: localHistory.nextCursor, source: 'local_transcript' })
  }
  try {
    const result = await codexForTask(historyTask).readThread(sessionId)
    const source = result as { thread?: { turns?: Array<{ items?: Array<Record<string, unknown>> }> }; turns?: Array<{ items?: Array<Record<string, unknown>> }> }
    const turns = source.thread?.turns ?? source.turns ?? []
    const items: Array<{ role: 'user' | 'assistant'; text: string }> = turns.flatMap(turn => turn.items ?? []).flatMap(item => {
      const type = typeof item.type === 'string' ? item.type : ''
      if (type !== 'userMessage' && type !== 'agentMessage') return []
      const content = Array.isArray(item.content) ? item.content : []
      const rawText = content.map(part => typeof part === 'object' && part && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : '').filter(Boolean).join('\n')
      const text = type === 'userMessage' ? stripInjectedPromptContext(rawText) : rawText
      return text ? [{ role: type === 'userMessage' ? 'user' : 'assistant', text }] : []
    })
    const end = Math.min(threadCursor ? Number(threadCursor[1]) : items.length, items.length)
    const start = Math.max(0, end - HISTORY_PAGE_SIZE)
    return response.json({ items: items.slice(start, end), nextCursor: start > 0 ? `thread:${start}` : null })
  }
  catch (error) {
    const localHistory = readCodexSessionHistory(sessionId, codexHomeForTask(historyTask))
    if (localHistory.length) return response.json({ items: localHistory, source: 'local_transcript' })
    return response.status(503).json({ error: error instanceof Error ? error.message : 'Unable to read Codex session history' })
  }
})

app.get('/api/tasks/:taskId/usage', (request, response) => {
  const task = tasks.find(item => item.id === request.params.taskId)
  if (!task) return response.status(404).json({ error: 'Task not found' })
  const history = task.agent === 'Codex' && task.remoteSessionId ? readCodexSessionUsage(task.remoteSessionId, codexHomeForTask(task)) : undefined
  // Backfill older tasks for display only. Historical samples cannot trigger compaction.
  if (!task.context && history?.context) task.context = history.context
  return response.json({ tokenUsage: (task.agent === 'Claude' ? task.tokenUsage : history?.tokenUsage) ?? null, ...taskContext(task) })
})

app.patch('/api/tasks/:taskId/context', (request, response) => {
  const task = tasks.find(item => item.id === request.params.taskId)
  if (!task) return response.status(404).json({ error: 'Task not found' })
  if (typeof request.body?.autoCompact !== 'boolean') return response.status(400).json({ error: 'autoCompact must be a boolean' })
  task.autoCompact = request.body.autoCompact
  publishContext(task)
  return response.json(taskContext(task))
})

app.patch('/api/tasks/:taskId/model', (request, response) => {
  const task = tasks.find(item => item.id === request.params.taskId)
  if (!task) return response.status(404).json({ error: 'Task not found' })
  if (task.status === 'running' || task.status === 'waiting_for_approval') return response.status(409).json({ error: 'Interrupt or finish the current turn before changing its model' })
  const model = typeof request.body?.model === 'string' ? request.body.model.trim() : ''
  const reasoningEffort = typeof request.body?.reasoningEffort === 'string' ? request.body.reasoningEffort.trim() : ''
  if (!model || model.length > 200) return response.status(400).json({ error: 'A valid model is required' })
  if ((!reasoningEffort && task.agent !== 'Claude' && !isLocalModel(model)) || reasoningEffort.length > 100) return response.status(400).json({ error: 'A valid reasoning level is required' })
  if (task.agent === 'Claude' && model !== task.model) claudeForTask(task).release(task.id)
  if (task.model !== model) task.context = {}
  task.model = model
  task.reasoningEffort = reasoningEffort || undefined
  publishContext(task)
  return response.json(task)
})

const claudeUnavailableResponse = (response: express.Response, error: unknown) => error instanceof ClaudeUnavailableError
  ? response.status(409).json({ error: error.message, code: error.code })
  : response.status(503).json({ error: error instanceof Error ? error.message : 'Claude is unavailable' })

app.patch('/api/tasks/:taskId/agent', async (request, response) => {
  const task = tasks.find(item => item.id === request.params.taskId)
  if (!task) return response.status(404).json({ error: 'Task not found' })
  const agent: AgentName | undefined = request.body?.agent === 'Codex' || request.body?.agent === 'Claude' ? request.body.agent : undefined
  if (!agent) return response.status(400).json({ error: 'agent must be Codex or Claude' })
  const requestedAccountId = typeof request.body?.accountId === 'string' ? request.body.accountId : undefined
  const nextAccount = agentAccount(requestedAccountId, agent)
  if (!nextAccount) return response.status(400).json({ error: `${agent} account not found` })
  if (taskHasActiveTurn(task)) return response.status(409).json({ error: 'Interrupt or finish the current turn before switching agents' })
  const model = typeof request.body?.model === 'string' ? request.body.model.trim() : undefined
  const reasoningEffort = typeof request.body?.reasoningEffort === 'string' ? request.body.reasoningEffort.trim() : undefined
  if (agent === task.agent && nextAccount.id === (accountForTask(task)?.id)) return response.json(task)
  const startingKey = taskAccountKey(task.agent, task.accountId)
  if (agent === 'Claude') {
    try { await claudeForAccount(nextAccount.id, isLocalModel(model)).ensureReady() } catch (error) { return claudeUnavailableResponse(response, error) }
    if (taskHasActiveTurn(task)) return response.status(409).json({ error: 'Interrupt or finish the current turn before switching agents' })
  }
  if (!tasks.includes(task) || startingKey !== taskAccountKey(task.agent, task.accountId)) return response.status(409).json({ error: 'Task changed during agent selection' })
  const from = task.agent
  if (from === 'Claude') {
    currentClaudeRuns.delete(task.id)
    claudeForTask(task).release(task.id)
  }
  contextMonitor.start(task)
  switchSession(task, agent, nextAccount.id, eventSequences.get(task.id) ?? 0, model, reasoningEffort)
  appendEvent({ id: `event-${randomUUID()}`, taskId: task.id, type: 'assistant_message', payload: { text: `Switched from ${from} to ${agent}. ${agent} receives a handoff of what Relay recorded with the next message.`, method: 'relay/agent-switch', logType: 'status', agent }, sequence: 0, createdAt: new Date().toISOString() })
  broadcast({ type: 'task_agent_changed', ...taskContext(task), projectId: task.projectId, taskId: task.id, sessionId: task.remoteSessionId ?? null, agent, accountId: task.accountId, model: task.model ?? null, reasoningEffort: task.reasoningEffort ?? null })
  const { tokenUsage: _tokenUsage, ...publicTask } = task
  return response.json(publicTask)
})

app.post('/api/projects/:projectId/tasks', async (request, response) => {
  const project = projects.find(item => item.id === request.params.projectId)
  const title = typeof request.body?.title === 'string' ? stripInjectedPromptContext(request.body.title) : ''
  const model = typeof request.body?.model === 'string' ? request.body.model.trim() : undefined
  const reasoningEffort = typeof request.body?.reasoningEffort === 'string' ? request.body.reasoningEffort.trim() : undefined
  const agent: AgentName = request.body?.agent === 'Claude' ? 'Claude' : 'Codex'
  const requestedAccountId = typeof request.body?.accountId === 'string' ? request.body.accountId : undefined
  const account = agentAccount(requestedAccountId, agent)
  if (!project) return response.status(404).json({ error: 'Project not found' })
  if (!title) return response.status(400).json({ error: 'Task title is required' })
  if (!account) return response.status(400).json({ error: `${agent} account not found` })
  const modelError = localModelSelectionError(providerSettings, agent, model)
  if (modelError) return response.status(400).json({ error: modelError })
  if (agent === 'Claude') {
    try { await claudeForAccount(account.id, isLocalModel(model)).ensureReady() } catch (error) { return claudeUnavailableResponse(response, error) }
  }

  const now = new Date().toISOString()
  if (!stores.has(project.id)) return response.status(409).json({ error: 'Project was removed while starting the task' })
  const task = { id: `task-${randomUUID()}`, projectId: project.id, title, agent, autoCompact: true, accountId: account.id, ...(model ? { model } : {}), ...(reasoningEffort ? { reasoningEffort } : {}), status: 'running' as const, createdAt: now, lastActivityAt: now, executionStartedAt: now, executionDurationMs: 0 }
  tasks.unshift(task)
  try { appendEvent({ id: `event-${randomUUID()}`, taskId: task.id, type: 'user_message', payload: { text: title }, sequence: 0, createdAt: now }) }
  catch (error) { tasks.shift(); throw error }
  startAgentTask(task, prepareAgentPrompt(task, project.path, title), project.path)
  return response.status(201).json(task)
})

app.post('/api/tasks/:taskId/messages', async (request, response) => {
  const task = tasks.find(item => item.id === request.params.taskId)
  const message = typeof request.body?.message === 'string' ? stripInjectedPromptContext(request.body.message) : ''
  const model = typeof request.body?.model === 'string' ? request.body.model.trim() : undefined
  const reasoningEffort = typeof request.body?.reasoningEffort === 'string' ? request.body.reasoningEffort.trim() : undefined
  if (!task) return response.status(404).json({ error: 'Task not found' })
  if (!message) return response.status(400).json({ error: 'Message is required' })
  const modelError = localModelSelectionError(providerSettings, task.agent, model || task.model)
  if (modelError) return response.status(400).json({ error: modelError })
  const selectedKey = taskAccountKey(task.agent, task.accountId)
  if (task.agent === 'Claude' && !claudeForTask(task).isActive(task.id)) {
    try { await claudeForTask({ ...task, model: model || task.model }).ensureReady() } catch (error) { return claudeUnavailableResponse(response, error) }
  }
  if (!tasks.includes(task) || selectedKey !== taskAccountKey(task.agent, task.accountId)) return response.status(409).json({ error: 'Task changed while preparing the message' })
  if (compactions.has(task.id)) return response.status(409).json({ error: 'Wait for context compaction to finish' })
  if (task.status === 'waiting_for_approval') return response.status(409).json({ error: 'Resolve pending approvals first' })
  if (task.agent === 'Codex' && activeCodexTasks.has(task.id) && !task.activeTurnId) return response.status(409).json({ error: 'Codex is starting a turn. Please retry shortly.' })
  if (projectInstructionReloads.has(task.id) || (task.projectInstructionReloadPending && taskHasActiveTurn(task))) {
    return response.status(409).json({ error: 'Wait for the agent to be ready before reloading project instructions' })
  }

  // Correlate the local echo with both the socket broadcast and HTTP receipt.
  // Relay remains the sole authority for persistent event IDs.
  const clientMessageId = request.body?.clientMessageId
  const payload = typeof clientMessageId === 'string' && /^[a-f0-9]{32}$/.test(clientMessageId)
    ? { text: message, clientMessageId } : { text: message }
  const event: SessionEvent = { id: `event-${randomUUID()}`, taskId: task.id, type: 'user_message', payload, sequence: 0, createdAt: new Date().toISOString() }
  if (model && model !== task.model && task.agent === 'Claude') claudeForTask(task).release(task.id)
  if (model && task.model !== model) { task.context = {}; task.model = model }
  if (reasoningEffort) task.reasoningEffort = reasoningEffort
  const starting = task.status !== 'running'
  if (starting) contextMonitor.start(task, message === '/compact')
  task.lastActivityAt = event.createdAt
  if (starting) resumeTaskTimer(task, new Date(event.createdAt))
  task.status = 'running'
  appendEvent(event)
  if (starting) broadcastTaskStatus(task)
  if (task.projectInstructionReloadPending) {
    const projectPath = projectPathOf(task) ?? process.cwd()
    const reloadToken = Symbol(task.id)
    projectInstructionReloads.set(task.id, reloadToken)
    task.checkpointSession = undefined
    if (task.agent === 'Claude') {
      claudeForTask(task).release(task.id)
      startClaudeTurn(task, prepareAgentPrompt(task, projectPath, message, event.id, true), projectPath, { reloadToken })
    } else {
      activeCodexTasks.add(task.id)
      const prompt = prepareAgentPrompt(task, projectPath, message, event.id)
      void restoreCodexTurn(task, projectPath, prompt, event, reloadToken).catch(error => {
        if (projectInstructionReloads.get(task.id) === reloadToken) failTask(task, error)
      }).finally(() => {
        if (projectInstructionReloads.get(task.id) === reloadToken) projectInstructionReloads.delete(task.id)
      })
    }
  } else if (task.agent === 'Claude') {
    const projectPath = projects.find(project => project.id === task.projectId)?.path ?? process.cwd()
    // A message sent mid-turn joins the running Claude process as the next prompt.
    if (!claudeForTask(task).push(task.id, message)) startClaudeTurn(task, prepareAgentPrompt(task, projectPath, message, event.id), projectPath)
  } else if (task.agent === 'Codex') {
    const projectPath = projects.find(project => project.id === task.projectId)?.path ?? process.cwd()
    activeCodexTasks.add(task.id)
    if (task.activeTurnId && task.remoteSessionId) {
      void codexForTask(task).steerTurn(task.remoteSessionId, task.activeTurnId, message)
        .catch(async error => {
          if (!isThreadNotFound(error)) throw error
          await restoreCodexTurn(task, projectPath, message, event)
        })
        .catch(error => failTask(task, error))
    } else if (task.remoteSessionId) {
      void resumeOrRestoreThread(task, projectPath, prepareAgentPrompt(task, projectPath, message, event.id), event).catch(error => failTask(task, error))
    } else startCodexTask(task, prepareAgentPrompt(task, projectPath, message, event.id), projectPath)
  }
  return response.status(202).json({ accepted: true, event })
})

/**
 * Summarizes the task's conversation so later turns read less context. Nothing
 * is prepended: Claude Code only recognizes /compact at the start of a prompt,
 * and a pending handoff stays pending for the next real message.
 */
app.post('/api/tasks/:taskId/compact', async (request, response) => {
  const task = tasks.find(item => item.id === request.params.taskId)
  if (!task) return response.status(404).json({ error: 'Task not found' })
  if (task.status === 'running' || task.status === 'waiting_for_approval') return response.status(409).json({ error: 'Wait for the current turn to finish before compacting' })
  const selectedSession = task.remoteSessionId
  if (!task.remoteSessionId) return response.status(409).json({ error: 'This task has no conversation to compact yet' })
  if (task.agent === 'Claude') {
    try { await claudeForTask(task).ensureReady() } catch (error) { return claudeUnavailableResponse(response, error) }
    if (taskHasActiveTurn(task)) return response.status(409).json({ error: 'Wait for the current turn to finish before compacting' })
  }
  if (!tasks.includes(task) || task.remoteSessionId !== selectedSession || taskHasActiveTurn(task)) return response.status(409).json({ error: 'Task changed while preparing compaction' })
  beginCompaction(task, 'manual')
  return response.status(202).json({ accepted: true })
})

function beginCompaction(task: typeof tasks[number], mode: 'auto' | 'manual') {
  const projectPath = projectPathOf(task)
  const threadId = task.remoteSessionId
  if (!projectPath || !threadId || compactions.has(task.id)) return
  compactions.set(task.id, mode)
  contextMonitor.start(task, true)
  const now = new Date()
  resumeTaskTimer(task, now)
  task.status = 'running'
  task.lastActivityAt = now.toISOString()
  persist(task)
  broadcastTaskStatus(task)
  if (task.agent === 'Claude') startClaudeTurn(task, '/compact', projectPath, { primer: false })
  else {
    activeCodexTasks.add(task.id)
    const taskCodex = codexForTask(task)
    void taskCodex.resumeThread(threadId, projectPath, codexThreadOptions(task, projectPath))
      .then(() => {
        if (!compactions.has(task.id) || task.remoteSessionId !== threadId) return
        rememberModelProvider(task)
        return taskCodex.compactThread(threadId)
      })
      .catch(error => { if (compactions.has(task.id)) failTask(task, error) })
  }
}

app.post('/api/tasks/:taskId/approvals/:approvalId', (request, response) => {
  const task = tasks.find(item => item.id === request.params.taskId)
  if (!task) return response.status(404).json({ error: 'Task not found' })
  const body = asRecord(request.body)
  if (!body) return response.status(400).json({ error: 'Response body is required' })
  const approval = task.pendingApprovals?.find(item => item.id === request.params.approvalId)
  if (!approval || !pendingApprovalRequests.has(approval.id)) return response.status(404).json({ error: 'Approval request is no longer pending' })
  const wantsAccept = body.decision === 'accept' || body.action === 'accept' || (approval.kind === 'user_input' && body.answers !== undefined)
  if (wantsAccept && !approval.canApprove) return response.status(409).json({ error: 'This request cannot safely be accepted in Relay' })
  try {
    answerApproval(task, approval.id, body)
    return response.status(202).json({ accepted: true })
  } catch (error) {
    return response.status(503).json({ error: error instanceof Error ? error.message : 'Unable to answer Codex approval request' })
  }
})

app.post('/api/tasks/:taskId/interrupt', (request, response) => {
  const task = tasks.find(item => item.id === request.params.taskId)
  if (!task) return response.status(404).json({ error: 'Task not found' })
  const taskClaude = task.agent === 'Claude' ? claudeForTask(task) : undefined
  const claudeTurn = taskClaude?.isActive(task.id) === true
  const startingReload = task.projectInstructionReloadPending && projectInstructionReloads.has(task.id)
  if (!claudeTurn && !startingReload && (!task.remoteSessionId || !task.activeTurnId)) return response.status(409).json({ error: 'Task has no active turn' })
  for (const approval of task.pendingApprovals ?? []) {
    const pending = pendingApprovalRequests.get(approval.id)
    if (!pending) continue
    try {
      if (pending.claude) pending.claude.resolve({ behavior: 'deny', message: claudeDeniedMessage, interrupt: true })
      else if (pending.rpcId !== undefined) (pending.codex ?? codexForTask(task)).respondToServerRequest(pending.rpcId, makeApprovalResponse(pending.kind, 'decline', pending.requestedPermissions))
    }
    catch (error) { return response.status(503).json({ error: error instanceof Error ? error.message : 'Unable to decline pending approval' }) }
    pendingApprovalRequests.delete(approval.id)
  }
  task.pendingApprovals = []
  projectInstructionReloads.delete(task.id)
  if (taskClaude) currentClaudeRuns.delete(task.id)
  if (taskClaude && !claudeTurn) {
    taskClaude.release(task.id)
  }
  pauseTaskTimer(task)
  compactions.delete(task.id)
  finishCheckpointContinuation(task, false)
  const interruptedSession = task.remoteSessionId
  const onInterruptError = (error: unknown) => {
    if (task.status === 'interrupted' && task.remoteSessionId === interruptedSession && tasks.includes(task)) failTask(task, error)
  }
  if (claudeTurn) void taskClaude!.interrupt(task.id).catch(onInterruptError)
  else if (task.remoteSessionId && task.activeTurnId) void codexForTask(task).interruptTurn(task.remoteSessionId, task.activeTurnId).catch(onInterruptError)
  task.status = 'interrupted'
  task.activeTurnId = undefined
  task.lastActivityAt = new Date().toISOString()
  activeCodexTasks.delete(task.id)
  persist(task)
  broadcastTaskStatus(task)
  return response.status(202).json({ accepted: true })
})
websocket.on('connection', socket => {
  const sendReady = () => {
    authenticatedSockets.add(socket)
    socket.send(JSON.stringify({ type: 'connection_ready', payload: { mode: 'local-codex' } }))
  }
  if (!authToken) { sendReady(); return }
  const authenticationTimeout = setTimeout(() => socket.close(1008, 'Authentication required'), 5_000)
  authenticationTimeout.unref()
  socket.once('close', () => clearTimeout(authenticationTimeout))
  socket.once('message', data => {
    let message: { type?: string; token?: string } = {}
    try { message = JSON.parse(data.toString()) as typeof message } catch { /* Close malformed handshakes below. */ }
    if (message.type !== 'authenticate' || message.token !== authToken) {
      clearTimeout(authenticationTimeout)
      socket.close(1008, 'Unauthorized')
      return
    }
    clearTimeout(authenticationTimeout)
    sendReady()
  })
})

server.listen(port, host, () => {
  console.log(`Relay backend listening on http://${host}:${port}`)
  console.log(`WebSocket endpoint: ws://${host}:${port}/ws`)
  if (authToken) console.log(`Relay access token file: ${authTokenPath}`)
  if (!isLoopbackHost) console.warn('Relay is available to devices on your local network. Do not expose port 3000 to the public internet.')
})

const shutdown = () => {
  if (shuttingDown) return
  shuttingDown = true
  imageShutdown.abort()
  projectTerminal.stop()
  const now = new Date()
  for (const task of tasks) {
    if (task.status !== 'running' && task.status !== 'waiting_for_approval') continue
    pauseTaskTimer(task, now)
    task.status = 'interrupted'
    task.activeTurnId = undefined
    task.pendingApprovals = []
    task.lastActivityAt = now.toISOString()
    activeCodexTasks.delete(task.id)
    persist(task)
    broadcastTaskStatus(task)
  }
  for (const client of codexClients.values()) client.stop()
  for (const client of claudeClients.values()) client.stopAll()
  memoryWatcher.stopAll()
  server.close(() => { for (const store of stores.values()) store.close(); process.exit(0) })
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
