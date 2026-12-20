import { memo, useEffect, useState } from 'react'
import type { Task } from './services/agentService'

export function TaskActivity() {
  return <span className="task-activity" aria-hidden="true"><i /><i /><i /><i /></span>
}

const localTime = new Intl.DateTimeFormat('sv-SE', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

const fullTime = {
  en: new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'medium' }),
  zh: new Intl.DateTimeFormat('zh', { dateStyle: 'medium', timeStyle: 'medium' }),
}

export const TaskMessageTime = memo(function TaskMessageTime({ timestamp, language }: { timestamp: number; language: 'en' | 'zh' }) {
  const date = new Date(timestamp)
  const title = (language === 'zh' ? '最近对话 · ' : 'Last message · ') + fullTime[language].format(date)
  return <time dateTime={date.toISOString()} title={title}>{localTime.format(date)}</time>
})

export const TaskDuration = memo(function TaskDuration({ task, language }: { task: Task; language: 'en' | 'zh' }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (task.state !== 'running') return
    const ticker = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(ticker)
  }, [task.state])

  if (task.executionDurationMs == null) return <span className="task-duration">{language === 'zh' ? '用时 未记录' : 'Duration Not recorded'}</span>
  const startedAt = task.executionStartedAt ? Date.parse(task.executionStartedAt) : NaN
  const elapsed = task.executionDurationMs + (Number.isFinite(startedAt) && task.state === 'running' ? Math.max(0, now - startedAt) : 0)
  const seconds = Math.floor(elapsed / 1_000)
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  const duration = language === 'zh'
    ? days ? `${days}天${hours % 24}小时` : hours ? `${hours}小时${minutes % 60}分` : minutes ? `${minutes}分${seconds % 60}秒` : `${seconds}秒`
    : days ? `${days}d ${hours % 24}h` : hours ? `${hours}h ${minutes % 60}m` : minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`
  return <span className="task-duration">{language === 'zh' ? '用时' : 'Duration'} {duration}</span>
})

export function TaskContextMeter({ task, language, onToggle }: {
  task: Task
  language: 'en' | 'zh'
  onToggle: (enabled: boolean) => Promise<void>
}) {
  const [saving, setSaving] = useState(false)
  const zh = language === 'zh'
  const { usedTokens: used, windowTokens: capacity, estimated, threshold, thresholdPercent } = task.context ?? {}
  const percent = used != null && capacity ? Math.floor(used * 1000 / capacity) / 10 : null
  const format = (n?: number) => n == null ? '—' : n.toLocaleString('en-US')
  const limit = thresholdPercent != null ? thresholdPercent + '%' : threshold ? format(threshold) + ' tokens' : '80%'
  const hint = zh
    ? `Relay 在一轮完成且用量达到 ${limit} 时自动压缩，可能消耗额度。关闭后，模型自身仍可能压缩。`
    : `Relay compacts after a turn reaches ${limit}. This may use quota. The agent can still compact on its own when off.`
  return <div className="task-context">
    <span className="context-reading" title={zh ? '当前上下文已用 Token / 上下文窗口' : 'Current context tokens / context window'}>
      {zh ? '上下文' : 'Context'}
      {used == null && !capacity
        ? <span>{zh ? '待上报' : 'Awaiting usage'}</span>
        : <strong>{estimated && used != null && '≈'}{format(used)} / {format(capacity)} tokens</strong>}
      {percent != null && <>
        <progress value={Math.min(100, percent)} max={100} aria-label={zh ? '上下文占用' : 'Context used'} />
        <span>{percent}%</span>
      </>}
    </span>
    <label className="context-toggle" title={hint}>
      <input type="checkbox" role="switch" checked={task.autoCompact !== false} disabled={saving || !task.id}
        onChange={event => {
          setSaving(true)
          void onToggle(event.target.checked).finally(() => setSaving(false))
        }} />
      {zh ? '自动压缩' : 'Auto-compact'}{task.autoCompact !== false && <span>{limit}</span>}
    </label>
    {task.compacting && <span role="status">{zh ? '压缩中…' : 'Compacting…'}</span>}
  </div>
}
