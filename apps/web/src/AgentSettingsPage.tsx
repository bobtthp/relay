import { useEffect, useState } from 'react'
import { Users, ChevronDown, KeyRound, Server, BookOpen, Search, Workflow, Layers, Boxes } from 'lucide-react'
import './agent-settings.css'
import { AccountCache } from './AccountCache'
import { AgentAccountsPanel } from './AgentAccountsPanel'
import type { AgentAccount } from './services/apiAgentService'
import { listSkills, type Skill } from './services/apiAgentService'

type DeepSeekStatus = { configured: boolean; source: 'relay' | 'environment' | null; keyHint: string | null }
type LocalModelStatus = { agent?: 'Codex' | 'Claude'; configured: boolean; name: string | null; baseUrl: string | null; model: string | null; keyHint: string | null; contextWindow: number | null; autoCompactTokenLimit: number | null }

export function AgentSettingsPage({
  selectedId, accounts, language, onAccountsChanged, onUseAccount, deepseekStatus, deepseekKeyDraft,
  onDeepseekKeyDraftChange, onSaveDeepseekKey, localModelStatus, onSaveLocalModel, localRegressionEnabled, onLocalRegressionChange, providerSaving, checkpointsEnabled,
  onCheckpointsChange, claudeContextWindow, claudeAutoCompactPercent, onSaveClaudeContext,
}: {
  claudeContextWindow: number | null
  claudeAutoCompactPercent: number | null
  onSaveClaudeContext: (change: { claudeContextWindow: number | null; claudeAutoCompactPercent: number | null }) => void
  selectedId: string
  accounts: AgentAccount[]
  language: 'en' | 'zh'
  onAccountsChanged: (accounts: AgentAccount[]) => void
  onUseAccount: (account: AgentAccount) => void
  deepseekStatus: DeepSeekStatus
  deepseekKeyDraft: string
  onDeepseekKeyDraftChange: (value: string) => void
  onSaveDeepseekKey: (key: string | null) => void
  localModelStatus: LocalModelStatus
  onSaveLocalModel: (provider: { agent: 'Codex' | 'Claude'; name: string; baseUrl: string; model: string; contextWindow?: number | null; autoCompactTokenLimit?: number | null; apiKey?: string | null } | null) => void
  localRegressionEnabled: boolean
  onLocalRegressionChange: (enabled: boolean) => void
  providerSaving: boolean
  checkpointsEnabled: boolean
  onCheckpointsChange: (enabled: boolean) => void
}) {
  const zh = language === 'zh'
  const [claudeWindowDraft, setClaudeWindowDraft] = useState('')
  const [claudePercentDraft, setClaudePercentDraft] = useState('')
  useEffect(() => {
    setClaudeWindowDraft(claudeContextWindow?.toString() ?? '')
    setClaudePercentDraft(claudeAutoCompactPercent?.toString() ?? '')
  }, [claudeContextWindow, claudeAutoCompactPercent])
  const [localAgent, setLocalAgent] = useState<'Codex' | 'Claude'>('Claude')
  const [localName, setLocalName] = useState('Custom model')
  const [localBaseUrl, setLocalBaseUrl] = useState('http://127.0.0.1:11434')
  const [localModel, setLocalModel] = useState('')
  const [contextWindow, setContextWindow] = useState('')
  const [autoCompact, setAutoCompact] = useState('')
  const [localApiKey, setLocalApiKey] = useState('')
  const [skills, setSkills] = useState<Skill[]>([])
  const [skillQuery, setSkillQuery] = useState('')
  const [skillState, setSkillState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [retry, setRetry] = useState(0)
  const sections = [
    { id: 'accounts', title: zh ? '账号管理' : 'Accounts', icon: Users },
    { id: 'models', title: zh ? '模型服务' : 'Model providers', icon: Boxes },
    { id: 'context', title: zh ? '上下文管理' : 'Context', icon: Layers },
    { id: 'automation', title: zh ? '协作与自动化' : 'Automation', icon: Workflow },
    { id: 'skills', title: 'Skills', icon: BookOpen },
  ] as const
  type Section = typeof sections[number]['id']
  const [section, setSection] = useState<Section>('accounts')
  const providerAgent = localModelStatus.agent ?? (localModelStatus.configured ? 'Codex' : 'Claude')
  useEffect(() => {
    setLocalAgent(providerAgent)
    setLocalName(localModelStatus.name ?? 'Custom model')
    setLocalBaseUrl(localModelStatus.baseUrl ?? 'http://127.0.0.1:11434')
    setLocalModel(localModelStatus.model ?? '')
    setContextWindow(localModelStatus.contextWindow?.toString() ?? '')
    setAutoCompact(localModelStatus.autoCompactTokenLimit?.toString() ?? '')
    setLocalApiKey('')
  }, [providerAgent, localModelStatus.name, localModelStatus.baseUrl, localModelStatus.model,
    localModelStatus.contextWindow, localModelStatus.autoCompactTokenLimit, localModelStatus.keyHint])
  useEffect(() => {
    let active = true
    setSkillState('loading')
    listSkills().then(items => {
      if (active) { setSkills(items); setSkillState('ready') }
    }).catch(() => { if (active) setSkillState('error') })
    return () => { active = false }
  }, [retry])

  const matches = skills.filter(skill =>
    `${skill.name} ${skill.description ?? ''}`.toLowerCase().includes(skillQuery.trim().toLowerCase()))
  const status = (configured: boolean) => <small className={configured ? 'configured' : ''}>
    {configured ? (zh ? '已配置' : 'Configured') : (zh ? '未配置' : 'Not configured')}
  </small>
  const validProvider = localName.trim() && localBaseUrl.trim() && localModel.trim()
  const provider = {
    agent: localAgent, name: localName.trim(), baseUrl: localBaseUrl.trim(), model: localModel.trim(),
    contextWindow: localAgent === 'Codex' && contextWindow ? Number(contextWindow) : null,
    autoCompactTokenLimit: localAgent === 'Codex' && autoCompact ? Number(autoCompact) : null,
  }
  const providerLabel = zh ? '自定义模型服务' : 'Custom model provider'
  const categoriesLabel = zh ? '设置分类' : 'Settings categories'
  const customCodex = localModelStatus.configured && providerAgent === 'Codex'

  return <section className="agent-settings-page">
    <header className="preferences-title">
      <h1>{zh ? 'Agent 设置' : 'Agent settings'}</h1>
      <p>{zh ? '管理本机账号、模型服务和任务偏好。' : 'Manage accounts, models and task preferences on this machine.'}</p>
    </header>
    <div className="preferences-layout">
      <nav aria-label={categoriesLabel} className="preferences-nav">
        {sections.map(({ id, title, icon: Icon }) =>
          <button key={id} aria-current={section === id ? 'page' : undefined} onClick={() => setSection(id)}>
            <Icon size={17} />{title}
          </button>)}
      </nav>
      <select className="preferences-select" aria-label={categoriesLabel} value={section} onChange={event => setSection(event.target.value as Section)}>
        {sections.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select>

      <section className="preferences-pane" hidden={section !== 'accounts'}>
        <AgentAccountsPanel selectedId={selectedId} accounts={accounts} language={language} onChanged={onAccountsChanged} onUse={onUseAccount} />
        <AccountCache zh={zh} />
      </section>

      <section className="preferences-pane" hidden={section !== 'models'}>
        <h2>{zh ? '模型服务' : 'Model providers'}</h2>
        <details className="preference-card">
          <summary><KeyRound size={18} /><strong>DeepSeek</strong>{status(deepseekStatus.configured)}<ChevronDown size={16} /></summary>
          <p>{deepseekStatus.configured
            ? (deepseekStatus.source === 'environment' ? (zh ? '使用环境变量' : 'Using environment key') : (zh ? '已保存密钥' : 'Saved key')) + ' ' + deepseekStatus.keyHint
            : zh ? '保存 API Key 后即可在任务中选择 DeepSeek。' : 'Save an API key to select DeepSeek in tasks.'}</p>
          <form className="preference-form" onSubmit={event => {
            event.preventDefault()
            if (deepseekKeyDraft.trim()) onSaveDeepseekKey(deepseekKeyDraft.trim())
          }}>
            <label className="full">API Key<input type="password" autoComplete="off" spellCheck={false} placeholder="sk-…" aria-label="DeepSeek API key"
              value={deepseekKeyDraft} onChange={event => onDeepseekKeyDraftChange(event.target.value)} /></label>
            <p>{zh ? '密钥仅保存在本机 ~/.relay-web。' : 'Keys are stored locally in ~/.relay-web.'}</p>
            <div className="preference-actions">
              {deepseekStatus.source === 'relay' && <button type="button" className="preference-danger" disabled={providerSaving} onClick={() => onSaveDeepseekKey(null)}>{zh ? '清除密钥' : 'Remove key'}</button>}
              <button className="primary-btn" disabled={providerSaving || !deepseekKeyDraft.trim()}>{zh ? '保存密钥' : 'Save key'}</button>
            </div>
          </form>
        </details>
        <details className="preference-card">
          <summary><Server size={18} /><strong>{providerLabel}</strong>{status(localModelStatus.configured)}<ChevronDown size={16} /></summary>
          {localModelStatus.configured && <p>{zh ? `已配置 ${localModelStatus.name} · ${localModelStatus.model}` : `Configured ${localModelStatus.name} · ${localModelStatus.model}`}</p>}
          <form className="preference-form" onSubmit={event => {
            event.preventDefault()
            if (!validProvider) return
            onSaveLocalModel({ ...provider, ...(localApiKey.trim() ? { apiKey: localApiKey.trim() } : {}) })
          }}>
            <label>{zh ? '启动 Agent' : 'Launch agent'}<select value={localAgent} onChange={event => setLocalAgent(event.target.value as 'Codex' | 'Claude')}>
              <option>Claude</option><option>Codex</option>
            </select></label>
            <label>{zh ? '名称' : 'Name'}<input value={localName} maxLength={80} onChange={event => setLocalName(event.target.value)} placeholder="Ollama" /></label>
            <label className="full">Base URL<input value={localBaseUrl} spellCheck={false} onChange={event => setLocalBaseUrl(event.target.value)} placeholder={localAgent === 'Claude' ? 'http://127.0.0.1:11434' : 'http://127.0.0.1:11434/v1'} /></label>
            <p>{localAgent === 'Claude' ? (zh ? '填写支持 Anthropic Messages API 的网关根地址。' : 'Enter the gateway root URL for the Anthropic Messages API.') : (zh ? '服务需支持 Responses API。' : 'Requires the Responses API.')}
              {zh ? '远程服务请使用 HTTPS，避免明文传输密钥。' : ' Use HTTPS for remote services to protect your key.'}</p>
            <label>{zh ? '模型 ID' : 'Model ID'}<input value={localModel} maxLength={160} spellCheck={false} onChange={event => setLocalModel(event.target.value)} placeholder="qwen2.5-coder:7b" /></label>
            <label>{zh ? 'API Key（可选）' : 'API key (optional)'}<input type="password" autoComplete="off" spellCheck={false} value={localApiKey} onChange={event => setLocalApiKey(event.target.value)} placeholder={localModelStatus.keyHint ?? (zh ? '无需认证时留空' : 'Leave blank if not required')} /></label>
            {localAgent === 'Codex' && <details className="advanced-options">
              <summary>{zh ? '高级设置 · Codex 上下文' : 'Advanced · Codex context'}</summary>
              <div className="preference-form">
                <label>{zh ? '上下文窗口（token）' : 'Context window (tokens)'}<input type="number" min="1" max="10000000" value={contextWindow} onChange={event => setContextWindow(event.target.value)} /></label>
                <label>{zh ? '自动压缩阈值（token）' : 'Auto-compaction threshold (tokens)'}<input type="number" min="1" max={contextWindow ? Number(contextWindow) - 1 : 10000000} value={autoCompact} onChange={event => setAutoCompact(event.target.value)} /></label>
                <p>{zh ? '留空沿用默认值。压缩阈值应小于上下文窗口。' : 'Leave blank for defaults. The threshold must be smaller than the context window.'}</p>
              </div>
            </details>}
            <div className="preference-actions">
              {localModelStatus.configured && <button type="button" className="preference-danger" disabled={providerSaving}
                onClick={() => { if (window.confirm(zh ? '移除此模型服务？' : 'Remove this model provider?')) onSaveLocalModel(null) }}>{zh ? '移除服务' : 'Remove provider'}</button>}
              {localModelStatus.keyHint && <button type="button" className="secondary-btn" disabled={providerSaving} onClick={() => {
                onSaveLocalModel({ agent: providerAgent, name: localModelStatus.name!, baseUrl: localModelStatus.baseUrl!, model: localModelStatus.model!,
                  contextWindow: localModelStatus.contextWindow, autoCompactTokenLimit: localModelStatus.autoCompactTokenLimit, apiKey: null })
              }}>{zh ? '清除密钥' : 'Remove key'}</button>}
              <button className="primary-btn" disabled={providerSaving || !validProvider}>{zh ? '保存服务' : 'Save provider'}</button>
            </div>
          </form>
        </details>
      </section>

      <section className="preferences-pane" hidden={section !== 'context'}>
        <h2>{zh ? '上下文管理' : 'Context'}</h2>
        <section className="preference-card">
          <h3>Claude</h3>
          <p>{zh ? '适用于所有 Claude 账号和自定义服务，下次发送生效。留空沿用 Claude 或环境配置。' : 'Applies to all Claude accounts and custom providers on the next turn. Leave blank to inherit defaults.'}</p>
          <form className="preference-form" onSubmit={event => {
            event.preventDefault()
            onSaveClaudeContext({ claudeContextWindow: claudeWindowDraft ? Number(claudeWindowDraft) : null,
              claudeAutoCompactPercent: claudePercentDraft ? Number(claudePercentDraft) : null })
          }}>
            <label>{zh ? 'Claude 上下文窗口（token）' : 'Claude context window (tokens)'}<input type="number" min="1" max="10000000" placeholder="65536" value={claudeWindowDraft} onChange={event => setClaudeWindowDraft(event.target.value)} /></label>
            <label>{zh ? '提前压缩比例（%）' : 'Auto-compaction percentage (%)'}<input type="number" min="1" max="100" placeholder="50" value={claudePercentDraft} onChange={event => setClaudePercentDraft(event.target.value)} /></label>
            <p>{zh ? '比例越低，压缩越早，可能丢失历史细节。需要 Claude Code 版本支持。此设置不会修改 Ollama，可用 ollama ps 检查实际窗口。' : 'Lower percentages compact earlier and may lose history. Requires a compatible Claude Code version. Check the actual Ollama window with ollama ps.'}</p>
            <button className="primary-btn" disabled={providerSaving}>{zh ? '保存 Claude 上下文设置' : 'Save Claude context settings'}</button>
          </form>
        </section>
        <section className="preference-card">
          <h3>Codex</h3>
          {customCodex && <p>{zh ? '窗口 / 压缩阈值' : 'Window / threshold'} · {localModelStatus.contextWindow ?? (zh ? '默认' : 'Default')} / {localModelStatus.autoCompactTokenLimit ?? (zh ? '默认' : 'Default')}</p>}
          <p>{zh ? '仅适用于自定义 Codex 服务。在模型服务中选择 Codex，展开高级设置并随模型一起保存。' : 'For custom Codex providers only. Choose Codex and open Advanced to save limits with the provider.'}</p>
          <button className="secondary-btn" onClick={() => setSection('models')}>{zh ? '前往模型服务' : 'Go to model providers'}</button>
        </section>
      </section>
      <section className="preferences-pane" hidden={section !== 'automation'}>
        <h2>{zh ? '协作与自动化' : 'Automation'}</h2>
        <section className="preference-card">
          <label className="preference-switch">{zh ? '交接检查点' : 'Handoff checkpoints'}
            <input type="checkbox" checked={checkpointsEnabled} disabled={providerSaving} onChange={event => onCheckpointsChange(event.target.checked)} />
          </label>
          <p>{zh ? '切换 Agent 时，Relay 始终附带已记录的事实。开启后，Agent 还会维护进度笔记，交接更完整，但会额外消耗 token。' : 'Relay always passes recorded facts between agents. Enable progress notes for a more complete handoff at an additional token cost.'}</p>
        </section>
        <section className="preference-card">
          <label className="preference-switch">{zh ? '提交前委派回归测试' : 'Delegate pre-commit regression to this provider'}
            <input type="checkbox" checked={localRegressionEnabled} disabled={providerSaving || !localModelStatus.configured} onChange={event => onLocalRegressionChange(event.target.checked)} />
          </label>
          <p>{localModelStatus.configured ? localModelStatus.name : (zh ? '请先配置自定义模型服务。' : 'Configure a custom model provider first.')}</p>
          <p>{zh ? '仅在可信仓库中开启。Agent 请求 git commit 时，Relay 会以当前用户权限运行仓库的 ci-local，若不存在则依次运行 check、test、build 和已配置的 UI 安装测试，再由模型审核结果。测试失败、模型不可用或代码快照变化都会阻止提交。' : 'Only enable in trusted repositories. Before an agent commits, Relay runs ci-local as your user or falls back to check, test, build and configured UI installation tests. The model reviews the results. Failures, an unavailable model or changed code block commits.'}</p>
          {!localModelStatus.configured && <button className="secondary-btn" onClick={() => setSection('models')}>{zh ? '配置模型服务' : 'Configure provider'}</button>}
        </section>
      </section>
      <section className="preferences-pane" hidden={section !== 'skills'}>
        <h2>Skills</h2>
        <p>{zh ? '本机技能目录' : 'Local skills'} · ~/.agents/skills</p>
        <label className="skill-search"><Search size={16} />
          <input type="search" aria-label={zh ? '搜索技能' : 'Search skills'} placeholder={zh ? '搜索名称或描述' : 'Search names or descriptions'} value={skillQuery} onChange={event => setSkillQuery(event.target.value)} />
        </label>
        {skillState === 'loading' ? <p>{zh ? '读取中…' : 'Loading…'}</p>
          : skillState === 'error' ? <button className="secondary-btn" onClick={() => setRetry(value => value + 1)}>{zh ? '加载失败，重试' : 'Loading failed. Retry'}</button>
          : !matches.length ? <p>{zh ? '没有找到技能' : 'No skills found'}</p>
          : matches.map(skill => <details className="preference-card" key={skill.name}>
            <summary><BookOpen size={17} /><strong>{skill.name}</strong><ChevronDown size={16} /></summary>
            {skill.description && <p>{skill.description}</p>}
            <pre>{skill.content}</pre>
          </details>)}
      </section>
    </div>
  </section>
}
