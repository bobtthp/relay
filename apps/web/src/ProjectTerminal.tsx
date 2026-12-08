import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { getRelayAccessToken } from './services/auth'

const statusText = {
  connecting: ['Connecting…', '正在连接…'],
  ready: ['Connected', '已连接'],
  exit: ['Terminal exited', '终端已退出'],
  disabled: ['Enable RELAY_WEB_TERMINAL=1 on the Relay Agent and restart it.', '在 Relay Agent 上设置 RELAY_WEB_TERMINAL=1 后重启，即可启用终端。'],
  authentication: ['Terminal authentication failed', '终端身份验证失败'],
  busy: ['Too many terminals are open', '终端连接数已达上限'],
  'terminal-error': ['Unable to run the project terminal', '无法运行项目终端'],
  disconnected: ['Terminal disconnected', '终端已断开'],
} as const

export default function ProjectTerminal({ projectId, language }: { projectId: string; language: 'en' | 'zh' }) {
  const host = useRef<HTMLDivElement>(null)
  const [attempt, setAttempt] = useState(0)
  const [status, setStatus] = useState<keyof typeof statusText>('connecting')

  useEffect(() => {
    const element = host.current
    if (!element) return
    const terminal = new Terminal({
      cursorBlink: true,
      scrollback: 3000,
      theme: { background: '#0d1118', foreground: '#e9ebf0' },
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(element)
    fit.fit()
    const url = new URL('/ws/terminal', window.location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(url)
    let ready = false
    const send = (type: string, payload: object) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type, ...payload }))
    }
    const size = () => ({ cols: terminal.cols, rows: terminal.rows })
    socket.onopen = () => send('start', { token: getRelayAccessToken(), projectId, ...size() })
    socket.onmessage = event => {
      const message = JSON.parse(event.data) as { type: string; data?: string }
      if (message.type === 'ready') {
        ready = true
        setStatus('ready')
        send('resize', size())
        terminal.focus()
      }
      if (message.type === 'output' && typeof message.data === 'string') terminal.write(message.data)
    }
    socket.onclose = event => {
      ready = false
      const reason = event.reason
      setStatus(Object.hasOwn(statusText, reason) ? reason as keyof typeof statusText : 'disconnected')
    }
    const input = terminal.onData(data => { if (ready) send('input', { data }) })
    const resize = terminal.onResize(() => { if (ready) send('resize', size()) })
    const observer = new ResizeObserver(() => fit.fit())
    observer.observe(element)

    return () => {
      observer.disconnect()
      input.dispose()
      resize.dispose()
      socket.onopen = socket.onmessage = socket.onclose = null
      socket.close()
      terminal.dispose()
    }
  }, [attempt, projectId])

  const zh = language === 'zh'
  return <div className="project-terminal">
    <div className="project-terminal-screen" ref={host} aria-label={zh ? '项目终端' : 'Project terminal'} />
    <div className="project-terminal-status">
      <span role="status">{statusText[status][zh ? 1 : 0]}</span>
      {status !== 'ready' && status !== 'connecting' && status !== 'disabled' &&
        <button className="secondary-btn" onClick={() => { setStatus('connecting'); setAttempt(value => value + 1) }}>
          {zh ? '打开新终端' : 'Open a new terminal'}
        </button>}
    </div>
  </div>
}
