import { useState } from 'react'
import { authenticatedFetch } from './services/auth'
import './account-cache.css'

type Summary = { count: number; bytes: number }
type Preview = Summary & { revision: string }
type Result = Summary & { skipped: number }

const size = (bytes: number) => bytes < 1000 ? `${bytes} B`
  : bytes < 1e6 ? `${(bytes / 1000).toFixed(1)} KB` : `${(bytes / 1e6).toFixed(1)} MB`

export function AccountCache({ zh }: { zh: boolean }) {
  const [days, setDays] = useState(30)
  const [busy, setBusy] = useState(false)
  const [summary, setSummary] = useState<Preview | Result>()
  const [error, setError] = useState('')
  const preview = summary && 'revision' in summary ? summary : undefined

  async function run(revision?: string) {
    setBusy(true)
    setError('')
    setSummary(undefined)
    try {
      const response = await authenticatedFetch('/api/settings/account-cache' + (revision ? '/clear' : ''), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ days, revision }),
      })
      if (response.status === 409) {
        setError(zh ? '缓存已变化，请重新预览。' : 'Cache changed. Preview again.')
        return
      }
      if (!response.ok) throw new Error()
      setSummary(await response.json())
    } catch {
      setError(zh ? '无法获取结果，请重新预览。' : 'Could not get the result. Preview again.')
    } finally { setBusy(false) }
  }

  return <section className="account-cache">
    <h3>{zh ? '清理缓存' : 'Clear cache'}</h3>
    <p>{zh ? '仅清理 Relay 管理的 Codex 账号目录中可重新下载的插件目录和工具缓存，包含已移除账号。保留对话、项目和登录信息。'
      : 'Only downloadable plugin catalog and tool caches in Relay-managed Codex folders, including removed accounts. Chats, projects and credentials are kept.'}</p>
    <div className="cache-actions">
      <label>{zh ? '距上次修改' : 'Last modified'}
        <select disabled={busy} value={days} onChange={event => {
          setDays(Number(event.target.value))
          setSummary(undefined)
          setError('')
        }}>
          <option value={7}>{zh ? '超过一周（7 天）' : 'Over a week ago (7 days)'}</option>
          <option value={30}>{zh ? '超过一个月（30 天）' : 'Over a month ago (30 days)'}</option>
        </select>
      </label>
      <button className="secondary-btn" disabled={busy} onClick={() => void run()}>{zh ? '预览' : 'Preview'}</button>
    </div>
    <div role="status">
      {busy && (zh ? '处理中…' : 'Working…')}
      {error}
      {preview && (preview.count === 0 ? (zh ? '没有符合条件的缓存。' : 'No matching cache files.')
        : zh ? `可清理 ${preview.count} 个文件，约 ${size(preview.bytes)}。` : `${preview.count} files to clear, about ${size(preview.bytes)}.`)}
      {summary && 'skipped' in summary && (zh
        ? `已清理 ${summary.count} 个文件（${size(summary.bytes)}），跳过 ${summary.skipped} 个。`
        : `Cleared ${summary.count} files (${size(summary.bytes)}). Skipped ${summary.skipped}.`)}
    </div>
    {preview && preview.count > 0 && <div className="cache-actions">
      <button className="primary-btn" onClick={() => void run(preview.revision)}>{zh ? '确认清理' : 'Confirm cleanup'}</button>
      <button className="secondary-btn" onClick={() => setSummary(undefined)}>{zh ? '取消' : 'Cancel'}</button>
    </div>}
  </section>
}
