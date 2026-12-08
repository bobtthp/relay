import { timingSafeEqual } from 'node:crypto'
import { userInfo } from 'node:os'
import { delimiter, join } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import type { IPty } from 'node-pty'

const maxOutputBacklog = 1024 * 1024

function terminalSize(message: Record<string, unknown>) {
  const { cols, rows } = message
  if (typeof cols !== 'number' || typeof rows !== 'number' ||
      !Number.isInteger(cols) || !Number.isInteger(rows) ||
      cols < 1 || cols > 500 || rows < 1 || rows > 250) return undefined
  return { cols, rows }
}

function terminalEnvironment() {
  const user = userInfo()
  const env: Record<string, string> = {
    HOME: user.homedir,
    USER: user.username,
    LOGNAME: user.username,
    PATH: [join(user.homedir, '.local', 'bin'), process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'].join(delimiter),
    SHELL: user.shell || '/bin/zsh',
    LANG: process.env.LANG || 'en_US.UTF-8',
    COLORTERM: 'truecolor',
  }
  for (const key of ['LC_ALL', 'LC_CTYPE', 'TMPDIR', 'SSH_AUTH_SOCK']) {
    const value = process.env[key]
    if (value) env[key] = value
  }
  return env
}

export function projectTerminalServer(token: string | undefined, projectPath: (id: string) => string | undefined) {
  const server = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 })
  const active = new Map<WebSocket, string>()

  server.on('connection', (socket: WebSocket, request) => {
    socket.on('error', () => socket.terminate())
    const origin = request.headers.origin
    if (!origin || !['http://', 'https://'].some(scheme => origin === scheme + request.headers.host)) {
      socket.close(1008, 'origin')
      return
    }
    if (!token) {
      socket.close(1008, 'disabled')
      return
    }
    if (server.clients.size > 16) {
      socket.close(1013, 'busy')
      return
    }

    let pty: IPty | undefined
    let authenticating = false
    let alive = true
    const handshake = setTimeout(() => socket.close(1008, 'authentication'), 5000)
    const heartbeat = setInterval(() => {
      if (!alive) {
        socket.terminate()
        return
      }
      alive = false
      socket.ping()
    }, 15000)
    socket.on('pong', () => { alive = true })
    socket.once('close', () => {
      clearTimeout(handshake)
      clearInterval(heartbeat)
      active.delete(socket)
      pty?.kill()
      pty = undefined
    })

    socket.on('message', async (data, binary) => {
      if (socket.readyState !== WebSocket.OPEN) return
      let message: Record<string, unknown>
      try {
        const parsed: unknown = binary ? null : JSON.parse(data.toString())
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
        message = parsed as Record<string, unknown>
      } catch {
        socket.close(1008, 'protocol')
        return
      }

      if (pty) {
        try {
          if (message.type === 'input' && typeof message.data === 'string') {
            pty.write(message.data)
            return
          }
          const size = message.type === 'resize' && terminalSize(message)
          if (size) {
            pty.resize(size.cols, size.rows)
            return
          }
        } catch {
          socket.close(1011, 'terminal-error')
          return
        }
        socket.close(1008, 'protocol')
        return
      }

      if (authenticating || message.type !== 'start' || typeof message.token !== 'string') {
        socket.close(1008, 'authentication')
        return
      }
      const expected = Buffer.from(token)
      const provided = Buffer.from(message.token)
      if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
        socket.close(1008, 'authentication')
        return
      }
      const size = terminalSize(message)
      const projectId = message.projectId
      if (!size || typeof projectId !== 'string' || !projectPath(projectId)) {
        socket.close(1008, 'project')
        return
      }
      if (active.size >= 4) {
        socket.close(1013, 'busy')
        return
      }
      authenticating = true
      active.set(socket, projectId)

      try {
        const { spawn } = await import('node-pty')
        if (socket.readyState !== WebSocket.OPEN) return
        const cwd = projectPath(projectId)
        if (!cwd) {
          socket.close(1008, 'project')
          return
        }
        const env = terminalEnvironment()
        pty = spawn(env.SHELL, ['-il'], { ...size, cwd, env, name: 'xterm-256color' })
        clearTimeout(handshake)
        socket.send(JSON.stringify({ type: 'ready' }))
        pty.onData(output => {
          if (socket.readyState !== WebSocket.OPEN) return
          if (socket.bufferedAmount > maxOutputBacklog) {
            socket.terminate()
            return
          }
          socket.send(JSON.stringify({ type: 'output', data: output }))
        })
        pty.onExit(() => {
          pty = undefined
          socket.close(1000, 'exit')
        })
      } catch (error) {
        console.error('Unable to start project terminal:', error instanceof Error ? error.message : error)
        socket.close(1011, 'terminal-error')
      }
    })
  })

  return {
    server,
    closeProject(id: string) {
      for (const [socket, projectId] of active) if (projectId === id) socket.terminate()
    },
    stop() {
      for (const socket of server.clients) socket.terminate()
      server.close()
    },
  }
}
