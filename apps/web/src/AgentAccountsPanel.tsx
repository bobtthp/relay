import { useState } from 'react'
import { Check, Copy, Ellipsis, Plus, RefreshCw, Trash2, X } from 'lucide-react'
import { authenticatedFetch } from './services/auth'
import type { AgentAccount } from './services/apiAgentService'
import type { AgentName } from './services/agentService'

const copyText = async (value: string) => {
  try { await navigator.clipboard.writeText(value); return true } catch { /* Use the HTTP/Safari fallback below. */ }
  const input = document.createElement('textarea')
  input.value = value
  input.setAttribute('readonly', '')
  input.style.position = 'fixed'
  input.style.opacity = '0'
  document.body.appendChild(input)
  let copied = false
  try { input.select(); copied = document.execCommand('copy') } finally { input.remove() }
  return copied
}

type RateLimitWindow = { usedPercent: number; windowDurationMins?: number; resetsAt?: number }
type RateLimits = { primary?: RateLimitWindow | null; secondary?: RateLimitWindow | null }
type QuotaState = { loading?: boolean; limits?: RateLimits | null; error?: string }

const quotaWindowLabel = (window: RateLimitWindow, zh: boolean) => {
  const remaining = Math.round(Math.max(0, 100 - window.usedPercent))
  if (!window.resetsAt) return zh ? `${remaining}% 剩余 · 已重置，使用后开始计时` : `${remaining}% left · reset; starts on next use`
  const reset = new Date(window.resetsAt * 1_000)
  if (reset.getTime() <= Date.now()) return zh ? `${remaining}% 剩余 · 已到重置时间` : `${remaining}% left · reset time reached`
  return zh ? `${remaining}% 剩余 · ${reset.toLocaleString()} 重置` : `${remaining}% left · resets ${reset.toLocaleString()}`
}

export function AgentAccountsPanel({ accounts, language, selectedId, onChanged, onUse }: {
  accounts: AgentAccount[]
  language: 'en' | 'zh'
  selectedId: string
  onChanged: (accounts: AgentAccount[]) => void
  onUse: (account: AgentAccount) => void
}) {
  const [expanded, setExpanded] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const zh = language === 'zh'
  const [name, setName] = useState('')
  const [agent, setAgent] = useState<AgentName>('Codex')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [quotas, setQuotas] = useState<Record<string, QuotaState>>({})

  const reload = async () => {
    const response = await authenticatedFetch('/api/agent-accounts')
    if (!response.ok) throw new Error(zh ? '无法加载账号' : 'Unable to load accounts')
    onChanged(((await response.json()) as { items: AgentAccount[] }).items)
  }
  const add = async () => {
    if (!name.trim()) return
    setBusy(true); setMessage('')
    try {
      const response = await authenticatedFetch('/api/agent-accounts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, agent }) })
      const body = await response.json() as AgentAccount & { error?: string }
      if (!response.ok) throw new Error(body.error || (zh ? '添加失败' : 'Unable to add account'))
      setName('')
      await reload()
      setCreating(false)
      setExpanded(body.id)
      setMessage(zh ? `已添加 ${body.name}。复制登录命令，在终端完成登录。` : `${body.name} added. Copy the login command and sign in from Terminal.`)
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Unable to add account') }
    finally { setBusy(false) }
  }
  const remove = async (account: AgentAccount) => {
    if (!window.confirm(zh ? `移除账号配置“${account.name}”？登录目录会保留。` : `Remove ${account.name}? Its login directory will be kept.`)) return
    setBusy(true)
    try {
      const response = await authenticatedFetch(`/api/agent-accounts/${encodeURIComponent(account.id)}`, { method: 'DELETE' })
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string }
        throw new Error(body.error || (zh ? '移除失败' : 'Unable to remove account'))
      }
      await reload()
      setExpanded(null)
      setMessage(zh ? '已移除账号配置' : 'Account removed')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Unable to remove account')
    } finally { setBusy(false) }
  }
  const loadQuota = async (account: AgentAccount) => {
    setQuotas(current => ({ ...current, [account.id]: { ...current[account.id], loading: true, error: undefined } }))
    try {
      const query = new URLSearchParams({ accountId: account.id })
      if (account.agent === 'Claude') query.set('agent', 'Claude')
      const response = await authenticatedFetch(`/api/account/rate-limits?${query}`)
      const body = await response.json() as { rateLimits?: RateLimits | null; rateLimitsByLimitId?: Record<string, RateLimits>; error?: string }
      if (!response.ok) throw new Error(body.error || (zh ? '无法读取额度' : 'Unable to read quota'))
      const limits = account.agent === 'Codex' ? body.rateLimitsByLimitId?.codex ?? body.rateLimits ?? null : body.rateLimits ?? null
      setQuotas(current => ({ ...current, [account.id]: { limits } }))
    } catch (error) {
      setQuotas(current => ({ ...current, [account.id]: { error: error instanceof Error ? error.message : (zh ? '无法读取额度' : 'Unable to read quota') } }))
    }
  }

  const quotaMeter = (label: string, limit: RateLimitWindow) => (
    <label className="quota-meter">
      <b>{label}</b>
      <progress max={100} value={Math.max(0, 100 - limit.usedPercent)} />
      <span>{quotaWindowLabel(limit, zh)}</span>
    </label>
  )

  return <>
    <header className="preferences-heading">
      <h2>{zh ? '账号管理' : 'Accounts'}</h2>
      <button className="primary-btn" aria-expanded={creating} onClick={() => {
        setCreating(!creating)
        setMessage('')
      }}>
        {creating ? <X size={16} /> : <Plus size={16} />}
        {creating ? (zh ? '取消' : 'Cancel') : (zh ? '添加账号' : 'Add account')}
      </button>
    </header>
    {creating && <form className="preference-card preference-form" onSubmit={event => { event.preventDefault(); void add() }}>
      <label>Agent<select value={agent} onChange={event => setAgent(event.target.value as AgentName)}>
        <option>Codex</option><option>Claude</option>
      </select></label>
      <label>{zh ? '账号名称' : 'Account name'}
        <input autoFocus value={name} maxLength={80} placeholder={zh ? '例如：个人账号' : 'e.g. Personal'} onChange={event => setName(event.target.value)} />
      </label>
      <button className="primary-btn" disabled={busy || !name.trim()}>{zh ? '创建账号' : 'Create account'}</button>
    </form>}
    {message && <p className="preference-notice" role="status">{message}</p>}
    {(['Codex', 'Claude'] as const).map(kind => {
      const profiles = accounts.filter(account => account.agent === kind)
      return <section className="preference-card profile-group" key={kind}>
        <h3><span className={`agent-icon ${kind.toLowerCase()}`}>{kind === 'Codex' ? 'C' : '✦'}</span>{kind}
          <small>{profiles.length}</small>
        </h3>
        {!profiles.length && <p>{zh ? '暂无账号' : 'No accounts'}</p>}
        {profiles.map(account => {
          const quota = quotas[account.id]
          const open = expanded === account.id
          const selected = selectedId === account.id
          const moreLabel = zh ? `${account.name} 的更多操作` : `More actions for ${account.name}`
          return <article className="profile-row" key={account.id}>
            <div className="profile-line">
              <div className="profile-name"><strong>{account.name}</strong>
                {account.isDefault && <small>{zh ? '默认' : 'Default'}</small>}
              </div>
              <button className="profile-quota" disabled={quota?.loading} onClick={() => void loadQuota(account)}>
                <RefreshCw size={14} className={quota?.loading ? 'is-spinning' : ''} />
                {quota ? (zh ? '刷新额度' : 'Refresh quota') : (zh ? '查看额度' : 'View quota')}
              </button>
              <button className="profile-select" aria-pressed={selected} onClick={() => onUse(account)}>
                {selected && <Check size={14} />}
                {selected ? (zh ? '新任务首选' : 'Selected for new tasks') : (zh ? '用于新任务' : 'Use for new tasks')}
              </button>
              <button className="icon-btn" aria-expanded={open} title={moreLabel} aria-label={moreLabel}
                onClick={() => setExpanded(open ? null : account.id)}><Ellipsis size={18} /></button>
            </div>
            {quota && <div role="status" className="profile-usage">
              {quota.loading ? (zh ? '正在读取额度…' : 'Reading quota…') : quota.error ? quota.error : quota.limits?.primary || quota.limits?.secondary ? <>
                {quota.limits.primary && quotaMeter('5h', quota.limits.primary)}
                {quota.limits.secondary && quotaMeter('7d', quota.limits.secondary)}
              </> : (zh ? '此账号没有可显示的订阅额度' : 'No subscription quota available for this account')}
            </div>}
            {open && <div className="profile-details">
              <code>{account.configDirectory}</code>
              <button className="secondary-btn" aria-label={zh ? `复制 ${account.name} 登录命令` : `Copy ${account.name} login command`}
                onClick={() => void copyText(account.loginCommand).then(ok => setMessage(ok ? (zh ? '登录命令已复制' : 'Login command copied') : (zh ? '复制失败' : 'Copy failed')))}>
                <Copy size={14} />{zh ? '复制登录命令' : 'Copy login command'}
              </button>
              {!account.isDefault && <button className="preference-danger" disabled={busy} onClick={() => void remove(account)}>
                <Trash2 size={14} />{zh ? '移除账号' : 'Remove account'}
              </button>}
            </div>}
          </article>
        })}
      </section>
    })}
    <p>{zh ? '所有项目共用这些账号。登录凭证由各自的 CLI 管理，切换首选账号只影响新任务。' : 'Accounts are shared across projects. Each CLI manages its credentials. Your selection applies to new tasks only.'}</p>
  </>
}
