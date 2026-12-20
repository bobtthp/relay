import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import { ProjectCode, ProjectFileLink, ProjectImage, type FileProject } from './ProjectFileLink'
import remarkGfm from 'remark-gfm'
import {
  Archive, Bot, Brain, Check, ChevronDown, ChevronRight, Copy,
  Code2, FolderGit2, Laptop, PanelLeft, MessageSquare, GitBranch, ArrowUp, ListFilter, ScrollText,
  Images, Maximize2, Minimize2, Plus, Search, Settings, Shrink, Square, TerminalSquare, Trash2, X, Zap,
} from 'lucide-react'
import { ExecutionLogPanel } from './ExecutionLogPanel'
import { TaskActivity, TaskContextMeter, TaskDuration, TaskMessageTime } from './TaskStatus'
import { MemoryPanel } from './MemoryPanel'
import { ProjectImagesPanel } from './ProjectImagesPanel'
import { AgentSettingsPage } from './AgentSettingsPage'
import { AgentRequestError, apiAgentService, getTaskProjectInstructionContent, getTaskProjectInstructions, getTaskUsage, setTaskAutoCompact, listAgentAccounts, listClaudeModels, listCodexModels, listTaskEventPage, listTaskHistory, requestTaskProjectInstructionReload, type AgentAccount, type CodexModel } from './services/apiAgentService'
import { chatMessagesWithUsage, type TokenUsage, executionLogs, insertUserEvent, isExecutionLog, isFinalAssistantMessage, isStreamingDelta, mergeEventSnapshots, mergeSessionTimeline, prependEventPage, type TranscriptMessage } from './services/chatTranscript'
import { byRecentMessage, messageTime, type AgentName, type Task } from './services/agentService'
import { authenticatedFetch, getRelayAccessToken } from './services/auth'
import type { PendingApproval, ProjectInstructionContent, ProjectInstructionFile, ProjectInstructionStatus } from '../../../packages/protocol/src/types.js'

const ProjectTerminal = lazy(() => import('./ProjectTerminal'))

const copy = {
  en: { workspace: 'WORKSPACE', connected: 'Connected', overview: 'Overview', projects: 'Projects', workspaces: 'WORKSPACES', recentTasks: 'Recent tasks', newTask: 'New task', searchTasks: 'Search tasks', running: 'Running', completed: 'Completed', readingSize: 'READING SIZE', language: 'LANGUAGE', completionSound: 'COMPLETION SOUND', autoApproval: 'Auto-approve eligible requests', autoApprovalHelp: 'Allows commands, reviewed file changes, and current-turn permissions.', autoAcceptDefaultForms: 'Auto-accept forms with defaults', autoAcceptDefaultFormsHelp: 'Submits an MCP form only when every required field has a valid default. Links and Codex questions still need you.', soundEnabled: 'Play when a task finishes', quotaResetSoundEnabled: 'Play when quota resets', soundStyle: 'Sound', chimeSound: 'Chime', bellSound: 'Bell', digitalSound: 'Digital', volume: 'Volume', previewSound: 'Preview sound', task: 'Task', agent: 'Agent', startTask: 'Start task', cancel: 'Cancel', ask: 'Ask', sendHint: 'Enter for new line · Shift + Enter to send', liveOutput: 'LIVE OUTPUT', selectedTask: 'SELECTED TASK' },
  zh: { workspace: '工作区', connected: '已连接', overview: '概览', projects: '项目', workspaces: '工作区', recentTasks: '最近任务', newTask: '新建任务', searchTasks: '搜索任务', running: '执行中', completed: '已完成', readingSize: '阅读字号', language: '语言', completionSound: '完成提示音', autoApproval: '自动批准可自动处理的请求', autoApprovalHelp: '自动允许命令、可审阅的文件修改和仅本轮权限。', autoAcceptDefaultForms: '自动接受有默认值的表单', autoAcceptDefaultFormsHelp: '仅当所有必填项都有有效默认值时自动提交 MCP 表单；外链和 Codex 提问仍需你处理。', soundEnabled: '任务完成时播放', quotaResetSoundEnabled: '额度重置时播放', soundStyle: '音效', chimeSound: '清脆', bellSound: '铃声', digitalSound: '电子音', volume: '音量', previewSound: '试听提示音', task: '任务', agent: 'Agent', startTask: '新建任务', cancel: '取消', ask: '向', sendHint: 'Enter 换行 · Shift + Enter 发送', liveOutput: '实时输出', selectedTask: '当前任务' },
} as const

/** No resetsAt: the window has not started yet (Claude, right after a reset). */
type RateLimitWindow = { usedPercent: number; windowDurationMins?: number; resetsAt?: number }
type RateLimits = { primary: RateLimitWindow; secondary?: RateLimitWindow | null; normalModelSlug?: string }
const quotaIsExhausted = (limits: RateLimits | null) => Boolean(limits && [limits.primary, limits.secondary].some(limit => limit && limit.usedPercent >= 100 && (limit.resetsAt ?? 0) * 1_000 > Date.now()))
type RateLimitResponse = { rateLimits?: RateLimits; rateLimitsByLimitId?: Record<string, RateLimits> }
const quotaLimitIdForModel = (model?: string) => model?.toLowerCase().includes('luna') ? 'base_model_inference' : 'codex'
const isDeepSeekModel = (model?: string) => model?.toLowerCase().startsWith('deepseek-') === true
const LOCAL_MODEL_PREFIX = 'relay-local:'
const isLocalModel = (model?: string) => model?.startsWith(LOCAL_MODEL_PREFIX) === true
const quotaForModel = (model: string | undefined, rateLimitsByLimitId: Record<string, RateLimits>, fallback: RateLimits | null) => {
  // External and local providers do not use a ChatGPT quota pool.
  if (isDeepSeekModel(model) || isLocalModel(model)) return null
  const limitId = quotaLimitIdForModel(model)
  // A depleted provider pool must not disable a different provider that still has quota.
  return rateLimitsByLimitId[limitId] ?? (limitId === 'base_model_inference' ? rateLimitsByLimitId.luna ?? null : fallback)
}
const isLunaModel = (model: string | Pick<CodexModel, 'model' | 'displayName'> | undefined) => {
  const value = typeof model === 'string' ? model : model ? `${model.model} ${model.displayName}` : ''
  return value.toLowerCase().includes('luna')
}
type DeepSeekStatus = { configured: boolean; source: 'relay' | 'environment' | null; keyHint: string | null }
type LocalModelStatus = { agent?: 'Codex' | 'Claude'; configured: boolean; name: string | null; baseUrl: string | null; model: string | null; keyHint: string | null; contextWindow: number | null; autoCompactTokenLimit: number | null }
type ProxyStatus = { url: string | null; systemProxy: string | null }
type EnvironmentItem = { id?: 'codex' | 'claude'; label: string; installed: boolean; version?: string; status?: 'installing' | 'failed'; detail?: string; runtime?: 'local' | 'outdated' | 'missing'; managed?: boolean; pinned?: boolean; loggedIn?: boolean; requiredVersion?: string; account?: string }
type CompletionSound = 'chime' | 'bell' | 'digital'
const CODEX_MODEL_REFRESH_MS = 24 * 60 * 60 * 1_000
const CHAT_HISTORY_PAGE_SIZE = 10

function EnvironmentCard({ tool, zh, install }: { tool: EnvironmentItem; zh: boolean; install: (id: 'claude' | 'codex') => void }) {
  const claude = tool.id === 'claude'
  const outdated = tool.runtime === 'outdated'
  const busy = tool.status === 'installing'
  const ready = tool.installed && !outdated
  const action = busy ? (zh ? '安装中…' : 'Installing…')
    : !tool.installed ? (zh ? '安装 ' : 'Install ') + tool.label
    : !claude ? (zh ? '已安装' : 'Installed')
    : tool.managed ? (zh ? '更新 Claude Code' : 'Update Claude Code')
    : (zh ? '安装 Relay 独立版' : 'Install for Relay')
  return <article className="environment-card">
    <div>
      <span className="eyebrow">AI CODING AGENT</span>
      <h2>{tool.label}</h2>
      <p>{tool.installed ? tool.version ?? 'Installed' : 'Not installed'}</p>
      {claude && <p className="environment-detail">{tool.pinned ? 'CLAUDE_BIN'
        : tool.managed ? (zh ? '由 Relay 管理 · 手动更新' : 'Managed by Relay · Manual updates')
        : (zh ? '独立安装，保留终端中的 Claude Code。' : 'Installs separately and keeps your terminal CLI intact.')}</p>}
      {claude && tool.installed && <p className="environment-detail">{outdated
        ? (zh ? '需要版本 ' : 'Requires version ') + tool.requiredVersion + '+'
        : tool.loggedIn == null ? (zh ? '无法检查登录状态' : 'Sign-in status unavailable')
        : tool.loggedIn ? (zh ? '已登录' : 'Signed in') + (tool.account ? ' (' + tool.account + ')' : '')
        : (zh ? '请在 Agent 账号中复制登录命令' : 'Copy the sign-in command from Agent accounts')}</p>}
    </div>
    <span className={`environment-status ${tool.status ?? (ready ? 'installed' : 'missing')}`}>{busy ? 'Installing' : tool.status === 'failed' ? (ready ? 'Update failed' : 'Failed') : outdated ? 'Outdated' : ready ? 'Ready' : 'Missing'}</span>
    {tool.status === 'failed' && <small className="environment-error">{tool.detail}</small>}
    {!tool.pinned && <button className={ready ? 'secondary-btn' : 'primary-btn'} disabled={busy || (ready && !claude)} onClick={() => tool.id && install(tool.id)}>{action}</button>}
  </article>
}

function formatTime(timestamp: string) {
  return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(timestamp))
}

const ChatMessage = memo(function ChatMessage({ message, agent, language, project }: { project: FileProject; message: TranscriptMessage; agent: AgentName; language: 'en' | 'zh' }) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const copyReply = async () => {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(message.text)
      else {
        const input = document.createElement('textarea')
        input.value = message.text
        input.style.position = 'fixed'
        input.style.opacity = '0'
        document.body.append(input)
        input.select()
        const copied = document.execCommand('copy')
        input.remove()
        if (!copied) throw new Error('Clipboard copy was denied')
      }
      setCopyState('copied')
    } catch {
      setCopyState('failed')
    }
    window.setTimeout(() => setCopyState('idle'), 1800)
  }
  const buttonLabel = copyState === 'copied'
    ? (language === 'zh' ? '已复制' : 'Copied')
    : copyState === 'failed'
      ? (language === 'zh' ? '复制失败' : 'Copy failed')
      : (language === 'zh' ? '复制回复' : 'Copy response')
  return <div className={`preview-event session-message ${message.role}`}>{message.role !== 'user' && <div className="event-marker"><Bot size={18} /></div>}<div><strong>{message.role === 'user' ? (language === 'zh' ? '你' : 'You') : message.agent ?? agent}{message.createdAt && <span className="event-time">{formatTime(message.createdAt)}</span>}{message.delivery && <span className="event-time" role="status">{message.delivery === 'sending' ? (language === 'zh' ? '发送中…' : 'Sending…') : (language === 'zh' ? '未确认送达' : 'Delivery unconfirmed')}</span>}</strong><div className="markdown-output message-markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} components={message.role === 'assistant' ? {
    code: ({ children, className }) => <ProjectCode className={className} project={project} language={language}>{children}</ProjectCode>,
    img: ({ src, alt }) => <ProjectImage src={typeof src === 'string' ? src : undefined} alt={alt} project={project} language={language} />,
    a: ({ href, children }) => <ProjectFileLink href={href} project={project} language={language}>{children}</ProjectFileLink>,
  } : undefined}>{message.text}</ReactMarkdown></div>{message.role === 'assistant' && <div className="assistant-message-actions">{message.tokenUsage && <TurnUsage usage={message.tokenUsage} language={language} />}<button className={`copy-reply-btn${copyState === 'copied' ? ' copied' : ''}${copyState === 'failed' ? ' failed' : ''}`} onClick={() => void copyReply()} aria-label={buttonLabel} title={buttonLabel}>{copyState === 'copied' ? <Check size={13} /> : <Copy size={13} />}<span>{buttonLabel}</span></button></div>}</div></div>
}, (previous, next) => previous.project === next.project && previous.agent === next.agent && previous.message.agent === next.message.agent && previous.language === next.language && previous.message.id === next.message.id && previous.message.tokenUsage === next.message.tokenUsage && previous.message.delivery === next.message.delivery && previous.message.role === next.message.role && previous.message.text === next.message.text && previous.message.createdAt === next.message.createdAt)

function TurnUsage({ usage, language }: { usage: TokenUsage; language: 'en' | 'zh' }) {
  const number = (value: number) => value.toLocaleString(language === 'zh' ? 'zh-CN' : 'en-US')
  const detail = language === 'zh'
    ? `输入 ${number(usage.inputTokens)}（缓存 ${number(usage.cachedInputTokens)}）· 输出 ${number(usage.outputTokens)}`
    : `${number(usage.inputTokens)} input (${number(usage.cachedInputTokens)} cached) · ${number(usage.outputTokens)} output`
  return <span className="turn-usage" title={detail}>{language === 'zh' ? `本轮 ${number(usage.totalTokens)} tokens` : `${number(usage.totalTokens)} tokens this turn`}<span className="turn-usage-detail"> · {detail}</span></span>
}

const ChatTranscript = memo(function ChatTranscript({ messages, agent, language, project, hasOlder, loadingOlder, onLoadOlder }: { project: FileProject; messages: TranscriptMessage[]; agent: AgentName; language: 'en' | 'zh'; hasOlder: boolean; loadingOlder: boolean; onLoadOlder: () => void }) {
  const transcriptRef = useRef<HTMLDivElement>(null)
  const followLatest = useRef(true)
  const preserveScroll = useRef<{ height: number; top: number } | null>(null)
  const loadRequested = useRef(false)
  const latestMessage = messages.at(-1)

  useLayoutEffect(() => {
    const transcript = transcriptRef.current
    if (latestMessage?.delivery === 'sending') {
      followLatest.current = true
      preserveScroll.current = null
    }
    if (transcript && preserveScroll.current) {
      transcript.scrollTop = preserveScroll.current.top + transcript.scrollHeight - preserveScroll.current.height
      preserveScroll.current = null
      return
    }
    if (transcript && followLatest.current) transcript.scrollTop = transcript.scrollHeight
  }, [messages.length, latestMessage?.id, latestMessage?.delivery, latestMessage?.role, latestMessage?.text, latestMessage?.createdAt])

  const chatMessages = messages.filter(message => !isExecutionLog(message))
  const hasMessages = chatMessages.length > 0
  useLayoutEffect(() => {
    const transcript = transcriptRef.current
    if (!transcript) return
    const observer = new ResizeObserver(() => {
      if (followLatest.current && !preserveScroll.current) transcript.scrollTop = transcript.scrollHeight
    })
    observer.observe(transcript)
    return () => observer.disconnect()
  }, [hasMessages])

  if (!hasMessages && !hasOlder) return null
  return <div className="chat-transcript" ref={transcriptRef} onScroll={event => {
    const element = event.currentTarget
    followLatest.current = element.scrollHeight - element.scrollTop - element.clientHeight < 28
    if (element.scrollTop < 42 && hasOlder && !loadingOlder && !loadRequested.current) {
      loadRequested.current = true
      preserveScroll.current = { height: element.scrollHeight, top: element.scrollTop }
      onLoadOlder()
    }
    if (element.scrollTop > 80) loadRequested.current = false
  }}>{hasOlder && !loadingOlder && <button className="secondary-btn" onClick={onLoadOlder}>{language === 'zh' ? '加载更早的消息' : 'Load earlier messages'}</button>}{loadingOlder && <div className="history-loading-indicator">{language === 'zh' ? '正在加载更早的消息…' : 'Loading earlier messages…'}</div>}{chatMessages.map((message, index) => <ChatMessage key={message.id ?? `${message.role}-${index}`} message={message} agent={agent} language={language} project={project} />)}</div>
})

function ProjectInstructionPreview({ taskId, file, refreshKey, language }: {
  taskId: string; file: ProjectInstructionFile; refreshKey: number; language: 'en' | 'zh'
}) {
  const { path, version } = file
  const zh = language === 'zh'
  const [open, setOpen] = useState(false)
  const [content, setContent] = useState<ProjectInstructionContent | 'unavailable' | null>(null)
  useEffect(() => {
    setContent(null)
    if (!open) return
    const controller = new AbortController()
    void getTaskProjectInstructionContent(taskId, path, controller.signal).then(result => {
      if (!controller.signal.aborted) setContent(result)
    }, () => {
      if (!controller.signal.aborted) setContent('unavailable')
    })
    return () => controller.abort()
  }, [open, taskId, path, version, refreshKey])

  const preview = content === 'unavailable' ? null : content
  const previewVersion = preview?.version ?? version
  return <details className="project-instruction-preview" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><code title={previewVersion}>{path} · {previewVersion.slice(0, 8)}</code></summary>
    {open && !content && <p role="status">{zh ? '正在读取文件…' : 'Reading the file…'}</p>}
    {open && content === 'unavailable' && <p role="status">{zh ? '无法读取当前文件' : 'Could not read the current file'}</p>}
    {open && preview?.text === '' && <p>{zh ? '文件为空' : 'The file is empty'}</p>}
    {open && preview?.text && <pre tabIndex={0} aria-label={path}>{preview.text}</pre>}
  </details>
}

function ProjectInstructions({ taskId, status, busy, refreshKey, refreshing, refreshFailed, onRefresh, language }: {
  taskId: string; status: ProjectInstructionStatus; busy: boolean; refreshKey: number
  refreshing: boolean; refreshFailed: boolean; onRefresh: () => void; language: 'en' | 'zh'
}) {
  const zh = language === 'zh'
  const [requestingReload, setRequestingReload] = useState(false)
  const [reloadFailed, setReloadFailed] = useState(false)
  const reload = async () => {
    setRequestingReload(true)
    setReloadFailed(false)
    try {
      await requestTaskProjectInstructionReload(taskId)
      onRefresh()
    } catch {
      setReloadFailed(true)
    } finally {
      setRequestingReload(false)
    }
  }
  const summaries = {
    unchanged: zh ? '与会话开始时一致' : 'Unchanged since session start',
    changed: zh ? '会话开始后规则有变化' : 'Changed since session start',
    unrecorded: zh ? '会话开始时未记录版本' : 'Session start version unavailable',
    unavailable: zh ? '部分规则文件无法读取' : 'Some rules could not be read',
  }
  const noFiles = <span>{zh ? '未发现规则文件' : 'No instruction files found'}</span>
  return <details className={`project-instructions ${status.comparison}`}>
    <summary>{zh ? '项目规则' : 'Project instructions'} · {status.loaded
      ? (zh ? `已确认加载 ${status.loaded.files.length} 项` : `${status.loaded.files.length} confirmed loaded`)
      : (zh ? '尚无加载证据' : 'No load evidence yet')} · {summaries[status.comparison]}</summary>
    <div className="project-instruction-actions">
      <button className="secondary-btn" disabled={refreshing} onClick={onRefresh}>
        {zh ? '刷新文件' : 'Refresh files'}
      </button>
      <button className="secondary-btn" disabled={busy || !status.canReload || status.reloadPending || refreshing || requestingReload} onClick={() => void reload()}>
        {zh ? '让 Agent 重载规则' : 'Reload Agent rules'}
      </button>
      {refreshing && <span role="status">{zh ? '正在刷新…' : 'Refreshing…'}</span>}
      {status.reloadPending && <span role="status">{zh ? '下一条消息会在新会话中读取规则' : 'The next message will load rules in a new session'}</span>}
      {refreshFailed && <span role="status">{zh ? '无法刷新文件' : 'Could not refresh the files'}</span>}
      {reloadFailed && <span role="status">{zh ? '无法安排重载，请等当前轮结束后重试' : 'Could not schedule the reload. Retry after the current turn.'}</span>}
    </div>
    {status.loaded && <div>
      <span>{status.loaded.source === 'codex-transcript'
        ? (zh ? 'Codex 会话启动记录' : 'Codex session startup record')
        : (zh ? 'Claude 文件加载事件' : 'Claude instruction load events')}</span>
      {status.loaded.files.map(file => <code key={file.path} title={file.version}>{file.path}{file.version && ` · ${file.version.slice(0, 8)}`}</code>)}
    </div>}
    <div><span>{zh ? '项目文件当前版本' : 'Current repository versions'}</span>{status.current.length
      ? status.current.map(file => <ProjectInstructionPreview key={file.path} taskId={taskId} file={file} refreshKey={refreshKey} language={language} />)
      : noFiles}</div>
    {status.comparison === 'changed' && status.sessionStart && <div>
      <span>{zh ? '会话开始时' : 'At session start'}</span>
      {status.sessionStart.length ? status.sessionStart.map(file => <code key={file.path} title={file.version}>{file.path} · {file.version.slice(0, 8)}</code>) : noFiles}
    </div>}
  </details>
}

const RateLimitStatus = memo(function RateLimitStatus({ rateLimit, agent, language }: { rateLimit: RateLimits; agent: AgentName; language: 'en' | 'zh' }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const ticker = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(ticker)
  }, [])
  const formatCountdown = (resetsAt: number) => {
    const seconds = Math.max(0, resetsAt * 1_000 - now) / 1_000
    const days = Math.floor(seconds / 86_400)
    const hours = Math.floor(seconds % 86_400 / 3_600)
    const minutes = Math.floor(seconds % 3_600 / 60)
    if (days) return `${days}d ${hours}h`
    return `${hours}h ${String(minutes).padStart(2, '0')}m`
  }
  const renderWindow = (label: string, window: RateLimitWindow) => {
    const remaining = Math.round(Math.max(0, 100 - window.usedPercent))
    const resetAt = window.resetsAt ? `Resets at ${new Date(window.resetsAt * 1_000).toLocaleString()}.` : 'The window starts with the next request.'
    return <span className="quota-window" key={label} title={`${agent} ${label} quota: ${window.usedPercent}% used, ${remaining}% remaining. ${resetAt}`}>
      <span className="quota-window-label">{label}</span><strong>{remaining}%</strong><span className="quota-window-remaining">{language === 'zh' ? '剩余' : 'left'}</span>
      <i className="quota-bar"><b style={{ width: `${Math.min(100, Math.max(0, window.usedPercent))}%` }} /></i>
      <small>{window.resetsAt ? `↻ ${formatCountdown(window.resetsAt)}` : language === 'zh' ? '未开始' : 'not started'}</small>
    </span>
  }
  return <div className="topbar-token"><span className="quota-agent">{agent}</span>{renderWindow('5h', rateLimit.primary)}{rateLimit.secondary && renderWindow('7d', rateLimit.secondary)}</div>
})

function appendLiveEvent(current: TranscriptMessage[], incoming: TranscriptMessage): TranscriptMessage[] {
  if (incoming.role === 'user') return insertUserEvent(current, incoming)
  const existingIndex = incoming.id ? current.findIndex(item => item.id === incoming.id) : -1
  if (existingIndex >= 0) {
    const updated = [...current]
    updated[existingIndex] = incoming
    return updated
  }
  const deltaIndex = isStreamingDelta(incoming.method) && incoming.itemId
    ? current.findIndex(item => item.taskId === incoming.taskId && item.method === incoming.method && item.itemId === incoming.itemId)
    : -1
  if (deltaIndex >= 0) {
    const updated = [...current]
    const previous = updated[deltaIndex]
    updated[deltaIndex] = { ...previous, text: previous.text + incoming.text, createdAt: incoming.createdAt, eventType: incoming.eventType, logType: incoming.logType, progressState: incoming.progressState }
    return updated
  }
  const previous = current.at(-1)
  if (previous && isStreamingDelta(incoming.method) && previous.taskId === incoming.taskId && previous.method === incoming.method && previous.itemId === incoming.itemId) {
    return [...current.slice(0, -1), { ...previous, text: previous.text + incoming.text }]
  }
  return [...current, incoming]
}

type ComposerActions = {
  sendMessage: (message: string) => Promise<boolean>
  changeTaskModel: (model: string) => void
  switchAgent: (agent: AgentName) => void
  switchAccount: (accountId: string) => void
}

type TaskControlProps = {
  actions: { current: ComposerActions }
  agent: AgentName
  language: 'en' | 'zh'
  models: CodexModel[]
  model: string
  modelDisabled: boolean
  agentSwitchDisabled: boolean
  accounts: AgentAccount[]
  accountId?: string
  effortOptions: NonNullable<CodexModel['supportedReasoningEfforts']>
  effort: string
  effortDisabled: boolean
  onEffortChange: (effort: string) => void
}

const TaskControlRow = memo(function TaskControlRow({ actions, agent, language, models, model, modelDisabled, agentSwitchDisabled, accounts, accountId, effortOptions, effort, effortDisabled, onEffortChange, className }: TaskControlProps & { className: string }) {
  return <div className={className}><div className="composer-model-row"><div className="agent-switch" role="group" aria-label={language === 'zh' ? '切换 Agent' : 'Switch agent'}>{(['Codex', 'Claude'] as const).map(option => <button key={option} type="button" className={option === agent ? 'active' : ''} aria-pressed={option === agent} disabled={agentSwitchDisabled || option === agent} title={language === 'zh' ? `下一轮由 ${option} 接手，会自动交接进度` : `${option} takes over from the next turn with a handoff`} onClick={() => actions.current.switchAgent(option)}>{option}</button>)}</div><div className="composer-account"><label>{language === 'zh' ? '账号' : 'Account'}</label><select className="model-select" aria-label={language === 'zh' ? '账号' : 'Account'} value={accountId ?? ''} disabled={agentSwitchDisabled} onChange={event => actions.current.switchAccount(event.target.value)}>{accounts.filter(account => account.agent === agent).map(account => <option key={account.id} value={account.id}>{account.name}</option>)}</select></div><div className="composer-settings"><label className="composer-setting"><span>{language === 'zh' ? '模型' : 'Model'}</span><select className="model-select" aria-label={language === 'zh' ? '模型' : 'Model'} value={model} disabled={modelDisabled} onChange={event => actions.current.changeTaskModel(event.target.value)} title={modelDisabled ? 'Model changes apply to the next turn' : 'Choose a model for the next turn'}>{models.map(item => <option key={item.model} value={item.model}>{item.displayName || item.model}</option>)}</select></label>{effortOptions.length > 0 && <label className="composer-setting"><span>{language === 'zh' ? '推理强度' : 'Reasoning level'}</span><select className="model-select" aria-label={language === 'zh' ? '推理强度' : 'Reasoning level'} value={effort} disabled={effortDisabled} onChange={event => onEffortChange(event.target.value)} title={effortDisabled ? (language === 'zh' ? '当前轮次已使用所选强度' : 'The current turn is already using its selected level') : (language === 'zh' ? '为下一轮选择推理强度' : 'Choose a reasoning level for the next turn')}>{effortOptions.map(option => <option key={option.reasoningEffort} value={option.reasoningEffort}>{option.reasoningEffort}</option>)}</select></label>}</div></div></div>
})

function ExpandableInput({ zh, expanded, onExpand, ...props }: React.ComponentPropsWithoutRef<'textarea'> & {
  zh: boolean
  expanded: boolean
  onExpand: (expanded: boolean) => void
}) {
  const input = useRef<HTMLTextAreaElement>(null)
  const label = expanded ? (zh ? '收起输入框' : 'Collapse input') : (zh ? '放大输入框' : 'Expand input')
  return <div className={expanded ? 'expandable-input expanded' : 'expandable-input'} onKeyDown={event => {
    if (expanded && event.key === 'Escape' && !event.nativeEvent.isComposing) {
      event.stopPropagation()
      onExpand(false)
      input.current?.focus()
    }
  }}>
    <textarea {...props} ref={input} />
    <button type="button" className="input-size-toggle" aria-label={label} title={label} aria-expanded={expanded}
      onMouseDown={event => event.preventDefault()}
      onClick={() => {
        onExpand(!expanded)
        input.current?.focus()
      }}>
      {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
    </button>
  </div>
}

function TaskDescription({ zh, label, ...props }: React.ComponentPropsWithoutRef<'textarea'> & { zh: boolean; label: string }) {
  const [expanded, setExpanded] = useState(false)
  return <div className="task-description">
    <label htmlFor="new-task-description">{label}</label>
    <ExpandableInput {...props} id="new-task-description" zh={zh} expanded={expanded} onExpand={setExpanded} />
  </div>
}

const TaskComposer = memo(function TaskComposer({
  actions,
  agent,
  disabled,
  quotaBlocked,
  quotaModel,
  language,
  sendHint,
  taskId,
  ...controls
}: TaskControlProps & {
  disabled: boolean
  quotaBlocked: boolean
  quotaModel: string
  sendHint: string
  taskId: string
}) {
  const [expandedTask, setExpandedTask] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Map<string, string>>(() => new Map())
  const draft = drafts.get(taskId) ?? ''
  const setDraft = (value: string) => setDrafts(previous => {
    const next = new Map(previous)
    if (value) next.set(taskId, value)
    else next.delete(taskId)
    return next
  })
  const submit = () => {
    if (!draft.trim() || disabled) return
    void actions.current.sendMessage(draft).then(accepted => {
      if (accepted) return
      // Restore a rejected draft to its own task, keeping any newer typing.
      setDrafts(previous => {
        const next = new Map(previous)
        const newer = next.get(taskId)
        next.set(taskId, newer ? draft + '\n' + newer : draft)
        return next
      })
    })
    setExpandedTask(null)
    setDraft('')
  }

  const zh = language === 'zh'
  const controlProps = { ...controls, actions, agent, language }
  const modelName = controls.models.find(item => item.model === controls.model)?.displayName || controls.model
  return <div className="composer">
    <ExpandableInput zh={zh} expanded={expandedTask === taskId} onExpand={open => setExpandedTask(open ? taskId : null)}
      aria-label={zh ? '消息' : 'Message'} disabled={disabled} placeholder={quotaBlocked ? (zh ? `${quotaModel} 额度已用完，请切换到 Luna 或等待额度重置` : `${quotaModel} quota exhausted. Switch to Luna or wait for the quota reset.`) : disabled ? (zh ? '请先处理上方审批请求' : 'Respond to the approval request above first') : zh ? `给 ${agent} 发送消息…` : `Ask ${agent} anything...`} value={draft} onChange={event => setDraft(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submit() } }} />
    <div className="composer-tools">
      <TaskControlRow {...controlProps} className="desktop-options" />
      <details className="mobile-task-controls">
        <summary>{[agent, modelName, controls.effort].filter(Boolean).join(' · ')}</summary>
        <TaskControlRow {...controlProps} className="mobile-task-options" />
      </details>
      <button className="send-btn" onClick={submit} disabled={disabled || !draft.trim()} aria-label={zh ? '发送消息' : 'Send message'}><ArrowUp size={19} /></button>
    </div>
    <span className="composer-hint">{quotaBlocked ? (zh ? '额度重置后才能发送' : 'Sending resumes when quota resets') : sendHint}</span></div>
})

let completionAudioContext: AudioContext | undefined

function ApprovalCard({ approval, agent, language, onRespond }: { approval: PendingApproval; agent: AgentName; language: 'en' | 'zh'; onRespond: (response: Record<string, unknown>) => void }) {
  const [values, setValues] = useState<Record<string, unknown>>({})
  const required = Array.isArray(approval.requestedSchema?.required) ? approval.requestedSchema.required.filter((key): key is string => typeof key === 'string') : []
  const properties = approval.requestedSchema?.properties && typeof approval.requestedSchema.properties === 'object' ? approval.requestedSchema.properties as Record<string, Record<string, unknown>> : {}
  const title = approval.kind === 'command' ? (language === 'zh' ? `${agent} 请求运行命令` : `${agent} requests command execution`) : approval.kind === 'file_change' ? (language === 'zh' ? `${agent} 请求应用文件修改` : `${agent} requests file changes`) : approval.kind === 'permissions' ? (language === 'zh' ? `${agent} 请求额外权限` : `${agent} requests additional permissions`) : approval.kind === 'user_input' ? (language === 'zh' ? `${agent} 需要你的回答` : `${agent} needs your input`) : approval.kind === 'mcp_url' ? (language === 'zh' ? 'MCP 服务请求打开外部页面' : 'MCP server requests an external page') : (language === 'zh' ? 'MCP 服务请求填写表单' : 'MCP server requests form input')
  const inputText = language === 'zh' ? '提交回答' : 'Submit answers'
  const submitUserInput = () => onRespond({ answers: Object.fromEntries((approval.questions ?? []).map(question => { const selected = Array.isArray(values[question.id]) ? values[question.id] as string[] : values[question.id] === undefined || values[question.id] === '' ? [] : [String(values[question.id])]; const other = values[`${question.id}__other`]; return [question.id, { answers: typeof other === 'string' && other.trim() ? [...selected, other] : selected }] })) })
  const submitForm = () => onRespond({ action: 'accept', content: Object.fromEntries(Object.entries(values).filter(([, value]) => value !== '').map(([key, value]) => { const property = properties[key]; const converted = property?.type === 'number' || property?.type === 'integer' ? Number(value) : value; return [key, converted] })), _meta: null })
  const controlsReady = approval.kind === 'user_input' ? (approval.questions ?? []).length > 0 : approval.canApprove
  return <section className="approval-card"><div className="approval-heading"><strong>{title}</strong><span>{language === 'zh' ? '等待你的确认' : 'Your confirmation is required'}</span></div>{approval.serverName && <p className="approval-reason">{approval.serverName}</p>}{(approval.reason || approval.message) && <p className="approval-reason">{approval.reason || approval.message}</p>}{approval.command && <><span className="approval-label">{language === 'zh' ? '命令' : 'Command'}</span><pre>{approval.command}</pre></>}{approval.cwd && <p className="approval-cwd">{language === 'zh' ? '工作目录：' : 'Working directory: '}{approval.cwd}</p>}{approval.networkContext && <details><summary>{language === 'zh' ? '网络访问详情' : 'Network access details'}</summary><pre>{JSON.stringify(approval.networkContext, null, 2)}</pre></details>}{approval.changes?.map(change => <details className="approval-change" key={change.path} open><summary>{change.kind} · {change.path}</summary><pre>{change.diff}</pre></details>)}{approval.permissions && <details open><summary>{language === 'zh' ? '请求的权限（仅本轮）' : 'Requested permissions (this turn only)'}</summary><pre>{JSON.stringify(approval.permissions, null, 2)}</pre></details>}
    {approval.kind === 'mcp_form' && Object.entries(properties).map(([key, property]) => <label className="approval-field" key={key}>{String(property.title || key)}{property.description ? <small>{String(property.description)}</small> : null}{Array.isArray(property.enum) ? <select value={String(values[key] ?? '')} onChange={event => setValues(current => ({ ...current, [key]: event.target.value }))}><option value="">{language === 'zh' ? '请选择' : 'Choose…'}</option>{property.enum.map(option => <option key={String(option)} value={String(option)}>{String(option)}</option>)}</select> : property.type === 'boolean' ? <input type="checkbox" checked={Boolean(values[key])} onChange={event => setValues(current => ({ ...current, [key]: event.target.checked }))} /> : property.type === 'string' ? <textarea rows={property.format === 'textarea' || property.multiline === true ? 5 : 3} value={String(values[key] ?? '')} required={required.includes(key)} onChange={event => setValues(current => ({ ...current, [key]: event.target.value }))} /> : <input type={property.type === 'number' || property.type === 'integer' ? 'number' : 'text'} value={String(values[key] ?? '')} required={required.includes(key)} onChange={event => setValues(current => ({ ...current, [key]: event.target.value }))} />}</label>)}
    {approval.kind === 'user_input' && approval.questions?.map(question => <fieldset className="approval-field" key={question.id}><legend>{question.header}</legend><p>{question.question}</p>{question.options?.map(option => <label key={option.label}><input type="checkbox" checked={(Array.isArray(values[question.id]) ? values[question.id] as string[] : []).includes(option.label)} onChange={event => setValues(current => { const selected = Array.isArray(current[question.id]) ? current[question.id] as string[] : []; return { ...current, [question.id]: event.target.checked ? [...selected, option.label] : selected.filter(item => item !== option.label) } })} /> {option.label}{option.description && <small>{option.description}</small>}</label>)}{(!question.options?.length || question.isOther) && <input type={question.isSecret ? 'password' : 'text'} autoComplete={question.isSecret ? 'off' : undefined} placeholder={language === 'zh' ? '输入回答' : 'Type an answer'} value={typeof values[`${question.id}__other`] === 'string' ? values[`${question.id}__other`] as string : ''} onChange={event => setValues(current => ({ ...current, [`${question.id}__other`]: event.target.value }))} />}</fieldset>)}
    {approval.kind === 'mcp_url' && <><p className="approval-warning">{language === 'zh' ? 'Relay 不会自动打开该链接。请检查域名，仅在你主动完成外部操作后确认。' : 'Relay will not open this link automatically. Check the domain and confirm only after you have completed the external action yourself.'}</p><code className="approval-url">{approval.url}</code></>}
    {approval.kind === 'file_change' && !approval.canApprove && <p className="approval-warning">{language === 'zh' ? `未收到可检查的差异预览。为避免盲目应用修改，Relay 暂不允许批准；请拒绝后在 ${agent} 中检查。` : `No reviewable diff was received. Relay will not allow blind approval; deny this request and inspect it in ${agent}.`}</p>}{approval.kind === 'mcp_form' && !approval.canApprove && <p className="approval-warning">{language === 'zh' ? '此表单包含 Relay 暂不支持的字段类型，因此只能拒绝。' : 'This form contains field types Relay cannot safely render; it can only be declined.'}</p>}
    <div className="approval-actions">{controlsReady && (approval.kind === 'user_input' ? <button className="primary-btn" onClick={submitUserInput}>{inputText}</button> : approval.kind === 'mcp_form' ? <button className="primary-btn" disabled={required.some(key => values[key] === undefined || values[key] === '')} onClick={submitForm}>{inputText}</button> : <button className="primary-btn" onClick={() => approval.kind === 'mcp_url' ? onRespond({ action: 'accept' }) : onRespond({ decision: 'accept' })}>{approval.kind === 'permissions' ? (language === 'zh' ? '仅本轮授予' : 'Grant for this turn') : approval.kind === 'mcp_url' ? (language === 'zh' ? '我已完成，继续' : 'I completed it, continue') : (language === 'zh' ? '批准一次' : 'Allow once')}</button>)}<button className="secondary-btn" onClick={() => onRespond(approval.kind === 'mcp_form' || approval.kind === 'mcp_url' ? { action: 'decline' } : approval.kind === 'user_input' ? { answers: Object.fromEntries((approval.questions ?? []).map(question => [question.id, { answers: [] }])) } : { decision: 'decline' })}>{language === 'zh' ? '拒绝' : 'Deny'}</button></div></section>
}

function App() {
  const [tasks, setTasks] = useState<Task[]>([])
  // Keep selection and composer actions on the original indices during live reordering.
  const recentIndices = useMemo(() => tasks.map((_, i) => i).sort((a, b) => byRecentMessage(tasks[a], tasks[b])), [tasks])
  const [loading, setLoading] = useState(true)
  const [activeTask, setActiveTask] = useState(0)
  const [terminalProjectId, setTerminalProjectId] = useState<string>()
  const [taskMaximized, setTaskMaximized] = useState(false)
  const [executionLogsCollapsed, setExecutionLogsCollapsed] = useState(true)
  const collapseExecutionLogs = useCallback(() => setExecutionLogsCollapsed(true), [])
  const [executionLogWidth, setExecutionLogWidth] = useState(() => {
    const savedWidth = Number(localStorage.getItem('relay-execution-log-width'))
    return Number.isFinite(savedWidth) && savedWidth >= 220 ? Math.min(savedWidth, Math.max(220, window.innerWidth / 2)) : 360
  })
  const executionWorkspaceRef = useRef<HTMLDivElement>(null)
  const executionLogSidebarRef = useRef<HTMLElement>(null)
  const resizingExecutionLogs = useRef(false)
  const executionLogResizeFrame = useRef<number | null>(null)
  const pendingExecutionLogWidth = useRef(executionLogWidth)
  const [sidebarOpen, setSidebarOpen] = useState(() => window.innerWidth > 650)
  const maximizeLayoutBefore = useRef<{ sidebarOpen: boolean; executionLogsCollapsed: boolean } | null>(null)
  const leaveTaskMaximized = useCallback(() => {
    setTaskMaximized(false)
    const previous = maximizeLayoutBefore.current
    if (!previous) return
    setSidebarOpen(previous.sidebarOpen)
    setExecutionLogsCollapsed(previous.executionLogsCollapsed)
    maximizeLayoutBefore.current = null
  }, [])
  const toggleTaskMaximized = useCallback(() => {
    if (taskMaximized) {
      leaveTaskMaximized()
      return
    }
    maximizeLayoutBefore.current = { sidebarOpen, executionLogsCollapsed }
    setSidebarOpen(false)
    setExecutionLogsCollapsed(true)
    setTaskMaximized(true)
  }, [executionLogsCollapsed, leaveTaskMaximized, sidebarOpen, taskMaximized])
  const [projectsExpanded, setProjectsExpanded] = useState(true)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const settingsMenuRef = useRef<HTMLDivElement>(null)
  const [readingSize, setReadingSize] = useState<'small' | 'medium' | 'large'>(() => (localStorage.getItem('relay-reading-size') as 'small' | 'medium' | 'large') || 'medium')
  const [language, setLanguage] = useState<'en' | 'zh'>(() => (localStorage.getItem('relay-language') as 'en' | 'zh') || (navigator.language.startsWith('zh') ? 'zh' : 'en'))
  const [completionSoundEnabled, setCompletionSoundEnabled] = useState(() => localStorage.getItem('relay-completion-sound') !== 'false')
  const [quotaResetSoundEnabled, setQuotaResetSoundEnabled] = useState(() => localStorage.getItem('relay-quota-reset-sound') !== 'false')
  const [completionSoundVolume, setCompletionSoundVolume] = useState(() => Math.max(0, Math.min(100, Number(localStorage.getItem('relay-completion-volume') ?? '70'))))
  const [completionSound, setCompletionSound] = useState<CompletionSound>(() => {
    const stored = localStorage.getItem('relay-completion-sound-style')
    return stored === 'bell' || stored === 'digital' ? stored : 'chime'
  })
  const [autoApproveConfirmations, setAutoApproveConfirmations] = useState(false)
  const [autoAcceptDefaultMcpForms, setAutoAcceptDefaultMcpForms] = useState(false)
  const [deepseekStatus, setDeepseekStatus] = useState<DeepSeekStatus>({ configured: false, source: null, keyHint: null })
  const [deepseekKeyDraft, setDeepseekKeyDraft] = useState('')
  const [localModelStatus, setLocalModelStatus] = useState<LocalModelStatus>({ configured: false, name: null, baseUrl: null, model: null, keyHint: null, contextWindow: null, autoCompactTokenLimit: null })
  const [localRegressionEnabled, setLocalRegressionEnabled] = useState(false)
  const [deepseekSaving, setDeepseekSaving] = useState(false)
  const [proxyStatus, setProxyStatus] = useState<ProxyStatus>({ url: null, systemProxy: null })
  const [proxyDraft, setProxyDraft] = useState('')
  const [claudeContextWindow, setClaudeContextWindow] = useState<number | null>(null)
  const [claudeAutoCompactPercent, setClaudeAutoCompactPercent] = useState<number | null>(null)
  const [checkpointsEnabled, setCheckpointsEnabled] = useState(false)
  const [modelsReloadKey, setModelsReloadKey] = useState(0)
  const completionSoundSettings = useRef({ enabled: completionSoundEnabled, quotaResetEnabled: quotaResetSoundEnabled, volume: completionSoundVolume, sound: completionSound })
  completionSoundSettings.current = { enabled: completionSoundEnabled, quotaResetEnabled: quotaResetSoundEnabled, volume: completionSoundVolume, sound: completionSound }
  const [localProject, setLocalProject] = useState<{ id: string; name: string; path: string; branch: string; clean: boolean } | null>(null)
  const [machineName, setMachineName] = useState('Relay Agent')
  const [workspaceProjects, setWorkspaceProjects] = useState<Array<{ id: string; name: string; path: string; branch: string; clean: boolean }>>([])
  const taskPicker = useRef<HTMLDialogElement>(null)
  const [taskSearchOpen, setTaskSearchOpen] = useState(false)
  useEffect(() => {
    if (taskSearchOpen) taskPicker.current?.showModal()
  }, [taskSearchOpen])
  const [taskQuery, setTaskQuery] = useState('')
  const [projectPickerOpen, setProjectPickerOpen] = useState(false)
  const [directory, setDirectory] = useState<{ path: string; parent: string | null; items: Array<{ name: string; path: string; isGit: boolean }> } | null>(null)
  const [projectPickerError, setProjectPickerError] = useState('')
  const [rateLimit, setRateLimit] = useState<RateLimits | null>(null)
  const [claudeRateLimit, setClaudeRateLimit] = useState<RateLimits | null>(null)
  const [rateLimitsByLimitId, setRateLimitsByLimitId] = useState<Record<string, RateLimits>>({})
  // 'pending' means another load was requested mid-flight and must rerun, so a
  // reset-triggered refresh is not swallowed by an in-flight pre-reset poll.
  const codexRateLimitLoading = useRef<false | 'running' | 'pending'>(false)
  const claudeRateLimitLoading = useRef<false | 'running' | 'pending'>(false)
  const composerActionsRef = useRef<ComposerActions>({ sendMessage: async () => false, changeTaskModel: () => {}, switchAgent: () => {}, switchAccount: () => {} })
  const [sent, setSent] = useState(false)
  const [newTaskOpen, setNewTaskOpen] = useState(false)
  const [newTaskTitle, setNewTaskTitle] = useState('')
  const [newTaskAgent, setNewTaskAgent] = useState<AgentName>('Codex')
  const [agentAccounts, setAgentAccounts] = useState<AgentAccount[]>([])
  const [newTaskAccountId, setNewTaskAccountId] = useState(() => localStorage.getItem('relay-codex-account') ?? 'codex-default')
  const [models, setModels] = useState<CodexModel[]>([])
  const [selectedModel, setSelectedModel] = useState(() => localStorage.getItem('relay-codex-model') || '')
  const [selectedEffort, setSelectedEffort] = useState(() => localStorage.getItem('relay-codex-effort') || '')
  // Claude keeps its own selection so switching tasks never mixes model ids across agents.
  const [claudeModels, setClaudeModels] = useState<CodexModel[]>([])
  const [selectedClaudeModel, setSelectedClaudeModel] = useState(() => localStorage.getItem('relay-claude-model') || '')
  const [selectedClaudeEffort, setSelectedClaudeEffort] = useState(() => localStorage.getItem('relay-claude-effort') || '')
  const selectedModelRef = useRef(selectedModel)
  const selectedEffortRef = useRef(selectedEffort)
  const modelsLoaded = useRef(false)
  const modelsRefreshAt = useRef<number | null>(null)
  const [notice, setNotice] = useState('')
  const [noticeAction, setNoticeAction] = useState<{ label: string; run: () => void } | null>(null)
  const noticeTimeout = useRef<number | undefined>(undefined)
  const [recoverTasksOpen, setRecoverTasksOpen] = useState(false)
  const [recoverableTasks, setRecoverableTasks] = useState<Array<{ id: string; title: string; lastActivityAt: string; deletedAt: string }>>([])
  const [recoverTasksLoading, setRecoverTasksLoading] = useState(false)
  const [liveEvents, setLiveEvents] = useState<TranscriptMessage[]>([])
  const [outbox, setOutbox] = useState<TranscriptMessage[]>([])
  const pendingLiveEvents = useRef<TranscriptMessage[]>([])
  const liveEventFrame = useRef<number | null>(null)
  const flushLiveEvents = () => {
    liveEventFrame.current = null
    const batch = pendingLiveEvents.current.splice(0)
    if (batch.length) setLiveEvents(current => batch.reduce(appendLiveEvent, current))
  }
  const lastReply = useRef<{ taskId: string; second: number } | null>(null)
  const queueLiveEvent = (event: TranscriptMessage) => {
    // Account for replies in background tasks without loading their transcripts.
    // Avoid sorting the project again for every token of a streaming reply.
    const time = isExecutionLog(event) ? undefined : messageTime(event.createdAt)
    if (event.taskId && time != null) {
      const second = Math.floor(time / 1000)
      if (event.role === 'user' || lastReply.current?.taskId !== event.taskId || lastReply.current.second !== second) {
        lastReply.current = event.role === 'user' ? null : { taskId: event.taskId, second }
        setTasks(current => {
          const index = current.findIndex(task => task.id === event.taskId)
          if (index < 0 || (current[index].lastMessageAt ?? -Infinity) >= time) return current
          const updated = [...current]
          updated[index] = { ...current[index], lastMessageAt: time }
          return updated
        })
      }
    }
    const receipt = event.role === 'user' && event.clientMessageId
    if (receipt) setOutbox(current => current.filter(item => item.taskId !== event.taskId || item.id !== receipt))
    if (event.taskId !== tasksRef.current[activeTaskRef.current]?.id) return
    pendingLiveEvents.current.push(event)
    if (event.role === 'user') {
      // Flush any earlier deltas first, even when the tab is throttled.
      if (liveEventFrame.current !== null) window.cancelAnimationFrame(liveEventFrame.current)
      flushLiveEvents()
    } else if (liveEventFrame.current === null) {
      liveEventFrame.current = window.requestAnimationFrame(flushLiveEvents)
    }
  }
  const [sessionHistory, setSessionHistory] = useState<Array<{ role: 'user' | 'assistant'; text: string }>>([])
  const [projectInstructions, setProjectInstructions] = useState<{ taskId: string; status: ProjectInstructionStatus; refreshKey: number; refreshFailed: boolean } | null>(null)
  const [instructionRefreshKey, setInstructionRefreshKey] = useState(0)
  const [visibleChatCount, setVisibleChatCount] = useState(CHAT_HISTORY_PAGE_SIZE)
  const [eventCursor, setEventCursor] = useState<number | null>(null)
  const [historyCursor, setHistoryCursor] = useState<string | null>(null)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [activeView, setActiveView] = useState<'projects' | 'overview' | 'memory' | 'images' | 'agents'>('projects')
  const [memoryReloadKey, setMemoryReloadKey] = useState(0)
  const [environment, setEnvironment] = useState<{ tools: EnvironmentItem[]; requirements: EnvironmentItem[] } | null>(null)
  const [environmentLoading, setEnvironmentLoading] = useState(false)
  const [environmentError, setEnvironmentError] = useState('')
  const activeProjectIdRef = useRef(localProject?.id)
  activeProjectIdRef.current = localProject?.id
  const tasksRef = useRef(tasks)
  const activeTaskRef = useRef(activeTask)
  const transcriptLoadRequest = useRef(0)
  const transcriptTaskId = useRef<string | undefined>(undefined)
  const contextVersion = useRef(0)
  tasksRef.current = tasks
  activeTaskRef.current = activeTask
  selectedModelRef.current = selectedModel
  selectedEffortRef.current = selectedEffort

  useEffect(() => {
    if (!settingsOpen) return
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (event.target instanceof Node && !settingsMenuRef.current?.contains(event.target)) setSettingsOpen(false)
    }
    document.addEventListener('pointerdown', closeOnOutsideClick)
    return () => document.removeEventListener('pointerdown', closeOnOutsideClick)
  }, [settingsOpen])

  useEffect(() => {
    if (!taskMaximized) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !taskPicker.current?.open && !(event.target instanceof Element && event.target.closest('.project-terminal-screen'))) leaveTaskMaximized()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [leaveTaskMaximized, taskMaximized])

  const closeTerminal = useCallback(() => {
    setTerminalProjectId(undefined)
    leaveTaskMaximized()
  }, [leaveTaskMaximized])

  useEffect(() => {
    if (terminalProjectId && (activeView !== 'projects' || terminalProjectId !== localProject?.id)) closeTerminal()
  }, [activeView, closeTerminal, localProject?.id, terminalProjectId])

  const getExecutionLogWidthAt = (clientX: number) => {
    const workspace = executionWorkspaceRef.current
    if (!workspace) return pendingExecutionLogWidth.current
    const rect = workspace.getBoundingClientRect()
    const maxWidth = rect.width * 0.5
    return Math.max(220, Math.min(maxWidth, clientX - rect.left))
  }

  const resizeExecutionLogsTo = (clientX: number) => {
    pendingExecutionLogWidth.current = getExecutionLogWidthAt(clientX)
    if (executionLogResizeFrame.current !== null) return
    executionLogResizeFrame.current = window.requestAnimationFrame(() => {
      executionLogResizeFrame.current = null
      if (executionLogSidebarRef.current) executionLogSidebarRef.current.style.width = `${pendingExecutionLogWidth.current}px`
    })
  }

  const finishExecutionLogResize = (clientX?: number) => {
    if (clientX !== undefined) pendingExecutionLogWidth.current = getExecutionLogWidthAt(clientX)
    resizingExecutionLogs.current = false
    if (executionLogResizeFrame.current !== null) {
      window.cancelAnimationFrame(executionLogResizeFrame.current)
      executionLogResizeFrame.current = null
    }
    const width = pendingExecutionLogWidth.current
    if (executionLogSidebarRef.current) executionLogSidebarRef.current.style.width = `${width}px`
    setExecutionLogWidth(width)
  }

  useEffect(() => () => {
    if (executionLogResizeFrame.current !== null) window.cancelAnimationFrame(executionLogResizeFrame.current)
  }, [])

  const text = copy[language]
  const sizeLabel = (size: 'small' | 'medium' | 'large') => language === 'zh' ? ({ small: '小', medium: '中', large: '大' }[size]) : ({ small: 'Small', medium: 'Medium', large: 'Large' }[size])
  const statusLabel = (state: Task['state']) => ({ running: text.running, completed: text.completed, failed: language === 'zh' ? '失败' : 'Failed', interrupted: language === 'zh' ? '已中断' : 'Interrupted', waiting_for_approval: language === 'zh' ? '等待批准' : 'Waiting for approval' })[state]
  const selectedModelInfo = models.find(model => model.model === selectedModel)
  const reasoningOptions = selectedModelInfo?.supportedReasoningEfforts ?? []
  const lunaQuota = rateLimitsByLimitId.base_model_inference ?? rateLimitsByLimitId.luna ?? null
  const preferredLunaModel = lunaQuota?.normalModelSlug
  const lunaModel = models.find(model => model.model === preferredLunaModel) ?? models.find(isLunaModel)
  const selectedModelQuota = quotaForModel(selectedModel, rateLimitsByLimitId, rateLimit)
  const shouldUseLunaReserve = lunaModel && !quotaIsExhausted(lunaQuota) && (
    (!isLunaModel(selectedModel) && quotaIsExhausted(selectedModelQuota)) ||
    (isLunaModel(selectedModel) && preferredLunaModel && selectedModel !== preferredLunaModel)
  )
  const effectiveModel = shouldUseLunaReserve
    ? lunaModel.model
    : selectedModel
  const effectiveModelInfo = models.find(model => model.model === effectiveModel)
  const effectiveEffort = isLocalModel(effectiveModel)
    ? ''
    : effectiveModelInfo?.supportedReasoningEfforts?.some(option => option.reasoningEffort === selectedEffort)
      ? selectedEffort
      : effectiveModelInfo?.defaultReasoningEffort ?? effectiveModelInfo?.supportedReasoningEfforts?.[0]?.reasoningEffort ?? selectedEffort
  const quotaExhausted = quotaIsExhausted(quotaForModel(effectiveModel, rateLimitsByLimitId, rateLimit))
  const activeAgent = tasks[activeTask]?.agent ?? 'Codex'
  const activeAccountId = tasks[activeTask]?.accountId ?? (activeAgent === 'Claude' ? 'claude-default' : 'codex-default')
  const codexSelectionAccountId = newTaskOpen && newTaskAgent === 'Codex'
    ? newTaskAccountId
    : activeAgent === 'Codex'
      ? activeAccountId
      : localStorage.getItem('relay-codex-account') ?? 'codex-default'
  const claudeSelectionAccountId = newTaskOpen && newTaskAgent === 'Claude'
    ? newTaskAccountId
    : activeAgent === 'Claude'
      ? activeAccountId
      : localStorage.getItem('relay-claude-account') ?? 'claude-default'
  // ChatGPT quota only gates Codex; Claude has its own usage limits.
  const activeQuotaExhausted = activeAgent === 'Codex' && quotaExhausted
  const newTaskQuotaExhausted = newTaskAgent === 'Codex' && quotaExhausted
  const claudeModel = claudeModels.some(model => model.model === selectedClaudeModel) ? selectedClaudeModel : claudeModels.find(model => model.isDefault)?.model ?? claudeModels[0]?.model ?? selectedClaudeModel
  const claudeReasoningOptions = claudeModels.find(model => model.model === claudeModel)?.supportedReasoningEfforts ?? []
  const claudeEffort = claudeReasoningOptions.some(option => option.reasoningEffort === selectedClaudeEffort)
    ? selectedClaudeEffort
    : claudeModels.find(model => model.model === claudeModel)?.defaultReasoningEffort ?? claudeReasoningOptions[0]?.reasoningEffort ?? ''
  const agentModels = activeAgent === 'Claude' ? claudeModels : models
  const agentModel = activeAgent === 'Claude' ? claudeModel : selectedModel
  const agentReasoningOptions = activeAgent === 'Claude' ? claudeReasoningOptions : reasoningOptions
  const agentEffort = activeAgent === 'Claude' ? claudeEffort : selectedEffort
  useEffect(() => {
    const task = tasks[activeTask]
    if (!effectiveModel || effectiveModel === selectedModel || task?.state === 'running' || task?.state === 'waiting_for_approval') return
    setSelectedModel(effectiveModel)
    setSelectedEffort(effectiveEffort)
  }, [activeTask, effectiveEffort, effectiveModel, selectedModel, tasks])
  const playCompletionTone = (kind: 'completion' | 'quota-reset' = 'completion') => {
    if (kind === 'completion' ? !completionSoundSettings.current.enabled : !completionSoundSettings.current.quotaResetEnabled) return
    try {
      const context = completionAudioContext ?? new window.AudioContext()
      completionAudioContext = context
      const play = () => {
        if (context.state !== 'running') return
        const peak = Math.max(0.0001, completionSoundSettings.current.volume / 100 * 0.09)
        const now = context.currentTime
        if (completionSoundSettings.current.sound === 'bell') {
          for (const [frequency, level] of [[880, 1], [1760, 0.28], [2630, 0.1]]) {
            const oscillator = context.createOscillator()
            const gain = context.createGain()
            oscillator.type = 'sine'
            oscillator.frequency.setValueAtTime(frequency, now)
            gain.gain.setValueAtTime(0.0001, now)
            gain.gain.exponentialRampToValueAtTime(peak * level, now + 0.012)
            gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.62)
            oscillator.connect(gain).connect(context.destination)
            oscillator.start(now)
            oscillator.stop(now + 0.64)
          }
        } else if (completionSoundSettings.current.sound === 'digital') {
          ;[740, 988, 1318].forEach((frequency, index) => {
            const start = now + index * 0.105
            const oscillator = context.createOscillator()
            const gain = context.createGain()
            oscillator.type = 'triangle'
            oscillator.frequency.setValueAtTime(frequency, start)
            gain.gain.setValueAtTime(0.0001, start)
            gain.gain.exponentialRampToValueAtTime(peak, start + 0.008)
            gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.095)
            oscillator.connect(gain).connect(context.destination)
            oscillator.start(start)
            oscillator.stop(start + 0.1)
          })
        } else {
          const oscillator = context.createOscillator()
          const gain = context.createGain()
          oscillator.type = 'sine'
          oscillator.frequency.setValueAtTime(660, now)
          oscillator.frequency.setValueAtTime(880, now + 0.13)
          gain.gain.setValueAtTime(0.0001, now)
          gain.gain.exponentialRampToValueAtTime(peak, now + 0.02)
          gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.32)
          oscillator.connect(gain).connect(context.destination)
          oscillator.start(now)
          oscillator.stop(now + 0.34)
        }
      }
      if (context.state === 'running') play()
      else void context.resume().then(play).catch(() => undefined)
    } catch { /* Browsers may block audio until a user gesture. */ }
  }

  const refreshTaskUsage = (taskId: string) => {
    const version = ++contextVersion.current
    void getTaskUsage(taskId).then(usage => {
      if (!usage || contextVersion.current !== version) return
      setTasks(current => current.map(task => task.id === taskId ? { ...task, ...usage } : task))
    }).catch(() => undefined)
  }

  const loadTaskEvents = (taskId?: string) => {
    if (!taskId) return
    const requestId = ++transcriptLoadRequest.current
    const isCurrent = () => requestId === transcriptLoadRequest.current && tasksRef.current[activeTaskRef.current]?.id === taskId
    if (transcriptTaskId.current !== taskId) {
      transcriptTaskId.current = taskId
      setSessionHistory([])
      setHistoryCursor(null)
      setEventCursor(null)
      setLiveEvents(current => current.filter(event => event.taskId === taskId))
      setVisibleChatCount(CHAT_HISTORY_PAGE_SIZE)
    }
    // Native history may be unavailable until the active turn finishes.
    // Relay's own messages must remain visible and load independently.
    void listTaskEventPage(taskId).then(page => {
      if (!isCurrent()) return
      setEventCursor(page.nextBefore)
      setLiveEvents(current => mergeEventSnapshots(page.items, current.filter(event => event.taskId === taskId), page.nextBefore))
      const receipts = new Set(page.items.map(event => event.clientMessageId).filter(Boolean))
      if (receipts.size) setOutbox(current => current.filter(item => item.taskId !== taskId || !receipts.has(item.id)))
    }).catch(() => { /* Keep the live transcript on transient errors. */ })
    void listTaskHistory(taskId).then(page => {
      if (!isCurrent()) return
      setSessionHistory(page.items)
      setHistoryCursor(page.nextCursor)
    }).catch(() => { /* Relay events are still available. */ })
    refreshTaskUsage(taskId)
  }

  const loadOlderTaskHistory = () => {
    const taskId = tasks[activeTask]?.id
    const cursor = historyCursor
    if (!taskId || historyLoading) return
    if (visibleChatCount < timeline.length) {
      setVisibleChatCount(count => count + CHAT_HISTORY_PAGE_SIZE)
      return
    }
    if (eventCursor != null) {
      const requestId = transcriptLoadRequest.current
      setHistoryLoading(true)
      void listTaskEventPage(taskId, eventCursor).then(page => {
        if (requestId !== transcriptLoadRequest.current || tasksRef.current[activeTaskRef.current]?.id !== taskId) return
        setLiveEvents(current => prependEventPage(page.items, current))
        setEventCursor(page.nextBefore)
        setVisibleChatCount(count => count + CHAT_HISTORY_PAGE_SIZE)
      }).catch(error => notify(error instanceof Error ? error.message : 'Unable to load earlier events')).finally(() => setHistoryLoading(false))
      return
    }
    if (cursor == null) return
    setHistoryLoading(true)
    void listTaskHistory(taskId, cursor).then(page => {
      if (tasksRef.current[activeTaskRef.current]?.id !== taskId) return
      setSessionHistory(current => [...page.items, ...current])
      setVisibleChatCount(current => current + page.items.length)
      setHistoryCursor(page.nextCursor)
    }).catch(error => notify(error instanceof Error ? error.message : 'Unable to load earlier messages')).finally(() => setHistoryLoading(false))
  }

  useEffect(() => {
    void authenticatedFetch('/api/machines').then(async response => {
      if (!response.ok) return
      const body = await response.json() as { items?: Array<{ name?: string }> }
      const name = body.items?.[0]?.name?.trim()
      if (name) setMachineName(name)
    }).catch(() => undefined)
  }, [])

  useEffect(() => {
    let cancelled = false
    void authenticatedFetch('/api/projects').then(async response => {
      const body = await response.json() as { items?: Array<{ id: string; name: string; path: string; branch: string; clean: boolean }>; error?: string }
      if (!response.ok) throw new Error(body.error ?? 'Unable to load local projects')
      if (cancelled) return
      const loadedProjects = body.items ?? []
      setWorkspaceProjects(loadedProjects)
      const rememberedProjectId = sessionStorage.getItem('relay-active-project-id')
      const project = loadedProjects.find(item => item.id === rememberedProjectId) ?? loadedProjects[0]
      setLocalProject(project ?? null)
      if (!project) setLoading(false)
    }).catch(error => {
      if (cancelled) return
      setLoading(false)
      notify(error instanceof Error ? error.message : 'Unable to load local projects')
    })
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    const projectId = localProject?.id
    if (!projectId) return
    sessionStorage.setItem('relay-active-project-id', projectId)
    let cancelled = false
    void apiAgentService.listTasks(projectId).then(loadedTasks => {
      if (cancelled) return
      setTasks(loadedTasks)
      const firstTask = loadedTasks[0]
      if (firstTask?.model) setSelectedModel(firstTask.model)
      if (firstTask?.reasoningEffort) setSelectedEffort(firstTask.reasoningEffort)
    }).catch(error => {
      if (!cancelled) notify(error instanceof Error ? error.message : 'Unable to load local tasks')
    }).finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [localProject?.id])

  useEffect(() => { localStorage.setItem('relay-reading-size', readingSize) }, [readingSize])
  useEffect(() => { localStorage.setItem('relay-execution-log-width', String(executionLogWidth)) }, [executionLogWidth])
  useEffect(() => {
    const collapseForNarrowView = () => { if (window.innerWidth <= 1024) setExecutionLogsCollapsed(true) }
    window.addEventListener('resize', collapseForNarrowView)
    return () => window.removeEventListener('resize', collapseForNarrowView)
  }, [])
  useEffect(() => { document.documentElement.lang = language; localStorage.setItem('relay-language', language) }, [language])
  useEffect(() => { localStorage.setItem('relay-completion-sound', String(completionSoundEnabled)) }, [completionSoundEnabled])
  useEffect(() => { localStorage.setItem('relay-quota-reset-sound', String(quotaResetSoundEnabled)) }, [quotaResetSoundEnabled])
  useEffect(() => { localStorage.setItem('relay-completion-volume', String(completionSoundVolume)) }, [completionSoundVolume])
  useEffect(() => { localStorage.setItem('relay-completion-sound-style', completionSound) }, [completionSound])
  useEffect(() => {
    void listAgentAccounts().then(accounts => setAgentAccounts(accounts)).catch(() => undefined)
    void authenticatedFetch('/api/settings/approvals').then(async response => {
      if (!response.ok) return
      const settings = await response.json() as { autoApproveConfirmations?: boolean; autoAcceptDefaultMcpForms?: boolean }
      setAutoApproveConfirmations(settings.autoApproveConfirmations === true)
      setAutoAcceptDefaultMcpForms(settings.autoAcceptDefaultMcpForms === true)
    }).catch(() => undefined)
    void authenticatedFetch('/api/settings/providers').then(async response => {
      if (!response.ok) return
      const settings = await response.json() as { deepseek?: DeepSeekStatus; localModel?: LocalModelStatus; localRegressionEnabled?: boolean; proxy?: ProxyStatus; claudeContextWindow?: number | null; claudeAutoCompactPercent?: number | null; checkpointsEnabled?: boolean }
      if (settings.deepseek) setDeepseekStatus(settings.deepseek)
      if (settings.localModel) setLocalModelStatus(settings.localModel)
      setLocalRegressionEnabled(settings.localRegressionEnabled === true)
      if (settings.proxy) setProxyStatus(settings.proxy)
      setCheckpointsEnabled(settings.checkpointsEnabled === true)
      setClaudeContextWindow(settings.claudeContextWindow ?? null)
      setClaudeAutoCompactPercent(settings.claudeAutoCompactPercent ?? null)
    }).catch(() => undefined)
  }, [])
  useEffect(() => {
    const available = agentAccounts.filter(account => account.agent === newTaskAgent)
    if (!available.some(account => account.id === newTaskAccountId)) {
      const preferred = localStorage.getItem(`relay-${newTaskAgent.toLowerCase()}-account`)
      setNewTaskAccountId(available.find(account => account.id === preferred)?.id ?? available[0]?.id ?? '')
    }
  }, [agentAccounts, newTaskAccountId, newTaskAgent])
  useEffect(() => { if (selectedModel) localStorage.setItem('relay-codex-model', selectedModel) }, [selectedModel])
  useEffect(() => { if (selectedClaudeModel) localStorage.setItem('relay-claude-model', selectedClaudeModel) }, [selectedClaudeModel])
  useEffect(() => { if (selectedClaudeEffort) localStorage.setItem('relay-claude-effort', selectedClaudeEffort) }, [selectedClaudeEffort])
  useEffect(() => {
    let cancelled = false
    void listClaudeModels(claudeSelectionAccountId).then(available => { if (!cancelled) setClaudeModels(available) }).catch(() => undefined)
    return () => { cancelled = true }
  }, [claudeSelectionAccountId, modelsReloadKey])
  useEffect(() => { if (selectedEffort) localStorage.setItem('relay-codex-effort', selectedEffort) }, [selectedEffort])
  useEffect(() => {
    if (!selectedModelInfo || reasoningOptions.some(option => option.reasoningEffort === selectedEffort)) return
    setSelectedEffort(selectedModelInfo.defaultReasoningEffort ?? reasoningOptions[0]?.reasoningEffort ?? '')
  }, [selectedModelInfo, selectedEffort, reasoningOptions])
  useEffect(() => {
    let cancelled = false
    const refreshModels = async () => {
      try {
        const available = await listCodexModels(codexSelectionAccountId)
        if (cancelled) return
        const initialLoad = !modelsLoaded.current
        const activeTask = tasksRef.current[activeTaskRef.current]
        const taskModel = activeTask?.model && available.some(model => model.model === activeTask.model) ? activeTask.model : ''
        const storedModel = localStorage.getItem('relay-codex-model')
        const preferred = initialLoad
          ? taskModel || (storedModel && available.some(model => model.model === storedModel) ? storedModel : '')
          : selectedModelRef.current && available.some(model => model.model === selectedModelRef.current) ? selectedModelRef.current : taskModel
        const model = preferred || available.find(item => item.isDefault)?.model || available[0]?.model || ''
        const selected = available.find(item => item.model === model)
        const supported = selected?.supportedReasoningEfforts ?? []
        const storedEffort = localStorage.getItem('relay-codex-effort')
        const taskEffort = activeTask?.reasoningEffort && supported.some(option => option.reasoningEffort === activeTask.reasoningEffort) ? activeTask.reasoningEffort : ''
        const currentEffort = selectedEffortRef.current
        const effort = !initialLoad && currentEffort && supported.some(option => option.reasoningEffort === currentEffort)
          ? currentEffort
          : taskEffort || (storedEffort && supported.some(option => option.reasoningEffort === storedEffort) ? storedEffort : selected?.defaultReasoningEffort ?? supported[0]?.reasoningEffort ?? '')

        modelsLoaded.current = true
        modelsRefreshAt.current = Date.now()
        setModels(available)
        setSelectedModel(model)
        setSelectedEffort(effort)
      } catch {
        // Keep the last known list and retry on the next scheduled refresh.
      }
    }
    const refreshIfStale = () => {
      if (modelsRefreshAt.current === null || Date.now() - modelsRefreshAt.current >= CODEX_MODEL_REFRESH_MS) void refreshModels()
    }

    void refreshModels()
    const timer = window.setInterval(refreshIfStale, CODEX_MODEL_REFRESH_MS)
    window.addEventListener('focus', refreshIfStale)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener('focus', refreshIfStale)
    }
  }, [codexSelectionAccountId, modelsReloadKey])
  useEffect(() => {
    const runningTasks = tasks.filter(task => task.state === 'running').length
    document.title = runningTasks ? `Relay (${runningTasks}) — Remote Coding Agents` : 'Relay — Remote Coding Agents'
  }, [tasks])

  useEffect(() => {
    const unlockCompletionTone = () => {
      try {
        const context = completionAudioContext ?? new window.AudioContext()
        completionAudioContext = context
        void context.resume()
      } catch { /* Audio is unavailable in this browser. */ }
    }
    window.addEventListener('pointerdown', unlockCompletionTone, { once: true })
    window.addEventListener('keydown', unlockCompletionTone, { once: true })
    return () => {
      window.removeEventListener('pointerdown', unlockCompletionTone)
      window.removeEventListener('keydown', unlockCompletionTone)
    }
  }, [])

  const loadCodexRateLimit = useCallback(() => {
    if (codexRateLimitLoading.current) {
      codexRateLimitLoading.current = 'pending'
      return
    }
    codexRateLimitLoading.current = 'running'
    void authenticatedFetch(`/api/account/rate-limits?accountId=${encodeURIComponent(codexSelectionAccountId)}`).then(async response => {
      const body = await response.json() as RateLimitResponse
      if (!response.ok) return
      const limitsById = body.rateLimitsByLimitId ?? {}
      setRateLimitsByLimitId(limitsById)
      setRateLimit(limitsById.codex ?? body.rateLimits ?? null)
    }).catch(() => undefined).finally(() => {
      const rerun = codexRateLimitLoading.current === 'pending'
      codexRateLimitLoading.current = false
      if (rerun) loadCodexRateLimit()
    })
  }, [codexSelectionAccountId])

  const loadClaudeRateLimit = useCallback(() => {
    if (claudeRateLimitLoading.current) {
      claudeRateLimitLoading.current = 'pending'
      return
    }
    claudeRateLimitLoading.current = 'running'
    void authenticatedFetch(`/api/account/rate-limits?agent=Claude&accountId=${encodeURIComponent(claudeSelectionAccountId)}`).then(async response => {
      if (!response.ok) return
      const body = await response.json() as { rateLimits?: RateLimits | null }
      setClaudeRateLimit(body.rateLimits ?? null)
    }).catch(() => undefined).finally(() => {
      const rerun = claudeRateLimitLoading.current === 'pending'
      claudeRateLimitLoading.current = false
      if (rerun) loadClaudeRateLimit()
    })
  }, [claudeSelectionAccountId])

  useEffect(() => {
    const loadRateLimits = () => {
      loadCodexRateLimit()
      // The backend caches Claude's plan windows, so polling here stays cheap.
      loadClaudeRateLimit()
    }
    loadRateLimits()
    const refresh = window.setInterval(loadRateLimits, 30_000)
    return () => window.clearInterval(refresh)
  }, [loadClaudeRateLimit, loadCodexRateLimit])

  useEffect(() => {
    if (!rateLimit) return
    const resetAt = [rateLimit.primary, rateLimit.secondary]
      .filter((window): window is RateLimitWindow => Boolean(window && window.usedPercent >= 100 && (window.resetsAt ?? 0) * 1_000 > Date.now()))
      .reduce((earliest, window) => Math.min(earliest, (window.resetsAt ?? 0) * 1_000), Number.POSITIVE_INFINITY)
    if (!Number.isFinite(resetAt)) return
    const timer = window.setTimeout(() => {
      playCompletionTone('quota-reset')
      loadCodexRateLimit()
    }, Math.max(0, resetAt - Date.now() + 500))
    return () => window.clearTimeout(timer)
  }, [loadCodexRateLimit, rateLimit])

  useEffect(() => {
    if (!claudeRateLimit) return
    const resetAt = [claudeRateLimit.primary, claudeRateLimit.secondary]
      .filter((window): window is RateLimitWindow => Boolean(window && (window.resetsAt ?? 0) * 1_000 > Date.now()))
      .reduce((earliest, window) => Math.min(earliest, (window.resetsAt ?? 0) * 1_000), Number.POSITIVE_INFINITY)
    if (!Number.isFinite(resetAt)) return
    const timer = window.setTimeout(() => {
      loadClaudeRateLimit()
    }, Math.max(0, resetAt - Date.now() + 500))
    return () => window.clearTimeout(timer)
  }, [claudeRateLimit, loadClaudeRateLimit])

  useEffect(() => {
    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws'
    const accessToken = getRelayAccessToken()
    const projectId = localProject?.id
    let socket: WebSocket | null = null
    let reconnectTimer = 0
    let reconnectDelay = 1_000
    let reconnecting = false
    let disposed = false
    const syncTaskStatuses = () => {
      if (!projectId) return
      void authenticatedFetch(`/api/projects/${encodeURIComponent(projectId)}/task-status`).then(async response => {
        if (!response.ok) return
        const body = await response.json() as { items?: Array<{ id: string; status: Task['state']; lastMessageAt?: string; executionStartedAt: string | null; executionDurationMs?: number; pendingApprovals?: Task['pendingApprovals'] }> }
        if (disposed) return
        const statuses = new Map((body.items ?? []).map(item => [item.id, item]))
        setTasks(current => {
          let changed = false
          const next = current.map(task => {
            if (!task.id) return task
            const status = statuses.get(task.id)
            if (!status) return task
            const incoming = messageTime(status.lastMessageAt)
            const lastMessageAt = incoming != null && incoming > (task.lastMessageAt ?? -Infinity) ? incoming : task.lastMessageAt
            const executionStartedAt = status.executionStartedAt ?? undefined
            const executionDurationMs = status.executionDurationMs ?? task.executionDurationMs
            const pendingApprovals = status.pendingApprovals ?? []
            const approvalsChanged = JSON.stringify(task.pendingApprovals ?? []) !== JSON.stringify(pendingApprovals)
            if (task.lastMessageAt === lastMessageAt && task.state === status.status && task.executionStartedAt === executionStartedAt && task.executionDurationMs === executionDurationMs && !approvalsChanged) return task
            changed = true
            return { ...task, state: status.status, lastMessageAt, executionStartedAt, executionDurationMs, pendingApprovals }
          })
          return changed ? next : current
        })
      }).catch(() => undefined)
    }
    const connect = () => {
      if (disposed) return
      const nextSocket = new WebSocket(`${protocol}://${window.location.host}/ws`)
      socket = nextSocket
      if (accessToken) nextSocket.addEventListener('open', () => nextSocket.send(JSON.stringify({ type: 'authenticate', token: accessToken })), { once: true })
      nextSocket.onopen = () => { reconnectDelay = 1_000; syncTaskStatuses() }
      nextSocket.onclose = () => {
        if (disposed) return
        reconnecting = true
        reconnectTimer = window.setTimeout(connect, reconnectDelay)
        reconnectDelay = Math.min(reconnectDelay * 2, 30_000)
      }
      nextSocket.onerror = () => nextSocket.close()
      nextSocket.onmessage = event => {
      try {
      const message = JSON.parse(event.data) as {
        type?: string
        taskId?: string
        status?: Task['state'] | 'done'
        executionStartedAt?: string | null
        executionDurationMs?: number
        tokenUsage?: Task['tokenUsage']
        context?: Task['context']
        autoCompact?: boolean
        compacting?: boolean
        approval?: NonNullable<Task['pendingApprovals']>[number]
        approvalId?: string
        settings?: { autoApproveConfirmations?: boolean; autoAcceptDefaultMcpForms?: boolean; deepseek?: DeepSeekStatus; localModel?: LocalModelStatus; localRegressionEnabled?: boolean; proxy?: ProxyStatus; claudeContextWindow?: number | null; claudeAutoCompactPercent?: number | null; checkpointsEnabled?: boolean }
        rateLimits?: RateLimits | null
        projectId?: string
        agent?: AgentName
        accountId?: string
        sessionId?: string | null
        model?: string | null
        reasoningEffort?: string | null
        event?: {
          id: string
          sequence?: number
          taskId: string
          type?: string
          createdAt: string
          payload?: {
            text?: string
            clientMessageId?: string
            method?: string
            itemId?: string
            logType?: TranscriptMessage['logType']
            progressState?: 'running' | 'completed'
            error?: boolean
            stderr?: boolean
            code?: string
            model?: string
            agent?: AgentName
            tokenUsage?: TokenUsage
          }
        }
      }
        if (disposed || (message.projectId && message.projectId !== projectId)) return
        if (message.type === 'connection_ready' && reconnecting) {
          reconnecting = false
          loadTaskEvents(tasksRef.current[activeTaskRef.current]?.id)
          setMemoryReloadKey(current => current + 1)
        }
        if (message.type === 'approval_settings' && message.settings) {
          setAutoApproveConfirmations(message.settings.autoApproveConfirmations === true)
          setAutoAcceptDefaultMcpForms(message.settings.autoAcceptDefaultMcpForms === true)
        }
        if (message.type === 'claude_rate_limits' && message.rateLimits) {
          const active = tasksRef.current[activeTaskRef.current]
          if (!message.accountId || active?.agent !== 'Claude' || (active.accountId ?? 'claude-default') === message.accountId) setClaudeRateLimit(message.rateLimits)
        }
        if (message.taskId && message.context) {
          if (message.taskId === tasksRef.current[activeTaskRef.current]?.id) contextVersion.current++
          setTasks(current => current.map(task => task.id === message.taskId ? {
            ...task, context: message.context, autoCompact: message.autoCompact ?? task.autoCompact, compacting: message.compacting,
          } : task))
        }
        if (message.type === 'task_agent_changed' && message.taskId && message.agent) setTasks(current => current.map(task => task.id === message.taskId ? { ...task, agent: message.agent!, remoteSessionId: message.sessionId ?? undefined, accountId: message.accountId ?? task.accountId, color: message.agent === 'Codex' ? 'violet' : 'orange', model: message.model ?? undefined, reasoningEffort: message.reasoningEffort ?? undefined } : task))
        if (message.type === 'task_session_started' && message.taskId && message.sessionId) setTasks(current => current.map(task => task.id === message.taskId ? { ...task, remoteSessionId: message.sessionId ?? undefined } : task))
        if (message.type === 'memory_changed' && message.projectId === projectId) setMemoryReloadKey(current => current + 1)
        if (message.type === 'provider_settings' && message.settings?.deepseek) {
          const taskId = tasksRef.current[activeTaskRef.current]?.id
          if (taskId) refreshTaskUsage(taskId)
          setClaudeContextWindow(message.settings.claudeContextWindow ?? null)
          setClaudeAutoCompactPercent(message.settings.claudeAutoCompactPercent ?? null)
          setDeepseekStatus(message.settings.deepseek)
          if (message.settings.localModel) setLocalModelStatus(message.settings.localModel)
          setLocalRegressionEnabled(message.settings.localRegressionEnabled === true)
          if (message.settings.proxy) setProxyStatus(message.settings.proxy)
          setModelsReloadKey(current => current + 1)
        }
        if (message.type === 'task_deleted' && message.taskId) {
          const index = tasksRef.current.findIndex(task => task.id === message.taskId)
          if (index < 0) return
          if (index === activeTaskRef.current) {
            setActiveTask(0)
            setSessionHistory([])
          } else if (index < activeTaskRef.current) setActiveTask(current => Math.max(0, current - 1))
          setTasks(current => current.filter(task => task.id !== message.taskId))
          setLiveEvents(current => current.filter(item => item.taskId !== message.taskId))
          return
        }
        if (message.type === 'task_usage' && message.taskId && message.tokenUsage) setTasks(current => current.map(task => task.id === message.taskId ? { ...task, tokenUsage: message.tokenUsage } : task))
        if (message.type === 'task_status' && message.taskId && message.status) { const state = message.status === 'done' ? 'completed' : message.status; setTasks(current => current.map(task => task.id === message.taskId ? { ...task, state, executionDurationMs: message.executionDurationMs ?? task.executionDurationMs, executionStartedAt: message.executionStartedAt === null ? undefined : message.executionStartedAt ?? task.executionStartedAt } : task)); if (state === 'completed') playCompletionTone() }
        if (message.type === 'approval_request' && message.taskId && message.approval) setTasks(current => current.map(task => task.id === message.taskId ? { ...task, state: 'waiting_for_approval', pendingApprovals: [...(task.pendingApprovals ?? []).filter(item => item.id !== message.approval!.id), message.approval!] } : task))
        if (message.type === 'approval_updated' && message.taskId && message.approval) setTasks(current => current.map(task => task.id === message.taskId ? { ...task, pendingApprovals: (task.pendingApprovals ?? []).map(item => item.id === message.approval!.id ? message.approval! : item) } : task))
        if (message.type === 'approval_resolved' && message.taskId && message.approvalId) setTasks(current => current.map(task => {
          if (task.id !== message.taskId) return task
          const pendingApprovals = (task.pendingApprovals ?? []).filter(item => item.id !== message.approvalId)
          return { ...task, pendingApprovals, state: pendingApprovals.length ? 'waiting_for_approval' : task.state === 'waiting_for_approval' ? 'running' : task.state }
        }))
        if (message.type !== 'session_event' || !message.event) return
          const text = message.event.payload?.text
          const method = message.event.payload?.method
          const itemId = message.event.payload?.itemId
          const role = message.event.type === 'user_message' ? 'user' as const : isFinalAssistantMessage(method) ? 'assistant' as const : 'progress' as const
          const logType = message.event.payload?.error || message.event.type === 'error' ? 'error' : message.event.type === 'test_result' ? 'test' : message.event.payload?.logType ?? (message.event.payload?.stderr ? 'warning' : undefined)
          const exhaustedModel = message.event.payload?.model ?? ''
          if (message.event.type === 'error' && text) notify(message.event.payload?.code === 'quota_exhausted'
            ? language === 'zh'
              ? exhaustedModel.toLowerCase().includes('luna') ? 'Luna 额度已用完，请等待额度重置或切换到其他可用模型。' : `模型 ${exhaustedModel || '当前模型'} 的额度已用完，请切换到 Luna 或等待额度重置。`
              : text
            : text)
          if (text) queueLiveEvent({ id: message.event.id, sequence: message.event.sequence, clientMessageId: message.event.payload?.clientMessageId, taskId: message.event.taskId, text, method, itemId, createdAt: message.event.createdAt, role, agent: message.event.payload?.agent, eventType: message.event.type, logType, progressState: message.event.payload?.progressState, tokenUsage: message.event.payload?.tokenUsage })
      } catch { /* Ignore non-JSON socket messages. */ }
      }
    }
    connect()
    const statusRefresh = window.setInterval(syncTaskStatuses, 5_000)
    const onVisibilityChange = () => { if (document.visibilityState === 'visible') syncTaskStatuses() }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      disposed = true
      window.clearInterval(statusRefresh)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.clearTimeout(reconnectTimer)
      socket?.close()
      if (liveEventFrame.current !== null) window.cancelAnimationFrame(liveEventFrame.current)
      liveEventFrame.current = null
      pendingLiveEvents.current = []
    }
  }, [localProject?.id, language])

  const activeHistoryTask = tasks[activeTask]
  useEffect(() => {
    loadTaskEvents(activeHistoryTask?.id)
  }, [activeHistoryTask?.id, activeHistoryTask?.agent, activeHistoryTask?.accountId, activeHistoryTask?.remoteSessionId])

  useEffect(() => {
    const taskId = activeHistoryTask?.id
    if (!taskId) return
    let stopped = false
    let timer: number | undefined
    let attempts = 0
    const refresh = async () => {
      const status = await getTaskProjectInstructions(taskId).catch(() => null)
      if (stopped) return
      setProjectInstructions(previous => {
        if (status) return { taskId, status, refreshKey: instructionRefreshKey, refreshFailed: false }
        return previous?.taskId === taskId ? { ...previous, refreshKey: instructionRefreshKey, refreshFailed: true } : null
      })
      if (activeHistoryTask.state === 'running' && (activeHistoryTask.agent === 'Claude' || (!status?.loaded && ++attempts < 4))) {
        timer = window.setTimeout(() => void refresh(), 5_000)
      }
    }
    void refresh()
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [activeHistoryTask?.id, activeHistoryTask?.agent, activeHistoryTask?.accountId, activeHistoryTask?.remoteSessionId, activeHistoryTask?.state, instructionRefreshKey])

  const notifyAgentError = (error: unknown, fallback: string) => {
    const message = error instanceof Error ? error.message : fallback
    if (error instanceof AgentRequestError && (error.code === 'claude_not_installed' || error.code === 'claude_outdated' || error.code === 'claude_login_required')) {
      const zh = error.code === 'claude_not_installed' ? '本机没有安装 Claude Code，请先在概览页安装并登录。'
        : error.code === 'claude_outdated' ? '本机的 Claude Code 版本过旧，请在概览页更新。'
          : 'Claude Code 尚未登录，请在本机终端运行 claude 完成登录。'
      notify(language === 'zh' ? zh : message, { label: language === 'zh' ? '前往概览' : 'Open Overview', run: () => { setNewTaskOpen(false); showOverview() } })
      return
    }
    notify(message)
  }

  const sendMessage = async (draft: string) => {
    const message = draft.trim()
    const task = tasks[activeTask]
    if (!message || !task?.id || task.state === 'waiting_for_approval' || (task.agent === 'Codex' && quotaExhausted)) return false
    const model = task.agent === 'Claude' ? claudeModel : effectiveModel
    const effort = task.agent === 'Claude' ? claudeEffort : effectiveEffort
    // getRandomValues also works on a phone accessing Relay over local HTTP.
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')
    setSent(false)
    setOutbox(current => [...current, { id, taskId: task.id, role: 'user', text: message, createdAt: new Date().toISOString(), delivery: 'sending' }])
    try {
      const event = await apiAgentService.sendMessage(task, message, model || undefined, effort || undefined, id)
      queueLiveEvent(event)
      setTasks(current => current.map(item => item.id === task.id && item.state === task.state ? { ...item, state: 'running' } : item))
      if (tasksRef.current[activeTaskRef.current]?.id === task.id) setSent(true)
      return true
    } catch (error) {
      if (error instanceof AgentRequestError) {
        setOutbox(current => current.filter(item => item.id !== id))
        notifyAgentError(error, 'Unable to send message')
        return false
      }
      // Transport failure alone cannot tell us whether Relay accepted the message.
      setOutbox(current => current.map(item => item.id === id ? { ...item, delivery: 'unconfirmed' } : item))
      return true
    }
  }

  const toggleAutoCompact = async (task: Task, enabled: boolean) => {
    if (!task.id) return
    try {
      const status = await setTaskAutoCompact(task.id, enabled)
      setTasks(current => current.map(item => item.id === task.id ? { ...item, autoCompact: status.autoCompact } : item))
    } catch (error) { notify(error instanceof Error ? error.message : 'Unable to save auto-compaction setting') }
  }

  const compactTask = (task: Task) => {
    void apiAgentService.compactTask(task).then(() => {
      setTasks(current => current.map(item => item.id === task.id ? { ...item, state: 'running' } : item))
      notify(language === 'zh' ? '正在压缩上下文，完成后继续发送消息即可' : 'Compacting context. Send a message once it finishes.')
    }).catch(error => notify(error instanceof Error ? error.message : 'Unable to compact context'))
  }

  const interruptTask = (task: Task) => {
    void apiAgentService.interruptTask(task).then(() => {
      setTasks(current => current.map(item => item.id === task.id ? { ...item, state: 'interrupted' } : item))
      notify(language === 'zh' ? '任务已中断，可以继续发送消息恢复会话' : 'Task interrupted. Send a message to resume the session.')
    }).catch(error => notify(error instanceof Error ? error.message : 'Unable to interrupt task'))
  }

  const deleteTask = (task: Task, index: number) => {
    if (!task.id) return
    const confirmed = window.confirm(language === 'zh'
      ? `从 Relay 删除“${task.title}”？Codex 原始 session 和项目文件不会删除。`
      : `Remove “${task.title}” from Relay? The original Codex session and project files will remain.`)
    if (!confirmed) return
    void apiAgentService.deleteTask(task).then(() => {
      setTasks(current => current.filter(item => item.id !== task.id))
      setActiveTask(current => current > index ? current - 1 : current === index ? Math.max(0, Math.min(index, tasks.length - 2)) : current)
      setLiveEvents(current => current.filter(event => event.taskId !== task.id))
      setSessionHistory([])
      setSent(false)
      notify(language === 'zh' ? '任务已从 Relay 删除' : 'Task removed from Relay', {
        label: language === 'zh' ? '撤销' : 'Undo',
        run: () => { void restoreDeletedTask(task.remoteSessionId ?? task.id!) },
      })
    }).catch(error => notify(error instanceof Error ? error.message : 'Unable to delete task'))
  }

  const respondToApproval = (task: Task, approvalId: string, response: Record<string, unknown>) => {
    void apiAgentService.respondToApproval(task, approvalId, response).then(() => {
      const accepted = response.decision === 'accept' || response.action === 'accept' || response.answers !== undefined
      const message = accepted
        ? language === 'zh' ? '已批准这一次请求' : 'Approved this request once'
        : language === 'zh' ? `已拒绝请求，${task.agent} 可以尝试其他方案` : `Request denied. ${task.agent} can try another approach.`
      notify(message)
    }).catch(error => notify(error instanceof Error ? error.message : 'Unable to respond to approval'))
  }

  const createTask = () => {
    if (!localProject || !newTaskTitle.trim()) return
    const onCreated = (task: Task) => {
      if (activeProjectIdRef.current !== localProject.id) return
      setTasks(current => [task, ...current.filter(item => item.id !== task.id)])
      setActiveTask(0)
      setNewTaskTitle('')
      setNewTaskOpen(false)
    }
    if (newTaskAgent === 'Claude') {
      void apiAgentService.createTask(localProject.id, 'Claude', newTaskTitle.trim(), claudeModel || undefined, claudeEffort || undefined, newTaskAccountId)
        .then(onCreated).catch(error => notifyAgentError(error, 'Unable to create task'))
      return
    }
    if (quotaExhausted) return
    if (effectiveModel && effectiveModel !== selectedModel) {
      setSelectedModel(effectiveModel)
      setSelectedEffort(effectiveEffort)
      notify(language === 'zh' ? '原模型额度已用完，已切换到 Luna' : 'The current model quota is exhausted. Switched to Luna.')
    }
    void apiAgentService.createTask(localProject.id, newTaskAgent, newTaskTitle.trim(), effectiveModel || undefined, effectiveEffort || undefined, newTaskAccountId)
      .then(onCreated).catch(error => notifyAgentError(error, 'Unable to create task'))
  }

  const saveTaskModel = (task: Task, model: string, effort: string) => {
    if (!task.id || !model || (!effort && task.agent !== 'Claude' && !isLocalModel(model))) return
    setTasks(current => current.map(item => item.id === task.id ? { ...item, model, reasoningEffort: effort } : item))
    void apiAgentService.updateTaskModel(task, model, effort).catch(error => {
      setTasks(current => current.map(item => item.id === task.id ? { ...item, model: task.model, reasoningEffort: task.reasoningEffort } : item))
      notify(error instanceof Error ? error.message : 'Unable to save task model')
    })
  }

  const changeTaskModel = (model: string) => {
    const task = tasks[activeTask]
    if (task?.agent === 'Claude') {
      const info = claudeModels.find(item => item.model === model)
      const efforts = info?.supportedReasoningEfforts ?? []
      const effort = efforts.some(option => option.reasoningEffort === claudeEffort) ? claudeEffort : info?.defaultReasoningEffort ?? efforts[0]?.reasoningEffort ?? ''
      setSelectedClaudeModel(model)
      setSelectedClaudeEffort(effort)
      saveTaskModel(task, model, effort)
      return
    }
    const availableEfforts = models.find(item => item.model === model)?.supportedReasoningEfforts ?? []
    const effort = availableEfforts.some(option => option.reasoningEffort === selectedEffort)
      ? selectedEffort
      : models.find(item => item.model === model)?.defaultReasoningEffort ?? availableEfforts[0]?.reasoningEffort ?? ''
    setSelectedModel(model)
    setSelectedEffort(effort)
    if (task) saveTaskModel(task, model, effort)
  }

  const switchAgent = (agent: AgentName) => {
    const task = tasks[activeTask]
    if (!task?.id || task.agent === agent) return
    if (agent === 'Claude' && !claudeRateLimit) loadClaudeRateLimit()
    if (agent === 'Codex' && !rateLimit) loadCodexRateLimit()
    const model = agent === 'Claude' ? claudeModel : selectedModel
    const effort = agent === 'Claude' ? claudeEffort : selectedEffort
    const availableAccounts = agentAccounts.filter(account => account.agent === agent)
    const preferredAccountId = localStorage.getItem(`relay-${agent.toLowerCase()}-account`)
    const accountId = availableAccounts.find(account => account.id === preferredAccountId)?.id ?? availableAccounts[0]?.id
    void apiAgentService.switchAgent(task, agent, model || undefined, effort || undefined, accountId).then(updated => {
      setTasks(current => current.map(item => item.id === task.id ? { ...item, ...updated } : item))
      notify(language === 'zh' ? `已切换到 ${agent}，下一条消息会附带交接内容` : `Switched to ${agent}; your next message includes a handoff`)
    }).catch(error => notifyAgentError(error, 'Unable to switch agent'))
  }

  const switchAccount = (accountId: string) => {
    const task = tasks[activeTask]
    if (!task?.id || task.accountId === accountId) return
    const model = task.agent === 'Claude' ? claudeModel : selectedModel
    const effort = task.agent === 'Claude' ? claudeEffort : selectedEffort
    void apiAgentService.switchAgent(task, task.agent, model || undefined, effort || undefined, accountId).then(updated => {
      setTasks(current => current.map(item => item.id === task.id ? { ...item, ...updated } : item))
      localStorage.setItem(`relay-${task.agent.toLowerCase()}-account`, accountId)
      if (newTaskAgent === task.agent) setNewTaskAccountId(accountId)
      setModelsReloadKey(key => key + 1)
      notify(language === 'zh' ? '账号已切换；下一条消息会继续当前任务' : 'Account switched; the next message continues this task')
    }).catch(error => notifyAgentError(error, 'Unable to switch account'))
  }

  composerActionsRef.current = { sendMessage, changeTaskModel, switchAgent, switchAccount }

  const changeTaskEffort = (effort: string) => {
    const task = tasks[activeTask]
    if (task?.agent === 'Claude') {
      setSelectedClaudeEffort(effort)
      saveTaskModel(task, claudeModel, effort)
      return
    }
    setSelectedEffort(effort)
    if (task) saveTaskModel(task, selectedModel, effort)
  }

  const activateTask = (index: number) => {
    const task = tasks[index]
    setActiveTask(index)
    setSent(false)
    if (task?.agent === 'Claude') {
      if (task.model) setSelectedClaudeModel(task.model)
      if (task.reasoningEffort) setSelectedClaudeEffort(task.reasoningEffort)
      return
    }
    if (task?.model) setSelectedModel(task.model)
    else {
      const preferred = localStorage.getItem('relay-codex-model')
      if (preferred) setSelectedModel(preferred)
    }
    if (task?.reasoningEffort) setSelectedEffort(task.reasoningEffort)
    else {
      const preferred = localStorage.getItem('relay-codex-effort')
      if (preferred) setSelectedEffort(preferred)
    }
  }

  const notify = (message: string, action?: { label: string; run: () => void }) => {
    setNotice(message)
    setNoticeAction(action ?? null)
    if (noticeTimeout.current) window.clearTimeout(noticeTimeout.current)
    noticeTimeout.current = window.setTimeout(() => { setNotice(''); setNoticeAction(null) }, action ? 8000 : 2200)
  }

  const openDeletedTasks = async () => {
    if (!localProject) return
    setRecoverTasksOpen(true)
    setRecoverTasksLoading(true)
    try {
      const deleted = await apiAgentService.listDeletedTasks(localProject.id)
      if (activeProjectIdRef.current === localProject.id) setRecoverableTasks(deleted)
    }
    catch (error) { notify(error instanceof Error ? error.message : 'Unable to load Codex history') }
    finally { if (activeProjectIdRef.current === localProject.id) setRecoverTasksLoading(false) }
  }

  const restoreDeletedTask = async (sessionId: string) => {
    if (!localProject) return
    try {
      const restored = await apiAgentService.restoreDeletedTask(localProject.id, sessionId)
      if (activeProjectIdRef.current !== localProject.id) return
      setTasks(current => [restored, ...current.filter(task => task.id !== restored.id)])
      setActiveTask(0)
      setRecoverableTasks(current => current.filter(item => item.id !== sessionId))
      setRecoverTasksOpen(false)
      if (tasksRef.current[activeTaskRef.current]?.id === restored.id) loadTaskEvents(restored.id)
      notify(language === 'zh' ? '任务已恢复，可以继续对话' : 'Task restored. You can continue the conversation.')
    } catch (error) { notify(error instanceof Error ? error.message : 'Unable to restore task') }
  }

  const recoverTasksModal = recoverTasksOpen && <div className="modal-backdrop" onClick={() => setRecoverTasksOpen(false)}><div className="modal project-picker" onClick={event => event.stopPropagation()}><div className="modal-header"><div><span className="eyebrow">{language === 'zh' ? '本机会话' : 'LOCAL SESSIONS'}</span><h2>{language === 'zh' ? '历史记录' : 'History'}</h2></div><button className="icon-btn" onClick={() => setRecoverTasksOpen(false)}><X size={18} /></button></div><p className="picker-hint">{language === 'zh' ? '显示当前项目在 Codex 本机记录中找到的会话。选择一条即可用 Codex resume 恢复并继续。' : 'Sessions found in Codex local history for this project. Select one to resume it in Codex and continue.'}</p>{recoverTasksLoading ? <p>{language === 'zh' ? '正在查找…' : 'Searching…'}</p> : recoverableTasks.length ? <div className="directory-list">{recoverableTasks.map(item => <div className="directory-row" key={item.id}><div className="directory-open"><Archive size={16} /><span>{item.title}<small>{new Date(item.lastActivityAt).toLocaleString(language === 'zh' ? 'zh-CN' : 'en-US')}</small></span></div><button className="secondary-btn" onClick={() => void restoreDeletedTask(item.id)}>{language === 'zh' ? '继续' : 'Resume'}</button></div>)}</div> : <p>{language === 'zh' ? '当前项目下没有找到 Codex 历史会话。' : 'No local sessions were found for this project.'}</p>}</div></div>

  const setAutoApproval = (enabled: boolean) => {
    void authenticatedFetch('/api/settings/approvals', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoApproveConfirmations: enabled }),
    }).then(async response => {
      const result = await response.json() as { autoApproveConfirmations?: boolean; error?: string }
      if (!response.ok) throw new Error(result.error ?? 'Unable to save approval settings')
      setAutoApproveConfirmations(result.autoApproveConfirmations === true)
    }).catch(error => notify(error instanceof Error ? error.message : 'Unable to save approval settings'))
  }

  const setAutoAcceptDefaultForms = (enabled: boolean) => {
    void authenticatedFetch('/api/settings/approvals', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoAcceptDefaultMcpForms: enabled }),
    }).then(async response => {
      const result = await response.json() as { autoAcceptDefaultMcpForms?: boolean; error?: string }
      if (!response.ok) throw new Error(result.error ?? 'Unable to save approval settings')
      setAutoAcceptDefaultMcpForms(result.autoAcceptDefaultMcpForms === true)
    }).catch(error => notify(error instanceof Error ? error.message : 'Unable to save approval settings'))
  }

  const saveProviderSettings = (change: { deepseekApiKey?: string | null; localModel?: { name: string; baseUrl: string; model: string; contextWindow?: number | null; autoCompactTokenLimit?: number | null; apiKey?: string | null } | null; localRegressionEnabled?: boolean; httpProxy?: string | null; claudeContextWindow?: number | null; claudeAutoCompactPercent?: number | null; checkpointsEnabled?: boolean }, savedMessage: string) => {
    const previousLocalRegressionEnabled = localRegressionEnabled
    if (typeof change.localRegressionEnabled === 'boolean') setLocalRegressionEnabled(change.localRegressionEnabled)
    setDeepseekSaving(true)
    void authenticatedFetch('/api/settings/providers', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(change),
    }).then(async response => {
      const result = await response.json() as { deepseek?: DeepSeekStatus; localModel?: LocalModelStatus; localRegressionEnabled?: boolean; proxy?: ProxyStatus; claudeContextWindow?: number | null; claudeAutoCompactPercent?: number | null; checkpointsEnabled?: boolean; restartPending?: boolean; error?: string }
      if (!response.ok || !result.deepseek) throw new Error(result.error ?? 'Unable to save settings')
      setDeepseekStatus(result.deepseek)
      if (result.localModel) setLocalModelStatus(result.localModel)
      setLocalRegressionEnabled(result.localRegressionEnabled === true)
      setCheckpointsEnabled(result.checkpointsEnabled === true)
      setClaudeContextWindow(result.claudeContextWindow ?? null)
      setClaudeAutoCompactPercent(result.claudeAutoCompactPercent ?? null)
      if (result.proxy) setProxyStatus(result.proxy)
      if ('deepseekApiKey' in change) setDeepseekKeyDraft('')
      if ('httpProxy' in change) setProxyDraft('')
      setModelsReloadKey(current => current + 1)
      notify(result.restartPending ? (language === 'zh' ? '已保存；Codex 会在当前任务结束后应用' : 'Saved. Codex applies it after running tasks finish') : savedMessage)
    }).catch(error => {
      if (typeof change.localRegressionEnabled === 'boolean') setLocalRegressionEnabled(previousLocalRegressionEnabled)
      notify(error instanceof Error ? error.message : 'Unable to save settings')
    })
      .finally(() => setDeepseekSaving(false))
  }
  const saveDeepseekKey = (apiKey: string | null) => saveProviderSettings({ deepseekApiKey: apiKey }, apiKey
    ? (language === 'zh' ? 'DeepSeek API Key 已保存' : 'DeepSeek API key saved')
    : (language === 'zh' ? 'DeepSeek API Key 已清除' : 'DeepSeek API key removed'))
  const saveLocalModel = (localModel: { agent: 'Codex' | 'Claude'; name: string; baseUrl: string; model: string; contextWindow?: number | null; autoCompactTokenLimit?: number | null; apiKey?: string | null } | null) => saveProviderSettings({ localModel }, localModel
    ? (language === 'zh' ? '自定义模型 Provider 已保存' : 'Custom model provider saved')
    : (language === 'zh' ? '自定义模型 Provider 已移除' : 'Custom model provider removed'))
  const saveHttpProxy = (proxy: string | null) => saveProviderSettings({ httpProxy: proxy }, proxy
    ? (language === 'zh' ? '代理已保存' : 'Proxy saved')
    : (language === 'zh' ? '代理已清除' : 'Proxy removed'))

  const openProjectPicker = () => {
    setProjectPickerOpen(true)
    browseDirectory()
  }

  const loadEnvironment = () => {
    setEnvironmentLoading(true)
    setEnvironmentError('')
    void authenticatedFetch('/api/environment').then(async response => {
      const body = await response.json() as { tools?: EnvironmentItem[]; requirements?: EnvironmentItem[]; error?: string }
      if (!response.ok) throw new Error(body.error ?? 'Unable to inspect this Mac')
      setEnvironment({ tools: body.tools ?? [], requirements: body.requirements ?? [] })
    }).catch(error => setEnvironmentError(error instanceof Error ? error.message : 'Unable to inspect this Mac')).finally(() => setEnvironmentLoading(false))
  }

  useEffect(() => {
    if (activeView !== 'overview' || environmentLoading || environmentError || !environment?.tools.some(tool => tool.status === 'installing')) return
    const timer = window.setTimeout(loadEnvironment, 1_000)
    return () => window.clearTimeout(timer)
  }, [activeView, environment, environmentLoading, environmentError])

  const closeDrawer = () => { if (window.innerWidth <= 650) setSidebarOpen(false) }
  const showOverview = () => { setActiveView('overview'); closeDrawer(); loadEnvironment() }
  const installTool = (tool: 'codex' | 'claude') => {
    void authenticatedFetch(`/api/environment/${tool}/install`, { method: 'POST' }).then(async response => {
      const body = await response.json() as { error?: string; message?: string }
      if (!response.ok) throw new Error(body.error ?? 'Unable to start installation')
      setEnvironment(current => current && ({ ...current, tools: current.tools.map(item => item.id === tool ? { ...item, status: 'installing' as const } : item) }))
      notify(body.message ?? 'Installation started')
    }).catch(error => setEnvironmentError(error instanceof Error ? error.message : 'Unable to start installation'))
  }

  const browseDirectory = (directoryPath?: string) => {
    setProjectPickerError('')
    const query = directoryPath ? `?path=${encodeURIComponent(directoryPath)}` : ''
    void authenticatedFetch(`/api/directories${query}`).then(async response => {
      const body = await response.json() as typeof directory & { error?: string }
      if (!response.ok) throw new Error(body.error ?? 'Unable to browse directories')
      setDirectory(body)
    }).catch(error => setProjectPickerError(error instanceof Error ? error.message : 'Unable to browse directories'))
  }

  const switchToProject = (project: { id: string; name: string; path: string; branch: string; clean: boolean }) => {
    setActiveView('projects')
    closeDrawer()
    setLocalProject(project)
    if (activeProjectIdRef.current === project.id) return
    setTasks([])
    setActiveTask(0)
    setLiveEvents([])
    setSessionHistory([])
    setLoading(true)
  }

  const selectProject = (projectPath: string) => {
    void authenticatedFetch('/api/projects/select', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: projectPath }) }).then(async response => {
      const body = await response.json() as { id?: string; name?: string; path?: string; branch?: string; clean?: boolean; error?: string }
      if (!response.ok) throw new Error(body.error ?? 'Unable to select project')
      const refreshed = await authenticatedFetch('/api/projects').then(result => result.json()) as { items?: Array<{ id: string; name: string; path: string; branch: string; clean: boolean }> }
      const loadedProjects = refreshed.items ?? []
      setWorkspaceProjects(loadedProjects)
      const project = loadedProjects.find(item => item.id === body.id)
      if (!project) throw new Error('Selected project is unavailable')
      switchToProject(project)
      setProjectPickerOpen(false)
    }).catch(error => setProjectPickerError(error instanceof Error ? error.message : 'Unable to select project'))
  }

  const removeProject = (project: { id: string; name: string }) => {
    if (!window.confirm(`Remove ${project.name} from Relay? Your repository and Codex history will not be deleted.`)) return
    void authenticatedFetch(`/api/projects/${project.id}`, { method: 'DELETE' }).then(async response => {
      if (!response.ok) { const body = await response.json() as { error?: string }; throw new Error(body.error ?? 'Unable to remove workspace') }
      const refreshed = await authenticatedFetch('/api/projects').then(result => result.json()) as { items?: Array<{ id: string; name: string; path: string; branch: string; clean: boolean }> }
      const loadedProjects = refreshed.items ?? []
      setWorkspaceProjects(loadedProjects)
      if (activeProjectIdRef.current === project.id) {
        const fallback = loadedProjects[0]
        sessionStorage.removeItem('relay-active-project-id')
        if (fallback) switchToProject(fallback)
        else { setLocalProject(null); setTasks([]); setLoading(false) }
      }
    }).catch(error => notify(error instanceof Error ? error.message : 'Unable to remove workspace'))
  }

  const activeTaskId = tasks[activeTask]?.id
  const activeLiveEvents = useMemo(() => activeTaskId ? liveEvents.filter(event => event.taskId === activeTaskId) : [], [activeTaskId, liveEvents])
  const activeExecutionLogs = useMemo(() => executionLogs(activeLiveEvents), [activeLiveEvents])
  // Keep older Codex-only turns, then use timestamped Relay events from the
  // first shared user message onward. This avoids both losing history and
  // appending duplicated older assistant replies at the end.
  const timeline = useMemo(() => chatMessagesWithUsage(mergeSessionTimeline(sessionHistory, activeLiveEvents)), [sessionHistory, activeLiveEvents])
  const chatMessages = useMemo(() => [
    ...timeline.slice(-visibleChatCount),
    ...outbox.filter(message => message.taskId === activeTaskId),
  ], [timeline, visibleChatCount, outbox, activeTaskId])
  const selectedTask = tasks[activeTask]
  const taskControlProps: TaskControlProps | null = selectedTask ? {
    actions: composerActionsRef,
    agent: selectedTask.agent,
    accounts: agentAccounts,
    accountId: selectedTask.accountId ?? (selectedTask.agent === 'Claude' ? 'claude-default' : 'codex-default'),
    language,
    models: agentModels,
    model: agentModel,
    modelDisabled: selectedTask.state === 'running' || selectedTask.state === 'waiting_for_approval' || agentModels.length === 0,
    agentSwitchDisabled: selectedTask.state === 'running' || selectedTask.state === 'waiting_for_approval',
    effortOptions: agentReasoningOptions,
    effort: agentEffort,
    effortDisabled: selectedTask.state === 'running' || selectedTask.state === 'waiting_for_approval',
    onEffortChange: changeTaskEffort,
  } : null

  const zh = language === 'zh'
  const projectPicker = projectPickerOpen && <div className="modal-backdrop" onClick={() => setProjectPickerOpen(false)}><div className="modal project-picker" onClick={event => event.stopPropagation()}><div className="modal-header"><div><span className="eyebrow">{zh ? '本地项目' : 'LOCAL PROJECT'}</span><h2>{zh ? '选择 Git 仓库' : 'Choose a Git repository'}</h2></div><button className="icon-btn" aria-label={zh ? '关闭' : 'Close'} onClick={() => setProjectPickerOpen(false)}><X size={18} /></button></div><p className="picker-path">{directory?.path ?? (zh ? '加载中…' : 'Loading…')}</p>{directory?.parent && <button className="parent-directory" onClick={() => browseDirectory(directory.parent ?? undefined)}>← {zh ? '返回上级目录' : 'Parent folder'}</button>}{projectPickerError && <p className="picker-error">{projectPickerError}</p>}<div className="directory-list">{directory?.items.map(item => <div className="directory-row" key={item.path}><button className="directory-open" onClick={() => browseDirectory(item.path)}><FolderGit2 size={16} /><span>{item.name}</span>{item.isGit && <small>Git repository</small>}</button>{item.isGit && <button className="secondary-btn" onClick={() => selectProject(item.path)}>{zh ? '选择' : 'Select'}</button>}</div>)}</div><p className="picker-hint">{zh ? '点击文件夹浏览目录，选择 Git 仓库后即可加载本地会话。' : 'Choose a Git repository to load its local Codex session history.'}</p></div></div>
  if (loading && !localProject) return <div className="loading-screen">{zh ? '正在加载本地任务…' : 'Loading local tasks…'}</div>
  if (!localProject) return <div className="loading-screen"><div className="empty-home">
    <img src="/relay-mark.svg" width="64" alt="Relay" />
    <h1>{zh ? '选择本地项目' : 'Choose a local project'}</h1>
    <p>{zh ? '打开 Git 仓库，继续历史会话或开始新任务。' : 'Open a Git repository to resume a session or start a task.'}</p>
    <button className="primary-btn" onClick={openProjectPicker}><Plus size={16} /> {zh ? '选择项目' : 'Choose project'}</button>
  </div>{projectPicker}</div>
  const terminalOpen = terminalProjectId === localProject.id
  const runningCount = tasks.filter(task => task.state === 'running').length
  const chooseTask = (index: number) => {
    taskPicker.current?.close()
    if (terminalOpen) closeTerminal()
    closeDrawer()
    setActiveView('projects')
    activateTask(index)
  }
  const taskLink = (task: Task, index: number, showStatus = false) => (
    <button key={task.id ?? index} className="task-link" title={task.title} onClick={() => chooseTask(index)}
      aria-current={activeView === 'projects' && !terminalOpen && index === activeTask ? 'true' : undefined}>
      {task.state === 'running' ? <TaskActivity /> : <MessageSquare size={15} />}
      <span className="task-link-text">
        <span>{task.title}</span>
        <span className="task-link-meta">
          {task.lastMessageAt != null && <TaskMessageTime timestamp={task.lastMessageAt} language={language} />}
          {(showStatus || task.state === 'running' || task.state === 'waiting_for_approval' || task.state === 'failed') &&
            <small className={task.state}>{statusLabel(task.state)}</small>}
        </span>
      </span>
    </button>
  )
  const query = taskQuery.trim().toLowerCase()
  const matches = taskSearchOpen ? recentIndices.filter(index => tasks[index].title.toLowerCase().includes(query)) : []
  const terminalLabel = zh ? '打开终端' : 'Open terminal'
  const historyLabel = zh ? '历史记录' : 'History'


  return <div className={`app-shell reading-${readingSize}${taskMaximized ? ' task-maximized' : ''}${sidebarOpen ? '' : ' sidebar-collapsed'}`}>
    <header className="topbar">
      <div className="brand">
        <img src="/relay-mark.svg" alt="" width="40" />Relay<span className="brand-version">v{__RELAY_VERSION__}</span>
        <button className="icon-btn sidebar-toggle" onClick={() => setSidebarOpen(current => !current)} aria-label={sidebarOpen ? 'Collapse workspace sidebar' : 'Expand workspace sidebar'} title={sidebarOpen ? 'Collapse workspace' : 'Expand workspace'}><PanelLeft size={18} /></button>
      </div>
      <div className="topbar-center">
        <div className="topbar-machine" title={machineName}><Laptop size={15} /><span>{machineName}</span><ChevronRight size={13} /></div>
        <div className="topbar-project" title={localProject.path} role="status" aria-label={zh ? '当前项目' : 'Current project'}>
          <FolderGit2 size={16} /><span dir="auto">{localProject.name}</span>
        </div>
      </div>
      {activeAgent === 'Claude'
        ? claudeRateLimit && <RateLimitStatus rateLimit={claudeRateLimit} agent="Claude" language={language} />
        : rateLimit && <RateLimitStatus rateLimit={rateLimit} agent="Codex" language={language} />}
      <div className="topbar-actions"><div className="settings-menu" ref={settingsMenuRef}><button className="icon-btn" onClick={() => setSettingsOpen(current => !current)} aria-label={zh ? '显示设置' : 'Display settings'} aria-expanded={settingsOpen}><Settings size={18} /></button>{settingsOpen && <div className="settings-popover"><span className="eyebrow">{text.readingSize}</span><div className="size-options">{(['small', 'medium', 'large'] as const).map(size => <button key={size} className={readingSize === size ? 'active' : ''} onClick={() => setReadingSize(size)}>{sizeLabel(size)}</button>)}</div><span className="eyebrow settings-approval-label">{language === 'zh' ? '审批' : 'APPROVALS'}</span><label className="sound-toggle auto-approval-toggle"><input type="checkbox" checked={autoApproveConfirmations} onChange={event => setAutoApproval(event.target.checked)} /><span>{text.autoApproval}</span></label><p className="auto-approval-help">{text.autoApprovalHelp}</p><label className="sound-toggle auto-approval-toggle"><input type="checkbox" checked={autoAcceptDefaultMcpForms} onChange={event => setAutoAcceptDefaultForms(event.target.checked)} /><span>{text.autoAcceptDefaultForms}</span></label><p className="auto-approval-help">{text.autoAcceptDefaultFormsHelp}</p><span className="eyebrow settings-provider-label">DEEPSEEK</span><p className="provider-status">{deepseekStatus.configured ? (deepseekStatus.source === 'environment' ? (language === 'zh' ? `使用环境变量 ${deepseekStatus.keyHint}` : `Using environment key ${deepseekStatus.keyHint}`) : (language === 'zh' ? `已设置 ${deepseekStatus.keyHint}` : `Key set ${deepseekStatus.keyHint}`)) : (language === 'zh' ? '未设置 API Key' : 'No API key set')}</p><form className="provider-key-form" onSubmit={event => { event.preventDefault(); if (deepseekKeyDraft.trim()) saveDeepseekKey(deepseekKeyDraft.trim()) }}><input type="password" autoComplete="off" spellCheck={false} placeholder="sk-…" aria-label="DeepSeek API key" value={deepseekKeyDraft} onChange={event => setDeepseekKeyDraft(event.target.value)} /><button className="secondary-btn" type="submit" disabled={deepseekSaving || !deepseekKeyDraft.trim()}>{language === 'zh' ? '保存' : 'Save'}</button></form>{deepseekStatus.source === 'relay' && <button className="secondary-btn provider-key-clear" disabled={deepseekSaving} onClick={() => saveDeepseekKey(null)}>{language === 'zh' ? '清除 Key' : 'Remove key'}</button>}<p className="auto-approval-help provider-help">{language === 'zh' ? '仅保存在本机 ~/.relay-web，设置后可在模型列表中选择 DeepSeek。' : 'Stored only on this Mac in ~/.relay-web. DeepSeek models then appear in the model list.'}</p><span className="eyebrow settings-provider-label">{language === 'zh' ? '切换 AGENT' : 'AGENT HANDOFF'}</span><label className="sound-toggle auto-approval-toggle"><input type="checkbox" checked={checkpointsEnabled} disabled={deepseekSaving} onChange={event => saveProviderSettings({ checkpointsEnabled: event.target.checked }, event.target.checked ? (language === 'zh' ? '已开启交接检查点' : 'Handoff checkpoints on') : (language === 'zh' ? '已关闭交接检查点' : 'Handoff checkpoints off'))} /><span>{language === 'zh' ? '让 Agent 记录进度检查点' : 'Agents keep a progress checkpoint'}</span></label><p className="auto-approval-help">{language === 'zh' ? '切换 Agent 时总会附带 Relay 记录的事实（不花模型 token）。开启后 Agent 还会在工作中维护一份进度笔记，交接更完整，但会额外消耗 token。' : 'Switching agents always includes the facts Relay recorded (no model tokens). With this on, agents also keep a progress note while working: a richer handoff for extra tokens.'}</p><span className="eyebrow settings-provider-label">{language === 'zh' ? '网络代理' : 'HTTP PROXY'}</span><p className="provider-status">{proxyStatus.url ? (language === 'zh' ? `已使用 ${proxyStatus.url}` : `Using ${proxyStatus.url}`) : (language === 'zh' ? '未设置代理' : 'No proxy')}</p><form className="provider-key-form" onSubmit={event => { event.preventDefault(); if (proxyDraft.trim()) saveHttpProxy(proxyDraft.trim()) }}><input type="text" autoComplete="off" spellCheck={false} placeholder="http://127.0.0.1:7890" aria-label="HTTP proxy" value={proxyDraft} onChange={event => setProxyDraft(event.target.value)} /><button className="secondary-btn" type="submit" disabled={deepseekSaving || !proxyDraft.trim()}>{language === 'zh' ? '保存' : 'Save'}</button></form>{proxyStatus.systemProxy && proxyStatus.systemProxy !== proxyStatus.url && <button className="secondary-btn provider-key-clear" disabled={deepseekSaving} onClick={() => saveHttpProxy(proxyStatus.systemProxy)}>{language === 'zh' ? `使用系统代理 ${proxyStatus.systemProxy}` : `Use system proxy ${proxyStatus.systemProxy}`}</button>}{proxyStatus.url && <button className="secondary-btn provider-key-clear" disabled={deepseekSaving} onClick={() => saveHttpProxy(null)}>{language === 'zh' ? '清除代理' : 'Remove proxy'}</button>}<p className="auto-approval-help provider-help">{language === 'zh' ? 'Relay 作为后台服务运行，不会继承终端里的代理变量；Claude 和 Codex 的请求会走这里设置的代理。' : 'Relay runs as a background service and does not inherit your shell proxy. Claude and Codex traffic uses this proxy.'}</p><span className="eyebrow settings-sound-label">{text.completionSound}</span><label className="sound-toggle"><input type="checkbox" checked={completionSoundEnabled} onChange={event => setCompletionSoundEnabled(event.target.checked)} /><span>{text.soundEnabled}</span></label><label className="sound-toggle"><input type="checkbox" checked={quotaResetSoundEnabled} onChange={event => setQuotaResetSoundEnabled(event.target.checked)} /><span>{text.quotaResetSoundEnabled}</span></label><label className="sound-style"><span>{text.soundStyle}</span><select value={completionSound} onChange={event => setCompletionSound(event.target.value as CompletionSound)} disabled={!completionSoundEnabled && !quotaResetSoundEnabled}><option value="chime">{text.chimeSound}</option><option value="bell">{text.bellSound}</option><option value="digital">{text.digitalSound}</option></select></label><label className="sound-volume"><span>{text.volume}<output>{completionSoundVolume}%</output></span><input type="range" min="0" max="100" step="5" value={completionSoundVolume} onChange={event => setCompletionSoundVolume(Number(event.target.value))} disabled={!completionSoundEnabled && !quotaResetSoundEnabled} /></label><button className="secondary-btn sound-preview" onClick={() => playCompletionTone()} disabled={!completionSoundEnabled}>{text.previewSound}</button><span className="eyebrow settings-language-label">{text.language}</span><div className="language-options"><button className={language === 'zh' ? 'active' : ''} onClick={() => setLanguage('zh')}>中文</button><button className={language === 'en' ? 'active' : ''} onClick={() => setLanguage('en')}>English</button></div></div>}</div></div>
    </header>

    <div className="workspace">
      <aside className={`sidebar ${sidebarOpen ? 'is-open' : ''}`}>
        <nav className="side-nav"><button className={`nav-item ${activeView === 'overview' ? 'active' : ''}`} onClick={showOverview}><Laptop size={16} /> {text.overview}</button><button className={`nav-item ${activeView === 'projects' ? 'active' : ''}`} onClick={() => { setActiveView('projects'); closeDrawer() }}><FolderGit2 size={16} /> {text.projects} <span className="nav-count">{workspaceProjects.length}</span></button><button className={`nav-item ${activeView === 'images' ? 'active' : ''}`} onClick={() => { setActiveView('images'); closeDrawer() }}><Images size={16} /> {language === 'zh' ? '图片' : 'Images'}</button><button className={`nav-item ${activeView === 'memory' ? 'active' : ''}`} onClick={() => { setActiveView('memory'); closeDrawer() }}><Brain size={16} /> {language === 'zh' ? '共享记忆' : 'Memory'}</button></nav>
        <nav className="side-nav side-nav-settings"><button className={`nav-item ${activeView === 'agents' ? 'active' : ''}`} onClick={() => { setActiveView('agents'); closeDrawer() }}><Bot size={16} /> {language === 'zh' ? 'Agent 设置' : 'Agent settings'}</button></nav>
        <div className="project-label"><button className="workspace-toggle" onClick={() => setProjectsExpanded(current => !current)} aria-expanded={projectsExpanded}><ChevronDown size={14} className={projectsExpanded ? '' : 'is-collapsed'} /><span className="eyebrow">{text.workspaces}</span><span className="workspace-count">{workspaceProjects.length}</span></button><button className="tiny-add" onClick={openProjectPicker} aria-label={zh ? '添加项目' : 'Add project'} title={zh ? '添加项目' : 'Add project'}><Plus size={14} /></button></div>
        {projectsExpanded && <div className="project-list">{workspaceProjects.map(project => <div className={`project-row ${project.id === localProject?.id ? 'active' : ''}`} key={project.path}><button className="project" onClick={() => { if (project.id !== localProject.id) switchToProject(project); else { setActiveView('projects'); closeDrawer() } }}><span className="repo-icon"><Code2 size={15} /></span><span><strong>{project.name}</strong><small>{project.branch} · {project.clean ? (zh ? '无更改' : 'clean') : (zh ? '有更改' : 'changed')}</small></span>{project.id === localProject?.id && <ChevronRight size={14} />}</button>{workspaceProjects.length > 1 && <button className="remove-project" onClick={() => removeProject(project)} aria-label={`Remove ${project.name}`} title="Remove workspace"><X size={13} /></button>}</div>)}</div>}
        {tasks.length > 0 && <section className="recent-links">
          <div className="project-label">
            <span className="eyebrow">{text.recentTasks}</span>
            {runningCount > 0 && <span className="active-task-count">{runningCount} {text.running}</span>}
            <button className="icon-btn" onClick={() => setTaskSearchOpen(true)} aria-label={text.searchTasks}><Search size={16} /></button>
          </div>
          {recentIndices.slice(0, 6).map(index => taskLink(tasks[index], index))}
          {tasks.length > 6 && <button className="all-tasks" onClick={() => setTaskSearchOpen(true)}>{zh ? '全部任务' : 'All tasks'} ({tasks.length}) <ChevronRight size={14} /></button>}
        </section>}
      </aside>
      {sidebarOpen && <button className="sidebar-backdrop" onClick={() => setSidebarOpen(false)} aria-label="Close workspace menu" />}

      <main className={`main-content${activeView === 'agents' ? ' agent-view' : ''} ${activeView === 'projects' ? `project-main-content${taskMaximized ? ' task-maximized' : ''}` : ''}`}>
        {loading && activeView === 'projects' ? <p className="environment-loading" role="status">{zh ? '正在加载本地任务…' : 'Loading local tasks…'}</p>
          : activeView === 'overview' ? <section className="environment-page"><div className="content-header"><div className="breadcrumbs"><span className="muted">{text.overview}</span><ChevronRight size={14} /><strong>Local environment</strong></div><button className="secondary-btn" onClick={loadEnvironment}>Refresh</button></div><section className="project-hero"><div><span className="eyebrow">LOCAL AGENT SETUP</span><h1>Codex & Claude environment</h1><p className="path">Inspect the tools Relay uses on this Mac. Installation runs only when you choose it.</p></div></section>{environmentLoading && !environment ? <p className="environment-loading">Checking local tools…</p> : <><div className="environment-grid">{environment?.tools.map(tool => <EnvironmentCard key={tool.id} tool={tool} zh={language === 'zh'} install={installTool} />)}</div><section className="environment-requirements"><span className="eyebrow">REQUIREMENTS</span>{environment?.requirements.map(item => <div key={item.label}><span>{item.label}</span><strong className={item.installed ? 'ok' : 'missing'}>{item.installed ? item.version ?? 'Ready' : 'Missing'}</strong></div>)}</section><p className="environment-note">After installation, sign in in a local terminal with <code>codex login</code> or the Claude sign-in command from Agent accounts. Relay does not store your credentials.</p>{environmentError && <p className="environment-error">{environmentError}</p>}</>}</section> : activeView === 'memory' ? (localProject ? <MemoryPanel key={localProject.id} projectId={localProject.id} projectName={localProject.name} language={language} reloadKey={memoryReloadKey} notify={notify} /> : <section className="memory-page"><p className="environment-loading">{language === 'zh' ? '请先选择一个项目' : 'Choose a project first'}</p></section>) : activeView === 'images' ? <ProjectImagesPanel projectId={localProject.id} projectName={localProject.name} language={language} notify={notify} /> : <>
        <header className="content-header project-content-header">
          <div className="project-info">
            <div className="project-name">
              <h1 title={localProject.name}>{localProject.name}</h1>
              <span className="branch-name" title={localProject.branch}><GitBranch size={13} />{localProject.branch || '—'}</span>
              <small className={localProject.clean ? 'clean' : 'changed'}>{localProject.clean ? (zh ? '无更改' : 'Clean') : (zh ? '有更改' : 'Changed')}</small>
            </div>
            <p className="path" title={localProject.path}>{localProject.path}</p>
          </div>
          <div className="header-actions">
            <button className="secondary-btn" onClick={() => setTerminalProjectId(localProject.id)} disabled={terminalOpen} aria-label={terminalLabel} title={terminalLabel}><TerminalSquare size={16} /><span>{terminalLabel}</span></button>
            <button className="secondary-btn" onClick={() => void openDeletedTasks()} aria-label={historyLabel} title={historyLabel}><Archive size={16} /><span>{historyLabel}</span></button>
            <button className="primary-btn" onClick={() => setNewTaskOpen(true)}><Plus size={17} />{text.newTask}</button>
          </div>
        </header>
        {terminalOpen ? <div className="task-preview-workspace">
          <div className="task-preview">
            <div className="preview-top">
              <h3>{language === 'zh' ? '终端' : 'Terminal'} · {localProject.name}</h3>
              <div className="preview-actions">
                <button className="secondary-btn" onClick={closeTerminal}>{language === 'zh' ? '返回任务' : 'Back to tasks'}</button>
                <button className="icon-btn" onClick={toggleTaskMaximized} aria-label={taskMaximized
                  ? (language === 'zh' ? '还原终端窗口' : 'Restore terminal window')
                  : (language === 'zh' ? '最大化终端窗口' : 'Maximize terminal window')}>
                  {taskMaximized ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
                </button>
              </div>
            </div>
            <Suspense fallback={<p role="status">{language === 'zh' ? '正在加载终端…' : 'Loading terminal…'}</p>}>
              <ProjectTerminal key={localProject.id} projectId={localProject.id} language={language} />
            </Suspense>
          </div>
        </div> : tasks[activeTask] ? <>
        <div className="task-preview-workspace" ref={executionWorkspaceRef}>
            {!executionLogsCollapsed && <><button className="execution-log-backdrop" onClick={collapseExecutionLogs} aria-label={language === 'zh' ? '关闭执行日志' : 'Close execution logs'} /><aside ref={executionLogSidebarRef} className="execution-log-sidebar" style={{ width: executionLogWidth }}><ExecutionLogPanel key={activeTaskId} logs={activeExecutionLogs} taskState={tasks[activeTask].state} statusLabel={statusLabel(tasks[activeTask].state)} language={language} onCollapse={collapseExecutionLogs} /></aside><div className="execution-log-resize" role="separator" tabIndex={0} aria-valuemin={220} aria-valuemax={Math.floor((executionWorkspaceRef.current?.clientWidth ?? window.innerWidth) / 2)} aria-valuenow={executionLogWidth} aria-orientation="vertical" aria-label={language === 'zh' ? '调整日志栏宽度' : 'Resize execution log panel'} onPointerDown={event => { resizingExecutionLogs.current = true; pendingExecutionLogWidth.current = executionLogWidth; event.currentTarget.setPointerCapture(event.pointerId) }} onPointerMove={event => { if (resizingExecutionLogs.current) resizeExecutionLogsTo(event.clientX) }} onPointerUp={event => finishExecutionLogResize(event.clientX)} onPointerCancel={() => finishExecutionLogResize()} onKeyDown={event => { if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return; event.preventDefault(); const maxWidth = Math.floor((executionWorkspaceRef.current?.clientWidth ?? window.innerWidth) / 2); setExecutionLogWidth(width => Math.max(220, Math.min(maxWidth, width + (event.key === 'ArrowRight' ? 16 : -16)))) }} /> </>}
            <div className="task-preview">
            <div className="preview-top"><div className="preview-title">
              {taskMaximized && <span className="maximized-project-name">{localProject.name}</span>}
              <h3><button className="task-picker-trigger" onClick={() => setTaskSearchOpen(true)} title={text.searchTasks} aria-haspopup="dialog">
                <ListFilter size={18} /><span>{selectedTask.title}</span><ChevronDown size={16} />
              </button></h3>
            </div><div className="preview-actions"><button className="execution-log-toggle" onClick={() => setExecutionLogsCollapsed(current => !current)} aria-expanded={!executionLogsCollapsed} title={language === 'zh' ? '显示或收起执行日志' : 'Show or hide execution logs'}><ScrollText size={15} />{language === 'zh' ? `日志 ${activeExecutionLogs.length}` : `Logs ${activeExecutionLogs.length}`}</button><button className="task-maximize-toggle" onClick={toggleTaskMaximized} aria-pressed={taskMaximized} aria-label={taskMaximized ? (language === "zh" ? "退出任务专注模式" : "Exit task focus mode") : (language === "zh" ? "最大化当前任务" : "Maximize current task")} title={taskMaximized ? (language === "zh" ? "退出专注模式（Esc）" : "Exit focus mode (Esc)") : (language === "zh" ? "最大化当前任务" : "Maximize current task")}>{taskMaximized ? <Minimize2 size={15} /> : <Maximize2 size={15} />}</button>{(tasks[activeTask].state === 'running' || tasks[activeTask].state === 'waiting_for_approval') && <button className="secondary-btn task-interrupt" onClick={() => interruptTask(tasks[activeTask])}><Square size={13} /> {language === 'zh' ? '中断' : 'Interrupt'}</button>}{tasks[activeTask].remoteSessionId && tasks[activeTask].state !== 'running' && tasks[activeTask].state !== 'waiting_for_approval' && <button className="secondary-btn task-interrupt task-compact" onClick={() => compactTask(tasks[activeTask])} title={language === 'zh' ? '把之前的对话总结成摘要，之后每轮读取的上下文更少。压缩本身会消耗一次额度。' : 'Summarize the conversation so later turns read less context. Compacting itself uses some quota.'}><Shrink size={13} /> {language === 'zh' ? '压缩上下文' : 'Compact'}</button>}<button className="icon-btn selected-task-delete" onClick={() => deleteTask(tasks[activeTask], activeTask)} disabled={tasks[activeTask].state === 'running' || tasks[activeTask].state === 'waiting_for_approval'} title={language === 'zh' ? '从 Relay 删除任务' : 'Remove task from Relay'} aria-label={language === 'zh' ? `删除 ${tasks[activeTask].title}` : `Delete ${tasks[activeTask].title}`}><Trash2 size={14} /></button></div></div>
            <div className="preview-agent"><span>{selectedTask.agent}</span>
              <span role="status" className={`status-badge ${selectedTask.state}`}>
                {selectedTask.state === 'running' && <TaskActivity />}
                {statusLabel(selectedTask.state)}
              </span>
              <TaskDuration task={tasks[activeTask]} language={language} />{tasks[activeTask].handoffTokens ? <span className="handoff-tokens" title={language === 'zh' ? '交接内容和检查点规则的估算 token' : 'Estimated tokens for handoffs and checkpoint rules'}>{language === 'zh' ? '交接' : 'Handoff'} ~{tasks[activeTask].handoffTokens.toLocaleString()} tokens</span> : null}
              <TaskContextMeter key={selectedTask.id} task={selectedTask} language={language} onToggle={enabled => toggleAutoCompact(selectedTask, enabled)} />
            </div>
            {(tasks[activeTask].pendingApprovals ?? []).map(approval => <ApprovalCard key={approval.id} approval={approval} agent={tasks[activeTask].agent} language={language} onRespond={response => respondToApproval(tasks[activeTask], approval.id, response)} />)}
            {projectInstructions && projectInstructions.taskId === tasks[activeTask].id && <ProjectInstructions
              key={`instructions-${projectInstructions.taskId}`} taskId={projectInstructions.taskId} status={projectInstructions.status}
              busy={activeHistoryTask.state === 'running' || activeHistoryTask.state === 'waiting_for_approval'}
              refreshKey={projectInstructions.refreshKey} refreshing={projectInstructions.refreshKey !== instructionRefreshKey}
              refreshFailed={projectInstructions.refreshFailed} onRefresh={() => setInstructionRefreshKey(key => key + 1)}
              language={language}
            />}
            <ChatTranscript key={`transcript-${tasks[activeTask].id}`} messages={chatMessages} project={localProject} agent={tasks[activeTask].agent} language={language} hasOlder={historyCursor != null || eventCursor != null || visibleChatCount < timeline.length} loadingOlder={historyLoading} onLoadOlder={loadOlderTaskHistory} />
            {tasks[activeTask].state === 'failed' && <div className="agent-switch-banner"><span>{language === 'zh' ? `${tasks[activeTask].agent} 没能完成这一轮（例如额度用完）。可以换另一个 Agent 接着做，进度会自动交接。` : `${tasks[activeTask].agent} could not finish this turn (for example, a usage limit). Another agent can continue with a handoff.`}</span><button className="primary-btn" onClick={() => switchAgent(tasks[activeTask].agent === 'Codex' ? 'Claude' : 'Codex')}>{language === 'zh' ? `切换到 ${tasks[activeTask].agent === 'Codex' ? 'Claude' : 'Codex'} 继续` : `Continue with ${tasks[activeTask].agent === 'Codex' ? 'Claude' : 'Codex'}`}</button></div>}
            {sent && <div className="sent-note"><span className="pulse" /> {zh ? '消息已发送' : `Message sent to ${selectedTask.agent}`}</div>}
            {taskControlProps && <TaskComposer {...taskControlProps} taskId={selectedTask.id ?? String(activeTask)}
              disabled={activeQuotaExhausted || selectedTask.compacting === true || selectedTask.state === 'waiting_for_approval'}
              quotaBlocked={activeQuotaExhausted} quotaModel={agentModel || (zh ? '当前模型' : 'Current model')}
              sendHint={text.sendHint} />}
            </div>
        </div></> : <div className="empty-session">
          <MessageSquare size={32} />
          <h2>{zh ? '开始第一个任务' : 'Start your first task'}</h2>
          <p>{zh ? '描述你想在这个项目里完成的工作，或从历史记录中继续。' : 'Describe what you want to do in this project or resume a previous session.'}</p>
          <button className="primary-btn" onClick={() => setNewTaskOpen(true)}><Plus size={16} />{text.newTask}</button>
        </div>}</>}
        {activeView === 'agents' && <AgentSettingsPage selectedId={newTaskAccountId} claudeContextWindow={claudeContextWindow} claudeAutoCompactPercent={claudeAutoCompactPercent} onSaveClaudeContext={change => saveProviderSettings(change, language === 'zh' ? 'Claude 上下文设置已保存，下次发送生效' : 'Claude context settings saved for the next turn')} accounts={agentAccounts} language={language} onAccountsChanged={setAgentAccounts} onUseAccount={account => { setNewTaskAgent(account.agent); setNewTaskAccountId(account.id); localStorage.setItem(`relay-${account.agent.toLowerCase()}-account`, account.id); setModelsReloadKey(key => key + 1); notify(language === 'zh' ? `新任务将使用 ${account.name}` : `New tasks will use ${account.name}`) }} deepseekStatus={deepseekStatus} deepseekKeyDraft={deepseekKeyDraft} onDeepseekKeyDraftChange={setDeepseekKeyDraft} onSaveDeepseekKey={saveDeepseekKey} localModelStatus={localModelStatus} onSaveLocalModel={saveLocalModel} localRegressionEnabled={localRegressionEnabled} onLocalRegressionChange={enabled => saveProviderSettings({ localRegressionEnabled: enabled }, enabled ? (language === 'zh' ? '已开启本地提交前回归' : 'Local pre-commit regression enabled') : (language === 'zh' ? '已关闭本地提交前回归' : 'Local pre-commit regression disabled'))} providerSaving={deepseekSaving} checkpointsEnabled={checkpointsEnabled} onCheckpointsChange={enabled => saveProviderSettings({ checkpointsEnabled: enabled }, enabled ? (language === 'zh' ? '已开启交接检查点' : 'Handoff checkpoints on') : (language === 'zh' ? '已关闭交接检查点' : 'Handoff checkpoints off'))} />}
      </main>
    </div>
    {taskSearchOpen && <dialog className="task-picker" ref={taskPicker} aria-label={text.searchTasks} onClose={() => { setTaskSearchOpen(false); setTaskQuery('') }}
      onClick={event => { if (event.target === event.currentTarget) event.currentTarget.close() }}>
      <div>
        <div className="task-search">
          <Search size={18} />
          <input autoFocus value={taskQuery} onChange={event => setTaskQuery(event.target.value)} placeholder={text.searchTasks}
            onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && matches.length) chooseTask(matches[0]) }} />
          <button onClick={() => taskPicker.current?.close()} aria-label={zh ? '关闭' : 'Close'}><X size={18} /></button>
        </div>
        <div className="task-results">
          {matches.map(index => taskLink(tasks[index], index, true))}
          {!matches.length && <p>{zh ? '没有找到匹配的任务' : 'No matching tasks'}</p>}
        </div>
      </div>
    </dialog>}
    {recoverTasksModal}
    {projectPicker}
    {newTaskOpen && <div className="modal-backdrop" onClick={() => setNewTaskOpen(false)}><div className="modal" onClick={event => event.stopPropagation()}><div className="modal-header"><div><span className="eyebrow">{localProject.name}</span><h2>{zh ? '新建任务' : 'Start a task'}</h2></div><button className="icon-btn" onClick={() => setNewTaskOpen(false)} aria-label={language === 'zh' ? '关闭' : 'Close'}><X size={18} /></button></div><label>Agent<select value={newTaskAgent} onChange={event => setNewTaskAgent(event.target.value as AgentName)}><option>Codex</option><option>Claude</option></select></label><label>{language === 'zh' ? '账号' : 'Account'}<select aria-label={language === 'zh' ? '账号' : 'Account'} value={newTaskAccountId} disabled={!agentAccounts.some(account => account.agent === newTaskAgent)} onChange={event => { const accountId = event.target.value; setNewTaskAccountId(accountId); localStorage.setItem(`relay-${newTaskAgent.toLowerCase()}-account`, accountId) }}>{agentAccounts.filter(account => account.agent === newTaskAgent).map(account => <option key={account.id} value={account.id}>{account.name}</option>)}</select></label>{newTaskAgent === 'Codex' ? <><label>{zh ? '模型' : 'Model'}<select value={selectedModel} disabled={!models.length} onChange={event => setSelectedModel(event.target.value)}>{models.map(model => <option key={model.model} value={model.model}>{model.displayName || model.model}</option>)}</select></label><label>{zh ? '推理强度' : 'Reasoning level'}<select value={selectedEffort} disabled={!reasoningOptions.length} onChange={event => setSelectedEffort(event.target.value)}>{reasoningOptions.map(option => <option key={option.reasoningEffort} value={option.reasoningEffort}>{option.reasoningEffort}</option>)}</select></label></> : <><label>{zh ? '模型' : 'Model'}<select value={claudeModel} disabled={!claudeModels.length} onChange={event => setSelectedClaudeModel(event.target.value)}>{claudeModels.map(model => <option key={model.model} value={model.model}>{model.displayName || model.model}</option>)}</select></label><label>{zh ? '推理强度' : 'Reasoning level'}<select value={claudeEffort} disabled={!claudeReasoningOptions.length} onChange={event => setSelectedClaudeEffort(event.target.value)}>{claudeReasoningOptions.map(option => <option key={option.reasoningEffort} value={option.reasoningEffort}>{option.reasoningEffort}</option>)}</select></label></>}<button className="secondary-btn" onClick={() => { setNewTaskOpen(false); void openDeletedTasks() }}><Archive size={15} /> {language === 'zh' ? '从历史会话继续' : 'Continue from history'}</button><TaskDescription zh={zh} label={text.task} autoFocus disabled={newTaskQuotaExhausted} value={newTaskTitle} onChange={event => setNewTaskTitle(event.target.value)} placeholder={zh ? `描述你想让 ${newTaskAgent} 完成的工作…` : `Describe what you want ${newTaskAgent} to do…`} /><div className="modal-actions"><button className="secondary-btn" onClick={() => setNewTaskOpen(false)}>{text.cancel}</button><button className="primary-btn" disabled={newTaskQuotaExhausted} onClick={createTask}><Zap size={15} /> {zh ? '开始任务' : 'Start task'}</button></div></div></div>}
    {notice && <div className="demo-toast"><span className="pulse" /> {notice}{noticeAction && <button className="toast-action" onClick={noticeAction.run}>{noticeAction.label}</button>}</div>}
  </div>
}

export default App
