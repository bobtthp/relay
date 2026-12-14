import { memo, useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, Check, ChevronRight, CircleAlert, Copy, FileDiff, FlaskConical, Info, ScrollText, Search, Terminal, TriangleAlert, Wrench, WrapText } from 'lucide-react'
import type { executionLogs, TranscriptMessage } from './services/chatTranscript'
import type { Task } from './services/agentService'
import './execution-log.css'

const labels = {
  command: ['Command', '命令'], test: ['Test', '测试'], warning: ['Warning', '警告'],
  error: ['Error', '错误'], status: ['Status', '状态'], change: ['Changes', '文件变更'], tool: ['Tool', '工具'],
}
const icons = { command: Terminal, test: FlaskConical, warning: TriangleAlert, error: CircleAlert, status: Info, change: FileDiff, tool: Wrench }
type Kind = keyof typeof labels
const kindOf = (log: TranscriptMessage) => log.logType ?? (log.eventType === 'error' ? 'error' : 'status')
const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })

function Diff({ text }: { text: string }) {
  return <>{text.split('\n').map((line, index) => {
    const tone = line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : line.startsWith('@@') ? 'hunk' : ''
    return <span key={index} className={tone}>{index ? '\n' : ''}{line}</span>
  })}</>
}

function LogBody({ log, zh }: { log: TranscriptMessage; zh: boolean }) {
  const [copy, setCopy] = useState<{ text: string; ok: boolean }>()
  const [wrap, setWrap] = useState(true)
  const command = log.text.match(/^(?:Running|Finished) command: ([\s\S]*?)(?: \(exit -?\d+\))?(?:\n\n|$)/)
  const output = command ? log.text.slice(command[0].length) : log.text
  const copyLog = async () => {
    try {
      await navigator.clipboard.writeText(log.text)
      setCopy({ text: log.text, ok: true })
    } catch { setCopy({ text: log.text, ok: false }) }
  }
  const copied = copy?.text === log.text ? copy.ok : undefined
  const wrapLabel = zh ? '自动换行' : 'Wrap lines'
  return <div className={wrap ? 'log-body' : 'log-body no-wrap'}>
    <div className="log-actions">
      <button aria-pressed={wrap} onClick={() => setWrap(!wrap)}><WrapText size={14} />{wrapLabel}</button>
      <button onClick={copyLog}>{copied ? <Check size={14} /> : <Copy size={14} />}
        {copied === undefined ? (zh ? '复制日志' : 'Copy log') : copied ? (zh ? '已复制' : 'Copied') : (zh ? '请手动选择复制' : 'Select text to copy')}</button>
    </div>
    {command && <pre className="log-command">{command[1]}</pre>}
    {output && <pre className="log-output">{kindOf(log) === 'change'
      ? output.split(/^```diff\n([\s\S]*?)\n```$/gm).map((part, i) => i % 2 ? <Diff key={i} text={part} /> : part)
      : output}</pre>}
  </div>
}

const Entry = memo(function Entry({ log, zh }: { log: TranscriptMessage; zh: boolean }) {
  const [open, setOpen] = useState(false)
  const entry = useRef<HTMLElement>(null)
  const kind = kindOf(log)
  const Icon = icons[kind]
  const time = Date.parse(log.createdAt ?? '')
  const firstLine = log.text.trimStart().split('\n', 1)[0]
  const exit = firstLine.match(/ \(exit (-?\d+)\)$/)
  const summary = firstLine.replace(/^(Running|Finished) command: /, '').replace(/ \(exit -?\d+\)$/, '')
  useLayoutEffect(() => {
    if (!open || !entry.current) return
    const node = entry.current
    const list = node.parentElement!
    const offset = node.getBoundingClientRect().top - list.getBoundingClientRect().top
    if (offset < 0 || offset + node.offsetHeight > list.clientHeight) list.scrollTop += offset - 4
  }, [open])
  return <article ref={entry} className={`log-record ${kind}`}>
    <button className="log-toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <span className="log-meta"><Icon size={15} />{labels[kind][zh ? 1 : 0]}
        {exit ? <small>exit {exit[1]}</small> : log.progressState && <small>{log.progressState === 'running' ? (zh ? '开始' : 'Started') : (zh ? '结束' : 'Finished')}</small>}
        {Number.isFinite(time) && <time dateTime={log.createdAt}>{clock.format(time)}</time>}
        <ChevronRight size={15} className="log-chevron" />
      </span>
      {!open && <span className="log-preview">{summary}</span>}
    </button>
    {open && <LogBody log={log} zh={zh} />}
  </article>
})

export const ExecutionLogPanel = memo(function ExecutionLogPanel({ logs, taskState, statusLabel, language, onCollapse }: {
  logs: ReturnType<typeof executionLogs>
  taskState: Task['state']
  statusLabel: string
  language: 'en' | 'zh'
  onCollapse: () => void
}) {
  const zh = language === 'zh'
  const [filter, setFilter] = useState<'all' | 'issues' | Kind>('all')
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(100)
  const [following, setFollowing] = useState(true)
  const viewport = useRef<HTMLDivElement>(null)
  const search = query.trim().toLowerCase()
  const issues = (log: TranscriptMessage) => ['error', 'warning'].includes(kindOf(log))
  const visible = logs.filter(log => (filter === 'all' || (filter === 'issues' ? issues(log) : kindOf(log) === filter))
    && (!search || log.text.toLowerCase().includes(search)))
  const latest = visible.at(-1)
  useLayoutEffect(() => {
    const node = viewport.current
    if (node && following) node.scrollTop = node.scrollHeight
  }, [following, visible.length, latest?.id, latest?.text, filter, search])
  const searchLabel = zh ? '搜索日志' : 'Search logs'
  return <section className="execution-log-panel">
    <header className="execution-log-header">
      <div className="execution-log-title"><ScrollText size={16} /><strong>{zh ? '执行日志' : 'Execution log'}</strong>
        <span className="execution-log-count">{visible.length === logs.length ? logs.length : visible.length + '/' + logs.length}</span>
      </div>
      <button className="execution-log-collapse" onClick={onCollapse} aria-label={zh ? '收起执行日志' : 'Collapse execution logs'}><ChevronRight size={17} /></button>
    </header>
    <div className="log-toolbar">
      <label><Search size={15} /><input type="search" aria-label={searchLabel} placeholder={searchLabel} value={query} onChange={e => { setQuery(e.target.value); setFollowing(true) }} /></label>
      <select aria-label={zh ? '日志类型' : 'Log type'} value={filter} onChange={e => { setFilter(e.target.value as typeof filter); setFollowing(true) }}>
        <option value="all">{zh ? '全部' : 'All'}</option>
        <option value="issues">{zh ? '错误和警告' : 'Issues'} ({logs.filter(issues).length})</option>
        {Object.entries(labels).map(([key, label]) => <option value={key} key={key}>{label[zh ? 1 : 0]}</option>)}
      </select>
    </div>
    <div className="execution-log-list" ref={viewport} onScroll={event => {
      const node = event.currentTarget
      setFollowing(node.scrollHeight - node.scrollTop - node.clientHeight < 28)
    }}>
      {visible.length > limit && <button className="log-older" onClick={() => {
        setFollowing(false)
        setLimit(count => count + 100)
      }}>{zh ? '显示更早的日志' : 'Show earlier logs'}</button>}
      {visible.slice(-limit).map((log, index) => <Entry key={log.startId ?? log.id ?? index} log={log} zh={zh} />)}
      {!visible.length && <div className="execution-log-empty">{logs.length
        ? (zh ? '没有匹配的日志' : 'No matching logs')
        : (zh ? '此任务暂无执行日志' : 'No execution logs for this task yet.')}</div>}
    </div>
    <footer className="log-footer">
      <span className={`status-badge ${taskState}`}>{statusLabel}</span>
      {!following && <button onClick={() => setFollowing(true)}><ArrowDown size={14} />{zh ? '回到最新' : 'Latest'}</button>}
    </footer>
  </section>
})
