import { memo, useEffect, useState } from 'react'
import type { Task } from './services/agentService'

export function TaskActivity() {
  return <span className="task-activity" aria-hidden="true"><i /><i /><i /><i /></span>
}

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
