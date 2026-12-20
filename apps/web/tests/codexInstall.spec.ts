import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, expect, type Page } from '@playwright/test'

let appUrl = ''
let backendUrl = ''
let tempDir = ''
let backend: ChildProcess | undefined
let frontend: ChildProcess | undefined
let serviceEnv: NodeJS.ProcessEnv
const ruleTaskId = 'project-instruction-api-fixture'
const previousRuleSession = 'pre-reload-session'
const ruleSource = '# Project rules\r\n\r\n  Run the tests.\r\n'
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

async function unusedPort() {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Unable to reserve a local test port')
  const { port } = address
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

async function waitForService(url: string, child: ChildProcess) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Service exited before becoming ready: ${url}`)
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_000) })
      if (response.ok) return
    } catch { /* The process is still starting. */ }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error(`Service did not become ready: ${url}`)
}

async function seedInstructionTask(dataDirectory: string, project: string) {
  await mkdir(project)
  execFileSync('git', ['init', '--quiet'], { cwd: project })
  await writeFile(path.join(project, 'AGENTS.md'), ruleSource)
  const projectCache = path.join(dataDirectory, 'projects', sha256(project))
  await mkdir(projectCache, { recursive: true })
  await writeFile(path.join(dataDirectory, 'selected-project.json'), JSON.stringify({ selectedPath: project }))
  await writeFile(path.join(projectCache, 'state.json'), JSON.stringify({
    tasks: [{ id: ruleTaskId, title: 'Read rules', agent: 'Codex', status: 'completed', remoteSessionId: previousRuleSession, lastActivityAt: new Date(0).toISOString() }],
    events: [],
  }))
}

test.beforeAll(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'relay-codex-install-ui-'))
  const installPrefix = path.join(tempDir, 'npm-global')
  const runtimeBin = path.join(tempDir, 'runtime-bin')
  const backendPort = await unusedPort()
  const frontendPort = await unusedPort()
  backendUrl = `http://127.0.0.1:${backendPort}`
  appUrl = `http://127.0.0.1:${frontendPort}`
  await mkdir(runtimeBin, { recursive: true })
  await symlink(process.execPath, path.join(runtimeBin, 'node'))
  await symlink(execFileSync('which', ['npm'], { encoding: 'utf8' }).trim(), path.join(runtimeBin, 'npm'))
  const dataDirectory = path.join(tempDir, 'relay-data')
  await seedInstructionTask(dataDirectory, path.join(tempDir, 'rules-fixture'))
  serviceEnv = {
    ...process.env,
    PORT: String(backendPort),
    RELAY_HOST: '127.0.0.1',
    RELAY_WEB_TERMINAL: '0',
    RELAY_AGENT_URL: backendUrl,
    RELAY_DATA_DIR: dataDirectory,
    npm_config_prefix: installPrefix,
    PATH: `${path.join(installPrefix, 'bin')}:${runtimeBin}:/usr/bin:/bin:/usr/sbin:/sbin`,
  }

  backend = spawn(process.execPath, ['dist-server/packages/agent/src/server.js'], {
    cwd: process.cwd(),
    env: serviceEnv,
    stdio: 'ignore',
  })
  await waitForService(`${backendUrl}/api/health`, backend)

  frontend = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--config', 'apps/web/vite.config.ts', '--host', '127.0.0.1', '--port', String(frontendPort), '--strictPort'], {
    cwd: process.cwd(),
    env: serviceEnv,
    stdio: 'ignore',
  })
  await waitForService(appUrl, frontend)
})

test.afterAll(async () => {
  frontend?.kill('SIGTERM')
  backend?.kill('SIGTERM')
  if (tempDir) await rm(tempDir, { recursive: true, force: true })
})

async function mockNonEnvironmentApi(page: Page) {
  const imageItems: Array<{ name: string; path: string; size: number; mimeType: string; createdAt: string; previewUrl: string }> = []
  let uploadShare: { active: boolean; url?: string; createdAt?: string } = { active: false }
  let providerSettings: { deepseek: { configured: boolean; source: null; keyHint: null }; localModel: { configured: boolean; name: string | null; baseUrl: string | null; model: string | null; keyHint: string | null }; localRegressionEnabled: boolean; proxy: { url: null; systemProxy: null }; checkpointsEnabled: boolean } = { deepseek: { configured: false, source: null, keyHint: null }, localModel: { configured: false, name: null, baseUrl: null, model: null, keyHint: null }, localRegressionEnabled: false, proxy: { url: null, systemProxy: null }, checkpointsEnabled: false }
  const agentAccounts = [
    { id: 'codex-default', name: 'Codex 默认账号', agent: 'Codex', configDirectory: '/tmp/codex-default', isDefault: true, createdAt: new Date(0).toISOString(), loginCommand: 'codex login' },
    { id: 'codex-secondary', name: 'Codex Personal 2', agent: 'Codex', configDirectory: '/tmp/codex-secondary', createdAt: new Date(0).toISOString(), loginCommand: 'CODEX_HOME=/tmp/codex-secondary codex login' },
    { id: 'claude-default', name: 'Claude 默认账号', agent: 'Claude', configDirectory: '/tmp/claude-default', isDefault: true, createdAt: new Date(0).toISOString(), loginCommand: 'claude' },
  ]
  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.pathname === '/api/environment' || url.pathname === '/api/environment/codex/install') {
      await route.continue()
      return
    }

    if (url.pathname === '/api/projects/project-ci/images') {
      if (request.method() === 'POST') {
        const image = { name: 'uploaded.jpg', path: '/tmp/relay/uploads/project-ci/uploaded.jpg', size: 1234, mimeType: 'image/jpeg', createdAt: new Date().toISOString(), previewUrl: '/api/projects/project-ci/images/uploaded.jpg/content' }
        imageItems.unshift(image)
        await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify(image) })
      } else await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: imageItems }) })
      return
    }
    if (url.pathname === '/api/agent-accounts') {
      if (request.method() === 'POST') {
        const input = request.postDataJSON() as { name: string; agent: 'Codex' | 'Claude' }
        const account = { id: 'account-01234567-89ab-cdef-0123-456789abcdef', name: input.name, agent: input.agent, configDirectory: `/tmp/${input.agent.toLowerCase()}-personal-1`, createdAt: new Date().toISOString(), loginCommand: `${input.agent === 'Codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'}=/tmp/profile ${input.agent.toLowerCase()}` }
        agentAccounts.push(account)
        await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify(account) })
      } else await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: agentAccounts }) })
      return
    }
    if (url.pathname === '/api/settings/providers') {
      if (request.method() === 'PUT') {
        const input = request.postDataJSON() as { localModel?: { name: string; baseUrl: string; model: string; apiKey?: string | null } | null; localRegressionEnabled?: boolean }
        if ('localModel' in input) providerSettings = {
          ...providerSettings,
          localModel: input.localModel ? { configured: true, name: input.localModel.name, baseUrl: input.localModel.baseUrl, model: input.localModel.model, keyHint: input.localModel.apiKey ? '…test' : null } : { configured: false, name: null, baseUrl: null, model: null, keyHint: null },
        }
        if (typeof input.localRegressionEnabled === 'boolean') providerSettings = { ...providerSettings, localRegressionEnabled: input.localRegressionEnabled }
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(providerSettings) })
      return
    }
    if (url.pathname === '/api/projects/project-ci/images/uploaded.jpg/content') {
      await route.fulfill({ status: 200, contentType: 'image/jpeg', body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) })
      return
    }
    if (url.pathname === '/api/projects/project-ci/image-upload-share') {
      if (request.method() === 'POST') uploadShare = { active: true, url: `${appUrl}/upload/test-share-token`, createdAt: new Date().toISOString() }
      if (request.method() === 'DELETE') uploadShare = { active: false }
      await route.fulfill(request.method() === 'DELETE' ? { status: 204, body: '' } : { status: 200, contentType: 'application/json', body: JSON.stringify(uploadShare) })
      return
    }

    let body: unknown = { items: [] }
    if (url.pathname === '/api/projects') {
      body = { items: [{ id: 'project-ci', name: 'Relay CI', path: tempDir, branch: 'main', clean: true }] }
    } else if (url.pathname === '/api/projects/project-ci/tasks') {
      body = { items: [{ id: 'task-ci', title: 'Install UI smoke test', agent: 'Codex', accountId: 'codex-default', status: 'completed', lastActivityAt: new Date().toISOString() }] }
    } else if (url.pathname === '/api/machines') {
      body = { items: [{ id: 'machine-ci', name: 'GitHub Actions' }] }
    } else if (url.pathname === '/api/account/rate-limits') {
      body = { primary: { usedPercent: 0, resetsAt: 0 }, secondary: null }
    } else if (url.pathname.endsWith('/history')) {
      body = { items: [] }
    } else if (url.pathname.endsWith('/usage')) {
      body = { tokenUsage: null }
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  })
}

test('project instructions show the loaded revision and preview current files on demand', async ({ page }) => {
  await mockNonEnvironmentApi(page)
  let reloadPending = false
  let version = 'bbbbbbbb'
  await page.route('**/api/tasks/task-ci/project-instructions/reload', route => {
    expect(route.request().method()).toBe('POST')
    reloadPending = true
    return route.fulfill({ status: 202, json: { reloadPending } })
  })
  await page.route('**/api/tasks/task-ci/project-instructions', route => route.fulfill({ json: {
    current: [{ path: 'AGENTS.md', version }],
    sessionStart: [{ path: 'AGENTS.md', version: 'aaaaaaaa' }],
    comparison: 'changed',
    loaded: { source: 'codex-transcript', files: [{ path: 'AGENTS.md', version: 'aaaaaaaa' }] },
    canReload: true,
    reloadPending,
  } }))
  let previewRequests = 0
  const ruleText = '# Current rules\n\n<img src=x onerror="alert(1)">\n'
  await page.route('**/api/tasks/task-ci/project-instructions/content?*', route => {
    previewRequests++
    expect(new URL(route.request().url()).searchParams.get('path')).toBe('AGENTS.md')
    return route.fulfill({ json: { version: 'cccccccc', text: ruleText } })
  })
  await page.goto(appUrl)
  const panel = page.locator('details.project-instructions')
  const summary = panel.locator(':scope > summary')
  await expect(summary).toContainText('1 confirmed loaded')
  await expect(summary).toContainText('Changed since session start')
  await summary.click()
  await expect(panel.getByText('Codex session startup record')).toBeVisible()
  await expect(panel.getByText('AGENTS.md · bbbbbbbb')).toBeVisible()
  await expect(panel.getByText('AGENTS.md · aaaaaaaa').first()).toBeVisible()
  expect(previewRequests).toBe(0)
  await panel.getByText('AGENTS.md · bbbbbbbb').click()
  const preview = panel.locator('pre')
  await expect(preview).toHaveText(ruleText)
  await expect(preview.locator('img')).toHaveCount(0)
  await expect(panel.getByText('AGENTS.md · cccccccc')).toBeVisible()
  await expect(panel.getByText('AGENTS.md · aaaaaaaa').first()).toBeVisible()
  await panel.getByText('AGENTS.md · cccccccc').click()
  await expect(preview).toHaveCount(0)
  await panel.getByText('AGENTS.md · bbbbbbbb').click()
  await expect(preview).toHaveText(ruleText)
  expect(previewRequests).toBe(2)
  version = 'cccccccc'
  await panel.getByRole('button', { name: 'Refresh files' }).click()
  await expect.poll(() => previewRequests).toBe(3)
  await panel.getByRole('button', { name: 'Reload Agent rules' }).click()
  await expect(panel.getByText('The next message will load rules in a new session')).toBeVisible()
  await expect(panel.getByRole('button', { name: 'Reload Agent rules' })).toBeDisabled()
})

test('project instruction content endpoint serves only recognized files for a task', async ({ request }) => {
  const endpoint = `${backendUrl}/api/tasks/${ruleTaskId}/project-instructions`
  const status = await request.get(endpoint)
  expect(status.status()).toBe(200)
  const version = sha256(ruleSource)
  expect(await status.json()).toMatchObject({ current: [{ path: 'AGENTS.md', version }] })
  const response = await request.get(`${endpoint}/content`, { params: { path: 'AGENTS.md' } })
  expect(response.status()).toBe(200)
  expect(response.headers()['cache-control']).toBe('no-store')
  expect(await response.json()).toEqual({ version, text: ruleSource })
  expect((await request.get(`${endpoint}/content`, { params: { path: './AGENTS.md' } })).status()).toBe(404)
  expect((await request.get(`${endpoint}/content`)).status()).toBe(400)
  expect((await request.post(`${endpoint}/reload`)).status()).toBe(202)
  expect((await request.post(`${endpoint}/reload`)).status()).toBe(202)
  expect(await (await request.get(endpoint)).json()).toMatchObject({ canReload: true, reloadPending: true })
})

test('a scheduled rules reload opens a fresh Codex thread and retains earlier history', async ({ request }) => {
  const project = path.join(tempDir, 'reload-fixture')
  const dataDirectory = path.join(tempDir, 'reload-data')
  await seedInstructionTask(dataDirectory, project)
  const codexHome = path.join(tempDir, 'reload-codex-home')
  const sessions = path.join(codexHome, 'sessions')
  await mkdir(sessions, { recursive: true })
  await writeFile(path.join(sessions, `rollout-fixture-${previousRuleSession}.jsonl`), [
    { type: 'session_meta', payload: { id: previousRuleSession, cwd: project } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [
      { type: 'input_text', text: `# AGENTS.md instructions for ${project}\n\n<INSTRUCTIONS>\nSTALE_INSTRUCTIONS\n</INSTRUCTIONS>` },
    ] } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'Original Codex message' } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n')
  const codexBinary = path.join(tempDir, 'reload-codex.mjs')
  await writeFile(codexBinary, `#!/usr/bin/env node
import { createInterface } from 'node:readline'
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  let result = {}
  if (method === 'thread/start') result = { thread: { id: 'fresh-codex-thread' } }
  else if (method === 'thread/inject_items') {
    const text = JSON.stringify(params.items)
    if (text.includes('STALE_INSTRUCTIONS') || !text.includes('Original Codex message')) {
      console.log(JSON.stringify({ id, error: { code: -32602, message: 'Incorrect conversation replay' } }))
      continue
    }
  } else if (method !== 'initialize' && method !== 'turn/start') {
    console.log(JSON.stringify({ id, error: { code: -32601, message: 'Unexpected method: ' + method } }))
    continue
  }
  console.log(JSON.stringify({ id, result }))
}
`, { mode: 0o700 })
  const port = await unusedPort()
  const url = `http://127.0.0.1:${port}`
  const accessToken = 'relay-rule-fixture-token'
  const headers = { Authorization: `Bearer ${accessToken}` }
  const service = spawn(process.execPath, ['dist-server/packages/agent/src/server.js'], {
    env: { ...serviceEnv, PORT: String(port), RELAY_DATA_DIR: dataDirectory, RELAY_AUTH_TOKEN: accessToken, CODEX_BIN: codexBinary, CODEX_HOME: codexHome },
    stdio: 'ignore',
  })
  try {
    await waitForService(`${url}/api/health`, service)
    const task = `${url}/api/tasks/${ruleTaskId}`
    const rules = `${task}/project-instructions`
    expect((await request.get(`${rules}/content`, { params: { path: 'AGENTS.md' } })).status()).toBe(401)
    expect((await request.post(`${rules}/reload`)).status()).toBe(401)
    expect((await request.post(`${rules}/reload`, { headers })).status()).toBe(202)
    const current = '# Latest rules\n'
    await writeFile(path.join(project, 'AGENTS.md'), current)
    const clientMessageId = 'a'.repeat(32)
    const posted = await request.post(`${task}/messages`, { headers, data: { message: 'Continue with the new rules', clientMessageId } })
    expect(posted.status()).toBe(202)
    const { event } = await posted.json()
    expect(event.payload.clientMessageId).toBe(clientMessageId)
    const { items } = await (await request.get(`${task}/events`, { headers })).json()
    expect(items.filter((item: { id: string }) => item.id === event.id)).toEqual([event])
    await expect.poll(async () => (await (await request.get(rules, { headers })).json())).toMatchObject({
      reloadPending: false,
      sessionStart: [{ path: 'AGENTS.md', version: sha256(current) }],
    })
    const history = await request.get(`${task}/history`, { headers })
    expect(history.status()).toBe(200)
    expect((await history.json()).items).toContainEqual({ role: 'user', text: 'Original Codex message' })
    expect((await request.post(`${rules}/reload`, { headers })).status()).toBe(409)
  } finally {
    service.kill('SIGTERM')
  }
})

test('the top bar follows project selection while tasks load and the sidebar is collapsed', async ({ page }) => {
  await mockNonEnvironmentApi(page)
  const items = ['relay', 'slow', 'a-very-long-project-name-for-small-screens'].map(name => ({
    id: name, name, path: `/tmp/${name}`, branch: 'main', clean: true,
  }))
  await page.route('**/api/projects', route => route.fulfill({ json: { items } }))
  const slow = Promise.withResolvers<void>()
  await page.route('**/api/projects/*/tasks', async route => {
    const id = new URL(route.request().url()).pathname.split('/')[3]
    if (id === 'slow') await slow.promise
    await route.fulfill({ json: { items: [{ id, title: `Task for ${id}`, agent: 'Codex', status: 'completed', lastActivityAt: new Date().toISOString() }] } })
  })
  await page.goto(appUrl)
  const project = page.locator('.topbar-project')
  const rows = page.locator('.sidebar .project')
  await expect(project).toHaveText('relay')
  const started = page.waitForRequest('**/api/projects/slow/tasks')
  await rows.nth(1).click()
  await started
  await expect(project).toHaveText('slow')
  await rows.nth(2).click()
  await expect(project).toHaveText(items[2].name)
  await expect(project).toHaveAttribute('title', items[2].path)
  const task = page.locator('.sidebar .task-link')
  await expect(task).toContainText(`Task for ${items[2].name}`)
  const finished = page.waitForResponse('**/api/projects/slow/tasks')
  slow.resolve()
  await finished
  await page.locator('.sidebar-toggle').click()
  await expect(page.locator('.app-shell')).toHaveClass(/sidebar-collapsed/)
  await expect(task).toContainText(`Task for ${items[2].name}`)
  for (const width of [1280, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 800 })
    await expect(project).toBeInViewport()
    await expect(page.locator('.topbar-actions')).toBeInViewport()
    expect(await project.locator('span').evaluate(el => el.clientWidth)).toBeGreaterThan(45)
    expect(await page.locator('.topbar').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  }
  await page.reload()
  await expect(project).toHaveText(items[2].name)
})

test('Agent settings stays clickable above a long project list', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await mockNonEnvironmentApi(page)
  const items = Array.from({ length: 18 }, (_, i) => ({
    id: i ? 'project-' + i : 'project-ci', name: 'Project ' + i, path: tempDir + '/' + i, branch: 'main', clean: true,
  }))
  await page.route('**/api/projects', route => route.fulfill({ json: { items } }))
  await page.goto(appUrl)
  const projects = page.locator('.sidebar .project-row')
  await expect(projects).toHaveCount(items.length)
  const settings = page.locator('.side-nav-settings button')
  await expect(settings).toBeInViewport()
  // Check both ends of the button, including where project actions normally sit.
  for (const scrollTop of [0, 100, 250]) {
    await page.locator('.sidebar').evaluate((sidebar, top) => { sidebar.scrollTop = top }, scrollTop)
    expect(await settings.evaluate(button => {
      const { left, right, top, height } = button.getBoundingClientRect()
      return [left + 20, right - 20].every(x => button.contains(document.elementFromPoint(x, top + height / 2)))
    })).toBe(true)
  }
  await settings.click()
  await expect(page.locator('.agent-settings-page')).toBeVisible()
})

test('mobile task model settings are compact until expanded', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await mockNonEnvironmentApi(page)
  await page.route(/\/api\/models(?:\?|$)/, route => route.fulfill({ json: { items: [{
    id: 'sol', model: 'sol', displayName: 'Sol', isDefault: true, defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Medium' }],
  }] } }))
  await page.goto(appUrl)
  const panel = page.locator('details.mobile-task-controls')
  const summary = panel.locator('summary')
  await expect(summary).toContainText('Sol')
  expect((await panel.boundingBox())?.height).toBeLessThan(50)
  const model = panel.getByRole('combobox', { name: 'Model' })
  await expect(model).toBeHidden()
  await summary.click()
  await expect(model).toHaveValue('sol')
  await expect(panel.getByRole('combobox', { name: 'Reasoning level' })).toBeVisible()
  await summary.click()
  await expect(model).toBeHidden()
})

test('new tasks can choose a named agent account', async ({ page }) => {
  await mockNonEnvironmentApi(page)
  await page.route(/\/api\/models(?:\?|$)/, route => route.fulfill({ json: { items: [{
    id: 'sol', model: 'sol', displayName: 'Sol', isDefault: true, defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Medium' }],
  }] } }))
  await page.route('**/api/projects/project-ci/tasks', async route => {
    if (route.request().method() !== 'POST') {
      await route.fulfill({ json: { items: [{ id: 'task-ci', title: 'Install UI smoke test', agent: 'Codex', accountId: 'codex-default', status: 'completed', lastActivityAt: new Date().toISOString() }] } })
      return
    }
    const input = route.request().postDataJSON() as { title: string; agent: string; accountId: string }
    await route.fulfill({ status: 201, json: { id: 'task-new', title: input.title, agent: input.agent, accountId: input.accountId, status: 'running', lastActivityAt: new Date().toISOString() } })
  })
  await page.goto(appUrl)
  await page.getByRole('button', { name: 'New task' }).click()
  const modal = page.locator('.modal-backdrop').last()
  await modal.getByLabel('Account').selectOption('codex-secondary')
  await modal.getByLabel('Task').fill('Use the second Codex account')
  const request = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/projects/project-ci/tasks')
  await modal.getByRole('button', { name: 'Start task' }).click()
  expect((await request).postDataJSON()).toMatchObject({ accountId: 'codex-secondary' })
})

test('follow-up messages keep the selected model', async ({ page }) => {
  await mockNonEnvironmentApi(page)
  await page.route('**/api/settings/providers', route => route.fulfill({ json: {
    localModel: { configured: true, agent: 'Codex', name: 'Qwen', model: 'qwen-coder' },
  } }))
  await page.route('**/api/models?*', route => route.fulfill({ json: { items: [{ id: 'sol', model: 'sol', displayName: 'Sol', isDefault: true }] } }))
  await page.route('**/api/models', route => route.fulfill({ json: { items: [{ id: 'sol', model: 'sol', displayName: 'Sol', isDefault: true }] } }))
  await page.goto(appUrl)
  await expect(page.getByRole('button', { name: 'Push with local model', exact: true })).toHaveCount(0)
  await page.getByPlaceholder('Ask Codex anything...').fill('Continue the task')
  const messageRequest = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/tasks/task-ci/messages')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  expect((await messageRequest).postDataJSON().model).toBe('sol')
})

test('clicking Install Codex installs the CLI without signing in', async ({ page, request }) => {
  await mockNonEnvironmentApi(page)
  await page.goto(appUrl)
  await page.getByRole('button', { name: 'Overview' }).click()
  await expect(page.getByRole('heading', { name: 'Codex & Claude environment' })).toBeVisible()

  const codexCard = page.locator('.environment-card').filter({ has: page.getByRole('heading', { name: 'Codex CLI' }) })
  const installButton = codexCard.getByRole('button', { name: 'Install Codex CLI' })
  await expect(installButton).toBeVisible()
  await expect(codexCard.locator('.environment-status')).toHaveText('Missing')

  const installResponse = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/environment/codex/install')
  await installButton.click()
  expect((await installResponse).status()).toBe(202)

  await expect.poll(async () => {
    const response = await request.get(`${backendUrl}/api/environment`)
    const environment = await response.json() as { tools: Array<{ id: string; installed: boolean }> }
    return environment.tools.find(tool => tool.id === 'codex')?.installed ?? false
  }, { timeout: 150_000, intervals: [1_000, 2_000, 5_000] }).toBe(true)

  await expect(codexCard.locator('.environment-status')).toHaveText('Ready', { timeout: 15_000 })
  await expect(codexCard.getByRole('button', { name: 'Installed' })).toBeVisible()
})

test('uploads a temporary project image and creates a collaborative link', async ({ page }) => {
  await mockNonEnvironmentApi(page)
  await page.goto(appUrl)
  await page.getByRole('button', { name: 'Images' }).click()
  await expect(page.getByRole('heading', { name: 'Relay CI images' })).toBeVisible()

  await page.locator('.image-drop-zone input').setInputFiles(path.resolve('en.jpg'))
  await expect(page.getByText('/tmp/relay/uploads/project-ci/uploaded.jpg')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Copy path' })).toBeVisible()
  await page.getByRole('button', { name: 'Preview uploaded.jpg' }).click()
  await expect(page.getByRole('dialog', { name: 'Image preview' })).toBeVisible()
  await expect(page.locator('.image-lightbox-preview img')).toHaveCSS('object-fit', 'contain')
  await page.getByRole('dialog', { name: 'Image preview' }).getByRole('button', { name: 'Copy path' }).click()
  await expect(page.getByText('Copy failed. Select the text manually.')).toBeHidden()
  await page.getByRole('button', { name: 'Close preview' }).click()
  await expect(page.getByRole('dialog', { name: 'Image preview' })).toBeHidden()

  await page.getByRole('button', { name: 'Create upload link' }).click()
  await expect(page.locator('.image-share-link code')).toContainText('/upload/test-share-token')
  await expect(page.getByRole('button', { name: 'Disable' })).toBeVisible()
})

test('account cache cleanup previews the selected age and requires confirmation', async ({ page, request }) => {
  const { utimes, stat } = await import('node:fs/promises')
  const account = path.join(tempDir, 'relay-data', 'agent-accounts', 'account-12345678-1234-1234-1234-123456789abc')
  const folder = path.join(account, 'cache', 'remote_plugin_catalog')
  await mkdir(folder, { recursive: true })
  const file = path.join(folder, '123456789abcdef0.json')
  await writeFile(file, '{}')
  const old = new Date(Date.now() - 10 * 86400000)
  await utimes(file, old, old)
  const endpoint = backendUrl + '/api/settings/account-cache'
  expect((await request.post(endpoint, { data: { days: 0 } })).status()).toBe(400)
  expect((await request.post(endpoint + '/clear', { data: { days: 7 } })).status()).toBe(409)
  await mockNonEnvironmentApi(page)
  await page.route('**/api/settings/account-cache**', route => route.continue())
  await page.goto(appUrl)
  await page.getByRole('button', { name: 'Agent settings', exact: true }).click()
  const panel = page.locator('.account-cache')
  const preview = panel.getByRole('button', { name: 'Preview' })
  await preview.click()
  await expect(panel).toContainText('No matching cache files')
  await panel.getByLabel('Last modified').selectOption('7')
  await preview.click()
  await expect(panel).toContainText('2 B')
  await panel.getByText('Cancel').click()
  expect((await stat(file)).size).toBe(2)
  await preview.click()
  await panel.getByText('Confirm cleanup').click()
  await expect(panel).toContainText('Cleared 1')
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('adds reusable named agent accounts from local settings', async ({ page }) => {
  await mockNonEnvironmentApi(page)
  await page.goto(appUrl)
  await page.getByRole('button', { name: 'Agent settings' }).click()
  const settings = page.locator('.agent-settings-page')
  await expect(settings.getByRole('heading', { name: 'Agent settings' })).toBeVisible()
  await settings.getByRole('button', { name: 'Add account' }).click()
  await settings.getByLabel('Account name').fill('Personal 1')
  await settings.getByRole('button', { name: 'Create account' }).click()
  await expect(settings.getByText('Personal 1', { exact: true })).toBeVisible()
  await expect(settings.getByRole('button', { name: 'Copy Personal 1 login command' })).toBeVisible()
})

test('configures a custom remote model provider from Agent settings', async ({ page }) => {
  await mockNonEnvironmentApi(page)
  await page.goto(appUrl)
  await page.getByRole('button', { name: 'Agent settings' }).click()
  await page.getByRole('button', { name: 'Model providers' }).click()
  await page.locator('summary').filter({ hasText: 'Custom model provider' }).click()
  await page.getByLabel('Name', { exact: true }).fill('Ollama')
  await page.getByLabel('Base URL').fill('https://models.example.com/v1')
  await page.getByLabel('Model ID').fill('qwen2.5-coder:7b')
  await page.getByRole('button', { name: 'Save provider' }).click()
  await expect(page.getByText('Configured Ollama · qwen2.5-coder:7b')).toBeVisible()
  await page.getByRole('button', { name: 'Automation', exact: true }).click()
  const delegation = page.getByLabel('Delegate pre-commit regression to this provider')
  await delegation.check()
  await expect(delegation).toBeChecked()
})


test('Claude context settings validate, persist, reload and clear through the real API', async ({ page, request }) => {
  await mockNonEnvironmentApi(page)
  await page.route('**/api/settings/providers', route => route.continue())
  const endpoint = `${backendUrl}/api/settings/providers`
  for (const data of [
    { claudeContextWindow: 0 }, { claudeContextWindow: 1.5 }, { claudeContextWindow: '65536' },
    { claudeContextWindow: 10000001 }, { claudeAutoCompactPercent: 0 },
    { claudeAutoCompactPercent: 101 }, { claudeAutoCompactPercent: 50.5 }, { claudeAutoCompactPercent: '50' },
  ]) {
    expect((await request.put(endpoint, { data })).status()).toBe(400)
  }
  await page.goto(appUrl)
  await page.getByRole('button', { name: 'Agent settings', exact: true }).click()
  await page.getByRole('button', { name: 'Context', exact: true }).click()
  const windowInput = page.getByLabel('Claude context window (tokens)', { exact: true })
  const percentInput = page.getByLabel('Auto-compaction percentage (%)', { exact: true })
  await expect(windowInput).toBeVisible()
  await expect(windowInput).toHaveValue('')
  await windowInput.fill('65536')
  await percentInput.fill('50')
  const saved = page.waitForResponse(response => response.request().method() === 'PUT' && new URL(response.url()).pathname === '/api/settings/providers')
  await page.getByRole('button', { name: 'Save Claude context settings', exact: true }).click()
  expect((await saved).status()).toBe(200)
  expect(await (await request.get(endpoint)).json()).toMatchObject({ claudeContextWindow: 65536, claudeAutoCompactPercent: 50 })
  await page.reload()
  await page.getByRole('button', { name: 'Agent settings', exact: true }).click()
  await page.getByRole('button', { name: 'Context', exact: true }).click()
  await expect(windowInput).toHaveValue('65536')
  await expect(percentInput).toHaveValue('50')
  // Updating another setting must preserve both overrides.
  expect((await request.put(endpoint, { data: { checkpointsEnabled: false } })).status()).toBe(200)
  expect(await (await request.get(endpoint)).json()).toMatchObject({ claudeContextWindow: 65536, claudeAutoCompactPercent: 50 })
  await windowInput.fill('')
  await percentInput.fill('')
  const cleared = page.waitForResponse(response => response.request().method() === 'PUT' && new URL(response.url()).pathname === '/api/settings/providers')
  await page.getByRole('button', { name: 'Save Claude context settings', exact: true }).click()
  expect((await cleared).status()).toBe(200)
  expect(await (await request.get(endpoint)).json()).toMatchObject({ claudeContextWindow: null, claudeAutoCompactPercent: null })
})

test('search and switch tasks with a compact workspace header', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 720 })
  await mockNonEnvironmentApi(page)
  await page.route('**/api/projects/project-ci/tasks', route => route.fulfill({ json: {
    items: ['A very long task title '.repeat(8), 'Review changes'].map((title, index) => ({
      id: 'task-' + index, title, agent: 'Codex', status: 'completed',
    })),
  } }))
  await page.goto(appUrl)
  await expect(page.getByRole('button', { name: 'Open terminal' })).toBeInViewport()
  await expect(page.getByRole('button', { name: 'History', exact: true })).toBeInViewport()
  const draft = page.locator('.composer textarea')
  await draft.fill('Draft for the first task')
  const trigger = page.locator('.task-picker-trigger')
  await trigger.click()
  const search = page.getByPlaceholder('Search tasks')
  await expect(search).toBeFocused()
  await search.fill('nothing matches')
  await expect(page.getByText('No matching tasks')).toBeVisible()
  await search.fill('review')
  await search.press('Enter')
  await expect(trigger).toHaveText('Review changes')
  await expect(draft).toHaveValue('')
  await expect(page.getByRole('button', { name: 'Send message' })).toBeInViewport()
  await trigger.click()
  await expect(search).toHaveValue('')
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  await trigger.click()
  await search.fill('long task')
  await search.press('Enter')
  await expect(draft).toHaveValue('Draft for the first task')
})

test('mobile Agent settings show quota, preserve drafts and filter skills', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await mockNonEnvironmentApi(page)
  await page.route('**/api/account/rate-limits**', route => route.fulfill({ json: { rateLimits: { primary: { usedPercent: 34 } } } }))
  await page.route('**/api/skills', route => route.fulfill({ json: { items: [
    { name: 'release', description: 'Build notes', content: 'Release checklist' },
    { name: 'review', description: 'Code review', content: 'Review checklist' },
  ] } }))
  await page.goto(appUrl)
  await page.locator('.sidebar-toggle').click()
  await page.getByRole('button', { name: 'Agent settings' }).click()
  await page.getByRole('button', { name: 'View quota' }).first().click()
  await expect(page.getByRole('progressbar')).toHaveJSProperty('value', 66)
  await page.route('**/api/account/rate-limits**', route => route.fulfill({ json: {
    rateLimitsByLimitId: { codex: { primary: null, secondary: { usedPercent: 60 } } },
  } }))
  await page.getByRole('button', { name: 'Refresh quota' }).click()
  await expect(page.getByRole('progressbar')).toHaveJSProperty('value', 40)
  await expect(page.getByText('7d', { exact: true })).toBeVisible()
  const sections = page.getByRole('combobox', { name: 'Settings categories' })
  await sections.selectOption('models')
  await page.locator('summary').filter({ hasText: 'Custom model provider' }).click()
  const model = page.getByLabel('Model ID', { exact: true })
  await model.fill('test-draft')
  await sections.selectOption('skills')
  await page.getByLabel('Search skills').fill('notes')
  await expect(page.getByText('review', { exact: true })).toHaveCount(0)
  await page.getByText('release', { exact: true }).click()
  await expect(page.getByText('Release checklist')).toBeVisible()
  await sections.selectOption('models')
  await expect(model).toHaveValue('test-draft')
  await expect(page.getByRole('button', { name: 'Save provider' })).toBeVisible()
})

test('Codex context limits are saved with the custom provider and shown after reload', async ({ page, request }) => {
  await mockNonEnvironmentApi(page)
  await page.route('**/api/settings/providers', route => route.continue())
  const endpoint = `${backendUrl}/api/settings/providers`
  await page.goto(appUrl)
  await page.getByRole('button', { name: 'Agent settings' }).click()
  await page.getByRole('button', { name: 'Model providers' }).click()
  await page.locator('summary').filter({ hasText: 'Custom model provider' }).click()
  await page.getByLabel('Launch agent').selectOption('Codex')
  await page.getByLabel('Base URL').fill('http://127.0.0.1:11434/v1')
  await page.getByLabel('Model ID').fill('test-model')
  await page.getByText('Advanced · Codex context').click()
  await page.getByLabel('Context window (tokens)', { exact: true }).fill('32768')
  const threshold = page.getByLabel('Auto-compaction threshold (tokens)')
  await threshold.fill('32768')
  expect(await threshold.evaluate(input => input.matches(':invalid'))).toBe(true)
  await threshold.fill('24576')
  const saved = page.waitForResponse(response => response.request().method() === 'PUT' && new URL(response.url()).pathname === '/api/settings/providers')
  await page.getByRole('button', { name: 'Save provider' }).click()
  expect((await saved).status()).toBe(200)
  expect(await (await request.get(endpoint)).json()).toMatchObject({
    localModel: { agent: 'Codex', model: 'test-model', contextWindow: 32768, autoCompactTokenLimit: 24576 },
  })
  await page.reload()
  await page.getByRole('button', { name: 'Agent settings' }).click()
  await page.getByRole('button', { name: 'Context', exact: true }).click()
  await expect(page.getByText('Window / threshold · 32768 / 24576')).toBeVisible()
  expect((await request.put(endpoint, { data: { localModel: null } })).status()).toBe(200)
})

for (const width of [390, 1600]) {
  test(`expand and collapse long task drafts at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    await mockNonEnvironmentApi(page)
    await page.route('**/api/tasks/task-ci/history', route => route.fulfill({ json: {
      items: [{ role: 'assistant', text: 'A long line of task output. '.repeat(240) }],
    } }))
    await page.goto(appUrl)
    const reply = page.locator('.session-message.assistant .message-markdown')
    await expect(reply).toBeVisible()
    if (width > 1000) await expect.poll(async () => (await reply.boundingBox())?.width ?? 0).toBeGreaterThan(1050)
    const input = page.locator('.composer textarea')
    const draft = '请检查这一段内容。\n'.repeat(40)
    await input.fill(draft)
    await input.evaluate(node => (node as HTMLTextAreaElement).setSelectionRange(6, 10))
    await page.getByRole('button', { name: 'Expand input' }).click()
    await expect(input).toBeFocused()
    await expect(input).toHaveJSProperty('selectionStart', 6)
    await expect(input).toHaveJSProperty('selectionEnd', 10)
    expect((await input.boundingBox())!.height).toBeGreaterThan(300)
    await expect(page.getByRole('button', { name: 'Send message' })).toBeInViewport({ ratio: 1 })
    const transcript = page.locator('.chat-transcript')
    await expect.poll(() => transcript.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThan(2)
    await input.press('Escape')
    await expect(input).toHaveValue(draft)
    expect((await input.boundingBox())!.height).toBeLessThan(100)
    await transcript.evaluate(node => { node.scrollTop = 0 })
    await page.getByRole('button', { name: 'Expand input' }).click()
    await expect(transcript).toHaveJSProperty('scrollTop', 0)
    await page.getByRole('button', { name: 'Collapse input' }).click()
    await page.getByRole('button', { name: 'New task' }).click()
    const modal = page.locator('.modal')
    const description = modal.getByLabel('Task', { exact: true })
    await description.fill(draft)
    await modal.getByRole('button', { name: 'Expand input' }).click()
    expect((await description.boundingBox())!.height).toBeGreaterThan(400)
    await expect(modal.getByRole('button', { name: 'Start task' })).toBeInViewport({ ratio: 1 })
    await modal.getByRole('button', { name: 'Collapse input' }).click()
    await expect(description).toHaveValue(draft)
    await expect(modal.getByLabel('Account')).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
  })
}

test('task activity follows live status and respects reduced motion', async ({ page }) => {
  await mockNonEnvironmentApi(page)
  let taskLoads = 0
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/projects/project-ci/tasks') taskLoads++
  })
  let update!: (status: string) => void
  await page.routeWebSocket('**/ws', socket => {
    update = status => socket.send(JSON.stringify({ type: 'task_status', taskId: 'task-ci', status }))
  })
  await page.goto(appUrl)
  const badge = page.locator('.preview-agent .status-badge')
  const bars = badge.locator('.task-activity i')
  const sidebar = page.locator('.recent-links .task-activity')
  await expect(badge).toHaveText('Completed')
  await expect.poll(() => typeof update).toBe('function')
  for (const status of ['waiting_for_approval', 'failed', 'interrupted', 'completed']) {
    update('running')
    await expect(badge).toHaveText('Running')
    await expect(sidebar).toBeVisible()
    await expect(bars.first()).toHaveCSS('animation-name', 'task-wave')
    update(status)
    await expect(badge).toHaveClass(new RegExp(status))
    await expect(page.locator('.task-activity')).toHaveCount(0)
  }
  await page.setViewportSize({ width: 360, height: 720 })
  update('running')
  await expect(bars.first()).toBeInViewport()
  const agentRow = page.locator('.preview-agent')
  const sweep = () => agentRow.evaluate(node => getComputedStyle(node, '::after').animationName)
  await expect.poll(sweep).toBe('task-sweep')
  expect(await agentRow.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(bars.first()).toHaveCSS('animation-name', 'none')
  await expect.poll(sweep).toBe('none')
  await expect(badge).toHaveText('Running')
  expect(taskLoads).toBe(1)
})

for (const width of [390, 1360]) {
  test(`task logs group commands, filter issues and show raw output at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    await mockNonEnvironmentApi(page)
    const output = 'Failure at src/demo.ts\n    **literal** ' + 'very-long-path/'.repeat(16)
    const entries = [
      { logType: 'command', progressState: 'running', itemId: 'a', text: 'Running command: npm test' },
      { logType: 'error', progressState: 'completed', itemId: 'a', text: 'Finished command: npm test (exit 1)\n\n' + output },
      { logType: 'change', text: 'update: demo.ts\n\n```diff\n@@ -1 +1 @@\n-old\n+new\n```' },
      { logType: 'command', text: 'Finished command: git status (exit 0)' },
    ]
    await page.route('**/api/tasks/task-ci/events', route => route.fulfill({ json: {
      items: entries.map((payload, id) => ({ taskId: 'task-ci', id: String(id), type: 'assistant_message',
        createdAt: new Date().toISOString(), payload: { method: 'relay/progress', ...payload } })),
    } }))
    await page.goto(appUrl)
    await expect(page.locator('.side-nav').getByText('Activity')).toHaveCount(0)
    await page.getByRole('button', { name: 'Logs 3' }).click()
    const panel = page.locator('.execution-log-panel')
    const outputView = panel.getByRole('button', { name: 'Output', exact: true })
    const entryView = panel.getByRole('button', { name: 'Entries' })
    await expect(outputView).toHaveAttribute('aria-pressed', 'true')
    await expect(panel.locator('.log-line')).toHaveCount(3)
    await expect(panel.locator('.log-prompt').first()).toHaveText('$ npm test (exit 1)')
    await expect(panel.locator('.log-output').first()).toHaveJSProperty('textContent', output)
    await expect(panel.locator('.added')).toHaveText('+new')
    await expect(panel.locator('.removed')).toHaveText('-old')
    const logList = panel.locator('.execution-log-list')
    expect(await logList.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0)
    await panel.getByRole('button', { name: 'Wrap lines' }).click()
    await expect(panel.locator('.log-line').first()).toHaveCSS('white-space', 'pre')
    expect(await logList.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true)
    await panel.getByLabel('Log type').selectOption('issues')
    await expect(panel.locator('.log-line')).toHaveCount(1)
    await panel.getByLabel('Search logs').fill('absent')
    await expect(panel.getByText('No matching logs')).toBeVisible()
    await entryView.click()
    await expect(panel.getByText('No matching logs')).toBeVisible()
    await panel.getByLabel('Search logs').clear()
    await panel.getByLabel('Log type').selectOption('all')
    const records = panel.locator('.log-record')
    await expect(records).toHaveCount(3)
    await expect(panel.locator('pre')).toHaveCount(0)
    await panel.getByRole('button', { name: /npm test/ }).click()
    await expect(panel.locator('.log-command')).toHaveText('npm test')
    await expect(panel.locator('.log-output')).toHaveJSProperty('textContent', output)
    await panel.getByRole('button', { name: 'Wrap lines' }).click()
    await expect(panel.locator('.log-output')).toHaveCSS('white-space', 'pre')
    expect(await panel.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0)
    await panel.getByLabel('Log type').selectOption('issues')
    await expect(records).toHaveCount(1)
    await panel.getByLabel('Search logs').fill('absent')
    await expect(panel.getByText('No matching logs')).toBeVisible()
    await panel.getByLabel('Search logs').fill('literal')
    await expect(records).toHaveCount(1)
    await panel.getByLabel('Search logs').clear()
    await panel.getByLabel('Log type').selectOption('change')
    await panel.locator('.log-toggle').click()
    await expect(panel.locator('.added')).toHaveText('+new')
    await expect(panel.locator('.removed')).toHaveText('-old')
    await panel.getByRole('button', { name: 'Collapse execution logs' }).click()
    await expect(panel).toHaveCount(0)
    await page.reload()
    await page.getByRole('button', { name: 'Logs 3' }).click()
    await expect(entryView).toHaveAttribute('aria-pressed', 'true')
    await expect(records).toHaveCount(3)
    await outputView.click()
    await expect(panel.locator('.log-line')).toHaveCount(3)
  })
}

test('expanded log keeps its place when a live result arrives', async ({ page }) => {
  await mockNonEnvironmentApi(page)
  let finish!: () => void
  const start = {
    id: 'start', taskId: 'task-ci', type: 'assistant_message', createdAt: new Date().toISOString(),
    payload: { text: 'Running command: npm test', method: 'relay/progress', itemId: 'run', logType: 'command', progressState: 'running' },
  }
  await page.routeWebSocket('**/ws', socket => {
    finish = () => socket.send(JSON.stringify({ type: 'session_event', event: {
      ...start, id: 'end', payload: { ...start.payload, progressState: 'completed', text: 'Finished command: npm test (exit 0)\n\nAll passed' },
    } }))
  })
  await page.route('**/api/tasks/task-ci/events', route => route.fulfill({ json: { items: [start] } }))
  await page.goto(appUrl)
  await page.getByRole('button', { name: 'Logs 1' }).click()
  await page.getByRole('button', { name: 'Entries' }).click()
  await page.locator('.log-toggle').click()
  await expect(page.locator('.log-command')).toHaveText('npm test')
  finish()
  await expect(page.locator('.log-output')).toHaveText('All passed')
  await expect(page.locator('.log-record')).toHaveCount(1)
  await expect(page.locator('.log-toggle')).toHaveAttribute('aria-expanded', 'true')
})

for (const width of [390, 1360]) {
  test(`Markdown documents in task replies render and retain source at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    await mockNonEnvironmentApi(page)
    const markdown = [
      '# Release notes', '', 'See [details](../details.markdown) and **results**.', '',
      '- [x] Review changes', '', '| Client | Result |', '| --- | --- |', '| Web | Passed |', '',
      '```ts', 'const x = 1', '```', '', '![Project logo](../logo.png)', '',
      '<script>window.unsafe = true</script>',
    ].join('\n')
    await page.route('**/api/tasks/task-ci/history', route => route.fulfill({ json: { items: [
      { role: 'assistant', text: '[Notes](docs/Notes.MD) and [Text](example.txt)' },
    ] } }))
    await page.route('**/api/projects/project-ci/file-content?*', route => {
      const file = new URL(route.request().url()).searchParams.get('path')
      if (file === 'logo.png') return route.fulfill({ contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=', 'base64') })
      if (file === 'details.markdown') return route.fulfill({ contentType: 'application/octet-stream', body: '# More details' })
      if (file === 'docs/Notes.MD' || file === 'example.txt') return route.fulfill({ contentType: 'text/plain', body: markdown })
      return route.fulfill({ status: 404 })
    })
    await page.goto(appUrl)
    await page.getByRole('link', { name: 'Notes' }).click()
    const doc = page.getByRole('dialog', { name: 'Notes.MD' })
    await expect(doc.getByRole('heading', { name: 'Release notes' })).toBeVisible()
    await expect(doc.getByRole('checkbox')).toBeChecked()
    await expect(doc.getByRole('cell', { name: 'Passed' })).toBeVisible()
    await expect(doc.locator('pre code')).toHaveText('const x = 1')
    await expect(doc.getByRole('img', { name: 'Project logo' })).toHaveJSProperty('naturalWidth', 1)
    await expect(doc.locator('script')).toHaveCount(0)
    expect(await doc.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0)
    await doc.getByRole('button', { name: 'Source' }).click()
    await expect(doc.locator('pre')).toHaveJSProperty('textContent', markdown)
    await expect(doc.getByRole('link', { name: 'Download' })).toHaveAttribute('download', 'Notes.MD')
    await doc.getByRole('button', { name: 'Preview' }).click()
    await doc.getByRole('link', { name: 'details' }).click()
    await expect(page.getByRole('heading', { name: 'More details' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog', { name: 'details.markdown' })).toHaveCount(0)
    await expect(doc.getByRole('heading', { name: 'Release notes' })).toBeVisible()
    await doc.getByRole('button', { name: 'Close' }).click()
    await page.getByRole('link', { name: 'Text' }).click()
    const plain = page.getByRole('dialog', { name: 'example.txt' })
    await expect(plain.locator('pre')).toHaveJSProperty('textContent', markdown)
    await expect(plain.getByRole('button', { name: 'Source' })).toHaveCount(0)
  })
}

test('switching tasks keeps a single project instructions panel with the current rules', async ({ page }) => {
  await mockNonEnvironmentApi(page)
  const titles = ['Review changes', 'Check a long project title '.repeat(6)]
  await page.route('**/api/projects/project-ci/tasks', route => route.fulfill({ json: {
    items: titles.map((title, i) => ({ id: 'rules-' + i, title, agent: 'Codex', status: 'completed' })),
  } }))
  await page.route('**/api/tasks/*/project-instructions', route => {
    const file = { path: route.request().url().includes('rules-0/') ? 'AGENTS.md' : 'CLAUDE.md', version: 'aaaaaaaa' }
    return route.fulfill({ json: {
      current: [file], sessionStart: [file], comparison: 'unchanged',
      loaded: { source: 'codex-transcript', files: [file] }, canReload: true, reloadPending: false,
    } })
  })
  await page.goto(appUrl)
  const panel = page.locator('.task-preview > details.project-instructions')
  const summary = panel.locator(':scope > summary')
  await expect(summary).toContainText('1 confirmed loaded')
  for (const index of [1, 0, 1]) {
    await summary.click()
    await expect(panel).toHaveJSProperty('open', true)
    await page.locator('.recent-links .task-link').nth(index).click()
    await expect(panel.filter({ hasText: index ? 'CLAUDE.md' : 'AGENTS.md' })).toHaveCount(1)
    await expect(panel).toHaveCount(1)
    await expect(panel).toHaveJSProperty('open', false)
  }
  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('.sidebar-toggle').click()
  await expect(summary).toBeVisible()
  expect(await summary.evaluate(el => el.clientHeight <= Math.ceil(parseFloat(getComputedStyle(el).lineHeight)))).toBe(true)
  await summary.click()
  await expect(panel.getByRole('button', { name: 'Refresh files' })).toBeVisible()
})

test('the selected project and Memory panel use the same project after a write and refresh', async ({ page, request }) => {
  await mockNonEnvironmentApi(page)
  const { items } = await (await request.get(`${backendUrl}/api/projects`)).json()
  const project = items.find((item: { name: string }) => item.name === 'rules-fixture')
  await page.route('**/api/projects', route => route.fulfill({ json: { items: [project] } }))
  await page.route('**/api/projects/*/memory**', route => route.continue())
  await page.goto(appUrl)
  await page.getByRole('button', { name: 'Memory', exact: true }).click()
  await expect(page.locator('.topbar-project')).toHaveText(project.name)
  const panel = page.locator('.memory-page')
  await expect(panel.locator('.breadcrumbs')).toContainText(project.name)
  const enabled = panel.getByRole('checkbox', { name: 'Shared memory for this project' })
  await enabled.click()
  await expect(enabled).toBeChecked()
  await panel.getByRole('button', { name: 'New', exact: true }).click()
  await panel.getByLabel('Name', { exact: true }).fill('test-runner')
  await panel.getByLabel('Content (in English)').fill('Run npm test.')
  await panel.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(panel.locator('.memory-entry')).toContainText('test-runner')
  await page.reload()
  await page.getByRole('button', { name: 'Memory', exact: true }).click()
  await expect(panel.locator('.memory-entry')).toContainText('test-runner')
  const state = await (await request.get(`${backendUrl}/api/projects/${project.id}/memory`)).json()
  expect(state.stats.entries).toBe(1)
  expect(state.entries[0].body.trim()).toBe('Run npm test.')
})

test('a Claude handoff survives an abrupt shutdown, Codex retry and project re-add', async ({ request }) => {
  const directory = path.join(tempDir, 'durable-data')
  const project = path.join(tempDir, 'durable-repo')
  const alternate = path.join(tempDir, 'alternate-repo')
  await seedInstructionTask(directory, project)
  await mkdir(alternate)
  execFileSync('git', ['init', '-q'], { cwd: alternate })
  await writeFile(path.join(directory, 'selected-project.json'), JSON.stringify({ selectedPath: project, paths: [project, alternate] }))
  const legacy = path.join(directory, 'projects', sha256(project), 'state.json')
  const createdAt = new Date(0).toISOString()
  const snapshot = JSON.stringify({
    tasks: [{ id: 'fixture', title: 'Persist goal', agent: 'Claude', remoteSessionId: 'claude-origin', status: 'completed', lastActivityAt: createdAt }],
    events: [{ id: 'first', taskId: 'fixture', type: 'user_message', sequence: 1, createdAt, payload: { text: 'Persist goal' } }],
  })
  await writeFile(legacy, snapshot)
  const binary = path.join(tempDir, 'durable-codex.mjs')
  const prompts = path.join(directory, 'prompts.jsonl')
  await writeFile(binary, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  const send = value => console.log(JSON.stringify(value))
  send({ id, result: method === 'thread/start' ? { thread: { id: 'codex-target' } } : {} })
  if (method !== 'turn/start') continue
  const text = params.input[0].text
  appendFileSync(${JSON.stringify(prompts)}, JSON.stringify(text) + '\\n')
  const turn = { id: 'turn-' + id, status: 'completed' }
  const notify = (method, extra) => send({ method, params: { threadId: params.threadId, ...extra } })
  notify('turn/started', { turn })
  notify('item/agentMessage/delta', { itemId: turn.id, delta: 'durable reply' })
  if (!text.endsWith('pause')) notify('turn/completed', { turn })
}
`, { mode: 0o700 })
  const port = await unusedPort()
  const base = `http://127.0.0.1:${port}/api`
  const task = base + '/tasks/fixture'
  const start = () => spawn(process.execPath, ['dist-server/packages/agent/src/server.js'], {
    env: { ...serviceEnv, PORT: String(port), HOME: tempDir, RELAY_DATA_DIR: directory, CODEX_BIN: binary }, stdio: 'ignore',
  })
  let child = start()
  try {
    await waitForService(base + '/health', child)
    const projects = (await (await request.get(base + '/projects')).json()).items
    const id = projects.find((item: { path: string }) => item.path === project).id
    const url = base + '/projects/' + id
    const current = async () => (await (await request.get(url + '/tasks')).json()).items[0]
    const records = async () => (await (await request.get(task + '/events')).json()).items
    expect((await request.patch(task + '/agent', { data: { agent: 'Codex' } })).status()).toBe(200)
    expect((await request.post(task + '/messages', { data: { message: 'pause' } })).status()).toBe(202)
    await expect.poll(async () => (await records()).at(-1)?.payload.text).toBe('durable reply')
    await new Promise<void>(resolve => { child.once('exit', () => resolve()); child.kill('SIGKILL') })
    child = start()
    await waitForService(base + '/health', child)
    expect(await current()).toMatchObject({ status: 'interrupted', remoteSessionId: 'codex-target', handoffPending: { from: 'Claude' } })
    const reply = (await records()).at(-1)
    expect(reply.payload.text).toBe('durable reply')
    expect((await current()).lastMessageAt).toBe(reply.createdAt)
    expect((await (await request.get(url + '/task-status')).json()).items[0].lastMessageAt).toBe(reply.createdAt)
    expect((await request.post(task + '/messages', { data: { message: 'retry' } })).status()).toBe(202)
    await expect.poll(async () => (await current()).status).toBe('completed')
    expect((await current()).handoffPending).toBeUndefined()
    const logged = (await readFile(prompts, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(logged).toHaveLength(2)
    for (const prompt of logged) expect(prompt).toContain('Persist goal')
    const send = async (message: string) => {
      expect((await request.post(task + '/messages', { data: { message } })).status()).toBe(202)
      await expect.poll(async () => (await current()).status).toBe('completed')
      return JSON.parse((await readFile(prompts, 'utf8')).trim().split('\n').at(-1)!)
    }
    expect((await request.put(url + '/memory/settings', { data: { enabled: true } })).ok()).toBe(true)
    expect(await send('adopt memory')).toContain('Relay shared project memory')
    expect(await send('unchanged')).toBe('unchanged')
    expect((await request.put(url + '/memory/entries/test.md', { data: { name: 'test', description: 'updated', body: 'entry body' } })).ok()).toBe(true)
    expect(await send('check index')).toContain('Project memory index changed')
    expect(await send('continue')).toBe('continue')
    const named = await (await request.post(base + '/agent-accounts', { data: { name: 'Second Codex', agent: 'Codex' } })).json()
    const change = async (accountId: string) => (await request.patch(task + '/agent', { data: { agent: 'Codex', accountId } })).json()
    expect((await change(named.id)).remoteSessionId).toBeUndefined()
    expect((await change('codex-default')).remoteSessionId).toBe('codex-target')
    const saved = await records()
    expect((await request.delete(url)).status()).toBe(204)
    expect((await request.post(base + '/projects/select', { data: { path: project } })).status()).toBe(200)
    expect(await records()).toEqual(saved)
    expect((await request.delete(task)).status()).toBe(204)
    expect(await current()).toBeUndefined()
    expect((await request.post(url + '/deleted-tasks/codex-target/restore')).status()).toBe(200)
    expect(await records()).toEqual(saved)
    expect(await readFile(legacy, 'utf8')).toEqual(snapshot)
  } finally { child.kill('SIGTERM') }
})

test('older Relay pages join streamed replies and reconnect fills an offline gap', async ({ page }) => {
  await mockNonEnvironmentApi(page)
  let offline = false
  let disconnect: () => void
  await page.routeWebSocket('**/ws', socket => {
    disconnect = () => { offline = true; void socket.close() }
    socket.send(JSON.stringify({ type: 'connection_ready' }))
  })
  const delta = (id: string, text: string, itemId = 'shared') => ({
    id, taskId: 'task-ci', type: 'assistant_message', createdAt: new Date(0).toISOString(),
    payload: { method: 'item/agentMessage/delta', itemId, text, agent: 'Claude' },
  })
  await page.route('**/api/tasks/task-ci/events*', route => {
    const earlier = new URL(route.request().url()).searchParams.get('before') === '10'
    const items = earlier ? [delta('9', 'earlier ')] : [delta('10', 'reply')]
    if (offline && !earlier) items.push(delta('11', 'offline result', 'other'))
    return route.fulfill({ json: { items, nextBefore: earlier ? null : 10 } })
  })
  await page.goto(appUrl)
  await page.getByRole('button', { name: 'Load earlier messages' }).click()
  await expect(page.getByText('earlier reply', { exact: true })).toBeVisible()
  const refreshed = page.waitForResponse('**/api/tasks/task-ci/events', { timeout: 5000 })
  disconnect!()
  expect((await (await refreshed).json()).items).toHaveLength(2)
  await expect(page.getByText('offline result', { exact: true })).toBeVisible()
})

test('task context updates live, shows the current window and saves the switch on mobile', async ({ page }) => {
  await mockNonEnvironmentApi(page)
  let autoCompact = true
  let update!: () => void
  const context = { usedTokens: 32000, windowTokens: 128000, threshold: 102400, thresholdPercent: 80 }
  await page.route('**/api/tasks/task-ci/usage', route => route.fulfill({ json: { context, autoCompact, tokenUsage: { totalTokens: 940000 } } }))
  await page.route('**/api/tasks/task-ci/context', route => {
    autoCompact = route.request().postDataJSON().autoCompact
    return route.fulfill({ json: { context, autoCompact } })
  })
  await page.routeWebSocket('**/ws', socket => {
    update = () => socket.send(JSON.stringify({ type: 'task_context', taskId: 'task-ci', context: { ...context, usedTokens: 64000 }, autoCompact }))
  })
  await page.goto(appUrl)
  const meter = page.locator('.task-context')
  await expect(meter).toContainText('80%')
  await expect(meter).toContainText('32,000 / 128,000')
  await expect(meter).toContainText('25%')
  const toggle = meter.getByRole('switch', { name: 'Auto-compact' })
  await expect(toggle).toBeChecked()
  update()
  await expect(meter).toContainText('50%')
  await page.locator('.sidebar-toggle').click()
  await page.setViewportSize({ width: 360, height: 760 })
  await expect(toggle).toBeInViewport()
  expect(await meter.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await page.reload()
  await expect(page.locator('.task-context')).toContainText('25%')
  await expect(toggle).not.toBeChecked()
})

test('the backend compacts after the usage threshold, honors opt-out and keeps manual compact', async ({ request }) => {
  const directory = path.join(tempDir, 'compact-data')
  const project = path.join(tempDir, 'compact-repo')
  await seedInstructionTask(directory, project)
  const binary = path.join(tempDir, 'compact-codex.mjs')
  const log = path.join(directory, 'compact.log')
  await writeFile(binary, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  const send = value => console.log(JSON.stringify(value))
  send({ id, result: {} })
  const compact = method === 'thread/compact/start'
  if (!compact && method !== 'turn/start') continue
  const turn = { id: 'turn-' + id, status: 'completed' }
  const notify = (method, extra) => send({ method, params: { threadId: params.threadId, turnId: turn.id, ...extra } })
  notify('turn/started', { turn })
  if (compact) {
    appendFileSync(${JSON.stringify(log)}, 'C')
    notify('item/completed', { item: { id: 'compact-' + id, type: 'contextCompaction' } })
  }
  const totalTokens = compact ? 12000 : params.input[0].text.endsWith('low') ? 79999 : 80000
  notify('thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: 930000 }, last: { totalTokens }, modelContextWindow: 100000 } })
  notify('turn/completed', { turn })
}
`, { mode: 0o700 })
  const port = await unusedPort()
  const base = `http://127.0.0.1:${port}/api`
  const task = base + '/tasks/' + ruleTaskId
  const child = spawn(process.execPath, ['dist-server/packages/agent/src/server.js'], {
    env: { ...serviceEnv, PORT: String(port), HOME: tempDir, RELAY_DATA_DIR: directory, CODEX_BIN: binary }, stdio: 'ignore',
  })
  try {
    await waitForService(base + '/health', child)
    const projectId = (await (await request.get(base + '/projects')).json()).items[0].id
    const current = async () => (await (await request.get(base + '/projects/' + projectId + '/tasks')).json()).items[0]
    const send = async (message: string) => {
      expect((await request.post(task + '/messages', { data: { message } })).status()).toBe(202)
      await expect.poll(async () => (await current()).status).toBe('completed')
    }
    expect((await current()).autoCompact).toBe(true)
    await send('low')
    expect((await current()).context.usedTokens).toBe(79999)
    const history = await (await request.get(task + '/events')).json()
    expect(history.items).toContainEqual(expect.objectContaining({
      payload: expect.objectContaining({ method: 'relay/turnUsage', tokenUsage: expect.objectContaining({ totalTokens: 930000 }) }),
    }))
    await send('high')
    await expect.poll(async () => (await current()).context.usedTokens).toBe(12000)
    expect(await readFile(log, 'utf8')).toBe('C')
    expect((await request.patch(task + '/context', { data: { autoCompact: false } })).ok()).toBe(true)
    await send('high')
    expect(await current()).toMatchObject({ autoCompact: false, context: { usedTokens: 80000, windowTokens: 100000 } })
    expect(await readFile(log, 'utf8')).toBe('C')
    const lastMessageAt = (await current()).lastMessageAt
    expect(lastMessageAt).toBeTruthy()
    expect((await request.post(task + '/compact')).status()).toBe(202)
    await expect.poll(async () => (await current()).status).toBe('completed')
    expect(await readFile(log, 'utf8')).toBe('CC')
    expect((await current()).lastMessageAt).toBe(lastMessageAt)
  } finally { child.kill('SIGTERM') }
})

for (const width of [390, 1360]) {
  test(`HTML and image previews use project files in isolation at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 844 })
    await mockNonEnvironmentApi(page)
    const { items } = await (await request.get(backendUrl + '/api/projects')).json()
    const project = items.find((item: { name: string }) => item.name === 'rules-fixture')
    const endpoint = backendUrl + '/api/projects/' + project.id + '/file-content'
    const docs = path.join(project.path, 'preview')
    await mkdir(docs, { recursive: true })
    const html = [
      '<!doctype html><html><head><link rel="stylesheet" href="report.css">',
      '<meta http-equiv="refresh" content="0;url=https://blocked.invalid/">',
      '<script>document.title = "unsafe"</script></head>',
      '<body><h1>Sales report</h1><img src="../chart%201.svg" alt="Chart">',
      '<img src="../../../outside.png"><a href="https://blocked.invalid/">external</a>',
      '<img src="https://blocked.invalid/tracker.png"><iframe src="https://blocked.invalid/"></iframe></body></html>',
    ].join('\n')
    await writeFile(path.join(docs, 'report.HTML'), html)
    await writeFile(path.join(docs, 'report.css'), 'h1 { color: rgb(12, 34, 56); background-image: url(../chart%201.svg); }')
    await writeFile(path.join(project.path, 'chart 1.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="800"><rect fill="blue" width="1600" height="800"/></svg>')
    await writeFile(path.join(docs, 'notes.md'), '[Report](report.HTML)\n\n![Chart](../chart%201.svg)')
    for (const file of ['chart 1.svg', 'preview/report.HTML']) {
      const response = await request.get(endpoint, { params: { path: file } })
      expect(response.headers()['content-type']).toContain('text/plain')
      expect(response.headers()['x-content-type-options']).toBe('nosniff')
    }
    expect((await request.get(endpoint, { params: { path: '../outside.png' } })).status()).toBe(404)
    const blocked: string[] = []
    await page.route('https://blocked.invalid/**', route => { blocked.push(route.request().url()); return route.abort() })
    await page.route('**/api/projects/project-ci/file-content?*', async route => {
      const query = new URL(route.request().url()).search
      await route.fulfill({ response: await request.get(endpoint + query) })
    })
    await page.route('**/api/tasks/task-ci/history', route => route.fulfill({ json: { items: [
      { role: 'assistant', text: '[Report](preview/report.HTML) [Chart](chart%201.svg) [Notes](preview/notes.md) `chart 1.svg`\n\n![Overview](' + tempDir + '/chart%201.svg)' },
    ] } }))
    await page.goto(appUrl)
    await page.getByRole('link', { name: 'Report' }).click()
    const dialog = page.getByRole('dialog', { name: 'report.HTML' })
    const frame = dialog.frameLocator('iframe')
    await expect(dialog.locator('iframe')).toHaveAttribute('sandbox', '')
    await expect(frame.getByRole('heading')).toHaveCSS('color', 'rgb(12, 34, 56)')
    await expect(frame.getByRole('heading')).toHaveCSS('background-image', /data:image\/svg\+xml/)
    await expect(frame.getByAltText('Chart')).toHaveJSProperty('naturalWidth', 1600)
    await expect(frame.locator('script, iframe, a[href], meta[http-equiv=refresh]')).toHaveCount(0)
    expect(blocked).toEqual([])
    await dialog.getByRole('button', { name: 'Source' }).click()
    await expect(dialog.locator('pre')).toHaveJSProperty('textContent', html)
    await dialog.getByRole('button', { name: 'Close' }).click()

    for (const trigger of [
      page.getByRole('link', { name: 'Chart', exact: true }),
      page.getByRole('link', { name: 'chart 1.svg' }),
      page.getByRole('img', { name: 'Overview' }),
    ]) {
      await trigger.click()
      const image = page.getByRole('dialog', { name: 'chart 1.svg' })
      await expect(image).toContainText('1600 × 800')
      await expect(image.getByRole('link', { name: 'Download' })).toHaveAttribute('download', 'chart 1.svg')
      expect(await image.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
      await image.getByRole('button', { name: 'View actual size' }).click()
      await expect(image.getByRole('img')).toHaveCSS('width', '1600px')
      await image.getByRole('button', { name: 'Fit to window' }).click()
      await image.getByRole('button', { name: 'Close' }).click()
    }
    await page.getByRole('link', { name: 'Notes' }).click()
    const notes = page.getByRole('dialog', { name: 'notes.md' })
    await notes.getByAltText('Chart').click()
    await expect(page.getByRole('dialog', { name: 'chart 1.svg' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(notes).toBeVisible()
    await notes.getByRole('link', { name: 'Report' }).click()
    await expect(frame.getByRole('heading')).toHaveText('Sales report')
  })
}

test('continuous output formats live terminal colors and copies filtered text without control codes', async ({ page, context }) => {
  await mockNonEnvironmentApi(page)
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const start = {
    id: 'start', taskId: 'task-ci', type: 'assistant_message', createdAt: new Date().toISOString(),
    payload: { text: 'Running command: npm test', method: 'relay/progress', itemId: 'run', logType: 'command', progressState: 'running' },
  }
  let send!: (id: string, payload: object) => void
  await page.routeWebSocket('**/ws', socket => {
    send = (id, payload) => socket.send(JSON.stringify({ type: 'session_event', event: { ...start, id, payload } }))
  })
  await page.route('**/api/tasks/task-ci/events', route => route.fulfill({ json: { items: [
    { ...start, id: 'other', payload: { text: 'Earlier warning', logType: 'warning' } }, start,
  ] } }))
  await page.goto(appUrl)
  await page.getByRole('button', { name: 'Logs 2' }).click()
  const panel = page.locator('.execution-log-panel')
  await expect(panel.locator('.log-running')).toBeVisible()
  const output = 'Result \x1b[1;32mpassed\x1b[0m\n    <b>literal</b>'
  send('delta', { method: 'item/commandExecution/outputDelta', itemId: 'run', text: output })
  await expect(panel.getByText('passed', { exact: true })).toHaveCSS('font-weight', '700')
  send('finish', { ...start.payload, progressState: 'completed', text: 'Finished command: npm test (exit 0)\n\n' + output })
  await expect(panel.locator('.log-success')).toHaveText('(exit 0)')
  await expect(panel.getByText('passed', { exact: true })).toHaveCSS('color', 'rgb(135, 219, 171)')
  await expect(panel.locator('.log-line')).toHaveCount(2)
  await expect(panel.locator('.log-output b')).toHaveCount(0)
  await panel.getByLabel('Search logs').fill('result passed')
  await expect(panel.locator('.log-line')).toHaveCount(1)
  await panel.getByRole('button', { name: 'Copy visible output' }).click()
  await expect(panel.getByText('Copied', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('$ npm test (exit 0)\nResult passed\n    <b>literal</b>')
  await panel.getByRole('button', { name: 'Entries' }).click()
  await panel.locator('.log-toggle').click()
  await expect(panel.getByText('passed', { exact: true })).toHaveCSS('font-weight', '700')
})

for (const agent of ['Codex', 'Claude']) {
  test(agent + ' follow-ups stay visible during a running turn with blocked history and delayed receipts', async ({ page }) => {
    await mockNonEnvironmentApi(page)
    if (agent === 'Claude') await page.setViewportSize({ width: 390, height: 844 })
    await page.route('**/api/projects/project-ci/tasks', route => route.fulfill({ json: {
      items: [{ id: 'task-ci', agent, title: 'In progress', status: 'running' }],
    } }))
    let releaseHistory!: () => void
    const history = new Promise<void>(resolve => { releaseHistory = resolve })
    await page.route('**/api/tasks/task-ci/history', async route => {
      await history
      await route.fulfill({ json: { items: [{ role: 'user', text: 'Previous turn' }] } })
    })
    const event = (id: string, text: string, clientMessageId?: string) => ({
      id, taskId: 'task-ci', type: 'user_message', createdAt: new Date().toISOString(), payload: { text, clientMessageId },
    })
    const items = [event('prior', 'Previous turn'), event('long', 'Long text '.repeat(300))]
    await page.route('**/api/tasks/task-ci/events', route => route.fulfill({ json: { items } }))
    let socketSend!: (message: object) => void
    await page.routeWebSocket('**/ws', socket => { socketSend = message => socket.send(JSON.stringify(message)) })
    const receipts: Array<() => void> = []
    await page.route('**/api/tasks/task-ci/messages', async route => {
      const { message, clientMessageId } = route.request().postDataJSON()
      const saved = event('new-' + receipts.length, message, clientMessageId)
      items.push(saved)
      await new Promise<void>(resolve => { receipts.push(resolve) })
      await route.fulfill({ status: 202, json: { accepted: true, event: saved } })
    })
    await page.goto(appUrl)
    const transcript = page.locator('.chat-transcript')
    await expect(transcript.getByText('Previous turn')).toHaveCount(1)
    await transcript.evaluate(node => { node.scrollTop = 0 })
    await expect(transcript.getByText('Previous turn')).toBeInViewport()
    const input = page.locator('.composer textarea')
    const followUp = 'Please also check the issue'
    const bubbles = transcript.getByText(followUp, { exact: true })
    for (let i = 0; i < 2; i++) {
      await input.fill(followUp)
      await page.getByRole('button', { name: 'Send message' }).click()
      await expect(bubbles).toHaveCount(i + 1)
      await expect(bubbles.last()).toBeInViewport()
      await expect(transcript.getByText('Sending…')).toBeVisible()
      await expect.poll(() => receipts.length).toBe(i + 1)
      const ack = { type: 'session_event', event: items.at(-1) }
      if (i === 0) {
        socketSend(ack)
        await expect(transcript.getByText('Sending…')).toHaveCount(0)
        const reloaded = page.waitForResponse('**/api/tasks/task-ci/events')
        socketSend({ type: 'task_session_started', taskId: 'task-ci', sessionId: 'started' })
        await reloaded
        await expect(bubbles).toHaveCount(1)
      }
      const response = page.waitForResponse('**/api/tasks/task-ci/messages')
      receipts[i]()
      await response
      await expect(transcript.getByText('Sending…')).toHaveCount(0)
      await expect(bubbles).toHaveCount(i + 1)
      if (i === 1) socketSend(ack)
    }
    expect(items[2].payload.clientMessageId).not.toBe(items[3].payload.clientMessageId)
    const historyLoaded = page.waitForResponse('**/api/tasks/task-ci/history')
    releaseHistory()
    await historyLoaded
    await expect(bubbles).toHaveCount(2)
    await expect(bubbles.last()).toBeInViewport()
  })
}

test('a rejected follow-up restores the draft without erasing newer typing', async ({ page }) => {
  await mockNonEnvironmentApi(page)
  let reject!: () => void
  const rejected = new Promise<void>(resolve => { reject = resolve })
  await page.route('**/api/tasks/task-ci/messages', async route => {
    await rejected
    await route.fulfill({ status: 409, json: { error: 'Wait for compaction' } })
  })
  await page.goto(appUrl)
  const input = page.locator('.composer textarea')
  await input.fill('Original')
  await input.press('Shift+Enter')
  await expect(page.locator('.session-message.user')).toContainText('Original')
  await input.fill('Newer')
  reject()
  await expect(input).toHaveValue('Original\nNewer')
  await expect(page.locator('.session-message.user')).toHaveCount(0)
})

test('HTTP receipts and reconnect snapshots independently confirm sends without socket echoes', async ({ page }) => {
  await mockNonEnvironmentApi(page)
  let disconnect!: () => void
  await page.routeWebSocket('**/ws', socket => {
    disconnect = () => { void socket.close() }
    socket.send(JSON.stringify({ type: 'connection_ready' }))
  })
  const saved: object[] = []
  await page.route('**/api/tasks/task-ci/events', route => route.fulfill({ json: { items: saved } }))
  await page.route('**/api/tasks/task-ci/messages', route => {
    const { message, clientMessageId } = route.request().postDataJSON()
    const event = { taskId: 'task-ci', id: 'saved-' + saved.length, type: 'user_message', sequence: saved.length + 1,
      payload: { text: message, clientMessageId }, createdAt: new Date().toISOString() }
    saved.push(event)
    return saved.length === 1 ? route.fulfill({ status: 202, json: { accepted: true, event } }) : route.abort('failed')
  })
  await page.goto(appUrl)
  const input = page.locator('.composer textarea')
  const chat = page.locator('.chat-transcript')
  await input.fill('Only HTTP')
  await input.press('Shift+Enter')
  await expect(chat.getByText('Only HTTP')).toBeInViewport()
  await expect(chat.getByRole('status')).toHaveCount(0)
  await input.fill('Both receipts lost')
  await input.press('Shift+Enter')
  await expect(chat.getByText('Delivery unconfirmed')).toBeVisible()
  const refreshed = page.waitForResponse('**/api/tasks/task-ci/events')
  disconnect()
  await refreshed
  await expect(chat.getByRole('status')).toHaveCount(0)
  await expect(chat.locator('.session-message.user .message-markdown')).toHaveText(['Only HTTP', 'Both receipts lost'])
  expect(saved).toHaveLength(2)
})

test('recent tasks and search follow conversation time without changing the selected task', async ({ page }) => {
  await mockNonEnvironmentApi(page)
  const stamp = (hour: number) => new Date(2026, 11, 15, hour, 7).toISOString()
  const items = Array.from({ length: 8 }, (_, i) => ({
    id: 'chat-' + i, agent: i === 1 ? 'Claude' : 'Codex', title: 'Conversation ' + i,
    status: i === 6 ? 'waiting_for_approval' : 'completed',
    lastActivityAt: stamp(i === 0 ? 20 : i), lastMessageAt: i === 7 ? undefined : stamp(i),
  }))
  await page.route('**/api/projects/project-ci/tasks', route => route.fulfill({ json: { items } }))
  await page.route('**/api/tasks/chat-2/messages', route => {
    items[2].lastMessageAt = stamp(10)
    return route.fulfill({ status: 202, json: { event: { id: 'reply', createdAt: stamp(10), payload: { text: 'Follow up' } } } })
  })
  let publish!: (id: number, hour: number, method: string, projectId?: string) => void
  await page.routeWebSocket('**/ws', socket => {
    publish = (id, hour, method, projectId = 'project-ci') => socket.send(JSON.stringify({
      type: 'session_event', projectId,
      event: { id: 'event-' + hour, taskId: items[id].id, type: 'assistant_message', createdAt: stamp(hour), payload: { text: 'Update', method } },
    }))
  })
  await page.goto(appUrl)
  const trigger = page.locator('.task-picker-trigger')
  const sidebar = page.locator('.recent-links .task-link')
  const results = page.locator('.task-results .task-link')
  await expect(trigger).toHaveText('Conversation 7')
  await expect(sidebar).toHaveCount(6)
  await expect(sidebar.first().locator('time')).toHaveText('2026-12-15 07:07')
  await expect(sidebar.first().locator('time')).toHaveAttribute('datetime', stamp(7))
  await sidebar.last().click()
  await expect(trigger).toHaveText('Conversation 2')
  const input = page.locator('.composer textarea')
  await input.fill('Follow up')
  await input.press('Shift+Enter')
  await expect(sidebar.first()).toHaveAttribute('title', 'Conversation 2')
  await input.fill('Draft stays here')
  publish(0, 18, 'relay/progress')
  publish(3, 19, 'item/agentMessage/delta', 'other-project')
  publish(1, 11, 'item/agentMessage/delta')
  publish(1, 8, 'item/agentMessage/delta')
  await expect(sidebar.first()).toHaveAttribute('title', 'Conversation 1')
  await expect(sidebar.first().locator('time')).toHaveAttribute('datetime', stamp(11))
  await expect(sidebar.nth(1)).toHaveAttribute('aria-current', 'true')
  await expect(trigger).toHaveText('Conversation 2')
  await expect(input).toHaveValue('Draft stays here')
  await trigger.click()
  await expect(results).toHaveCount(8)
  await expect(results.first()).toHaveAttribute('title', 'Conversation 1')
  await expect(results.last()).toHaveAttribute('title', 'Conversation 0')
  await page.getByPlaceholder('Search tasks').fill('conversation')
  await page.keyboard.press('Enter')
  await expect(trigger).toHaveText('Conversation 1')
  items[1].lastMessageAt = stamp(11)
  await page.reload()
  await expect(trigger).toHaveText('Conversation 1')
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(sidebar.first().locator('time')).toHaveText('2026-12-15 11:07')
  expect(await sidebar.evaluateAll(rows => rows.every(row => row.scrollWidth <= row.clientWidth))).toBe(true)
  await page.locator('.sidebar-toggle').click()
  await trigger.click()
  await expect(results.first().locator('time')).toHaveText('2026-12-15 11:07')
  expect(await results.evaluateAll(rows => rows.every(row => row.scrollWidth <= row.clientWidth))).toBe(true)
})

test('API image protocol, isolated Codex generation and project previews', async ({ request }) => {
  const directory = path.join(tempDir, 'image-data')
  await seedInstructionTask(directory, path.join(tempDir, 'image-fixture'))
  const home = path.join(tempDir, 'image-codex-home')
  await mkdir(home)
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII='
  const binary = path.join(tempDir, 'image-codex.mjs')
  const calls = path.join(home, 'calls')
  await writeFile(binary, `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
const png = ${JSON.stringify(png)}
const send = value => console.log(JSON.stringify(value))
const threadId = 'image-thread'
const home = process.env.CODEX_HOME
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  if (method === 'config/read') { send({ id, result: { config: { mcp_servers: { demo: {} } } } }); continue }
  if (method === 'thread/start') {
    if (process.env.RELAY_AUTH_TOKEN || process.env.RELAY_API_TOKEN || params.config.mcp_servers.demo.enabled !== false
      || !params.ephemeral || params.sandbox !== 'read-only' || params.approvalPolicy !== 'never'
      || !process.argv.includes('features.shell_tool=false')) process.exit(3)
    send({ id, result: { thread: { id: threadId }, model: 'fixture-model' } })
    continue
  }
  send({ id, result: {} })
  if (method !== 'turn/start') continue
  if (params.outputSchema) {
    const text = JSON.stringify({ summary: JSON.parse(params.input[0].text).text })
    send({ method: 'item/completed', params: { threadId, item: { type: 'agentMessage', text } } })
    send({ method: 'turn/completed', params: { threadId, turn: { status: 'completed' } } })
    continue
  }
  if (!process.argv.includes('features.image_generation=true')) process.exit(3)
  const text = JSON.parse(params.input[0].text).description
  appendFileSync(home + '/calls', text + '\\n')
  if (text === 'hold') continue
  if (text === 'exit') process.exit(1)
  const item = { type: 'imageGeneration', status: 'completed', result: png }
  if (text === 'file') {
    const dir = home + '/generated_images/' + threadId
    mkdirSync(dir, { recursive: true })
    delete item.result
    item.savedPath = dir + '/test.png'
    writeFileSync(item.savedPath, Buffer.from(png, 'base64'))
  }
  if (text === 'limit') item.failure = { type: 'usageLimitExceeded' }
  if (text === 'invalid') item.result = 'YWJj'
  if (text !== 'no-image') send({ method: 'item/completed', params: { threadId, item } })
  send({ method: 'turn/completed', params: { threadId, turn: { status: 'completed' } } })
}
`, { mode: 0o700 })
  const port = await unusedPort()
  const origin = 'http://127.0.0.1:' + port
  const base = origin + '/api/v1'
  const endpoint = base + '/images/generations'
  const relay = origin + '/api/images/generations'
  const headers = { Authorization: 'Bearer api-test' }
  const admin = { Authorization: 'Bearer relay-test' }
  const start = () => spawn(process.execPath, ['dist-server/packages/agent/src/server.js'], {
    env: { ...serviceEnv, PORT: String(port), HOME: tempDir, RELAY_DATA_DIR: directory, CODEX_BIN: binary, CODEX_HOME: home,
      RELAY_AUTH_TOKEN: 'relay-test', RELAY_API_TOKEN: 'api-test', RELAY_API_CODEX_ACCOUNT_ID: 'codex-default' }, stdio: 'ignore',
  })
  let server = start()
  try {
    await waitForService(origin + '/api/health', server)
    const summary = {
      operationId: 'summary-1', type: 'structured',
      context: {
        instructions: 'Summarize.', input: { text: 'Hello' }, parts: [],
        schema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false },
      },
    }
    const tasks = base + '/tasks'
    expect((await request.post(tasks, { data: summary, headers: admin })).status()).toBe(401)
    const accepted = await request.post(tasks, { data: summary, headers })
    expect(accepted.status()).toBe(202)
    const snapshot = tasks + '/' + (await accepted.json()).taskId
    await expect.poll(async () => (await (await request.get(snapshot, { headers })).json()).result).toEqual({ summary: 'Hello' })
    expect((await (await request.get(snapshot, { headers })).json()).effectiveRequest.rule).toBe('relay.output-json/1')
    const data = { operationId: 'cover-1', prompt: 'harbor' }
    expect((await request.post(endpoint, { data })).status()).toBe(401)
    expect((await request.post(endpoint, { data, headers: admin })).status()).toBe(401)
    expect((await request.post(relay, { headers, data: { prompt: 'invalid' } })).status()).toBe(401)
    expect((await request.post(endpoint, { headers, data: { ...data, accountId: 'codex-default' } })).status()).toBe(400)
    expect((await request.post(endpoint, { headers, data: { ...data, prompt: ' ' } })).status()).toBe(400)
    expect((await request.post(relay, { headers: admin, data: { prompt: 'test', accountId: 'missing' } })).status()).toBe(404)
    const post = () => request.post(endpoint, { headers, data })
    const submitted = await post()
    expect(submitted.status()).toBe(202)
    const { taskId } = await submitted.json()
    expect((await (await post()).json()).taskId).toBe(taskId)
    expect((await request.post(endpoint, { headers, data: { ...data, prompt: 'different' } })).status()).toBe(409)
    const query = async (id: string) => (await request.get(base + '/tasks/' + id, { headers })).json()
    await expect.poll(async () => (await query(taskId)).status).not.toBe('running')
    const completed = await query(taskId)
    expect(completed).toMatchObject({ status: 'completed' })
    const { result } = completed
    const bytes = Buffer.from(png, 'base64')
    expect(result).toEqual({ downloadUrl: '/api/v1/tasks/' + taskId + '/image', mimeType: 'image/png', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })
    expect((await request.get(origin + result.downloadUrl)).status()).toBe(401)
    const downloaded = await request.get(origin + result.downloadUrl, { headers })
    expect(downloaded.headers()['content-type']).toBe('image/png')
    expect(await downloaded.body()).toEqual(bytes)
    expect(await readFile(calls, 'utf8')).toBe('harbor\n')
    await new Promise<void>(resolve => { server.once('exit', () => resolve()); server.kill('SIGTERM') })
    server = start()
    await waitForService(origin + '/api/health', server)
    expect((await (await post()).json()).taskId).toBe(taskId)
    expect(await (await request.get(origin + result.downloadUrl, { headers })).body()).toEqual(bytes)
    expect(await readFile(calls, 'utf8')).toBe('harbor\n')
    const submit = async (prompt: string) => (await (await request.post(endpoint, { headers, data: { prompt, operationId: prompt } })).json()).taskId
    const pending = await submit('hold')
    await expect.poll(async () => await readFile(calls, 'utf8')).toContain('hold')
    expect((await (await request.post(base + '/tasks/' + pending + '/cancel', { headers })).json()).status).toBe('cancelled')
    expect((await request.get(base + '/tasks/' + pending + '/image', { headers })).status()).toBe(404)
    for (const [prompt, code] of [['limit', 'IMAGE_LIMIT'], ['invalid', 'INVALID_IMAGE'], ['no-image', 'NO_IMAGE'], ['exit', 'GENERATION_FAILED']]) {
      const id = await submit(prompt)
      await expect.poll(async () => (await query(id)).error?.code).toBe(code)
    }
    const projectId = (await (await request.get(origin + '/api/projects', { headers: admin })).json()).items[0].id
    const saved = await request.post(relay, { headers: admin, data: { projectId, prompt: 'file' } })
    expect(saved.status()).toBe(200)
    const image = await saved.json()
    expect(image.data[0].b64_json).toBe(png)
    expect(await (await request.get(origin + image.image.previewUrl, { headers: admin })).body()).toEqual(bytes)
    expect((await request.delete(origin + '/api/projects/' + projectId + '/images/' + image.image.name, { headers: admin })).status()).toBe(204)
    const script = (await readFile('docs/image-api.md', 'utf8')).split('```bash\n')[1].split('\n```')[0]
    const output = execFileSync('/bin/bash', ['-c', script], { cwd: tempDir, encoding: 'utf8', timeout: 12000,
      env: { ...process.env, RELAY_URL: origin, RELAY_API_TOKEN: 'api-test', OPERATION_ID: 'test-doc' } })
    expect(JSON.parse(output).sha256).toBe(result.sha256)
  } finally { server.kill('SIGTERM') }
})

test('Claude updates keep polling while the previous version is installed and allow retry', async ({ page }) => {
  await mockNonEnvironmentApi(page)
  let attempt = 0
  let checks = 0
  await page.route('**/api/environment/claude/install', route => {
    attempt++
    checks = 0
    return route.fulfill({ status: 202, json: { accepted: true } })
  })
  await page.route('**/api/environment', route => {
    const status = !attempt ? undefined : ++checks === 1 ? 'installing' : attempt === 1 ? 'failed' : undefined
    return route.fulfill({ json: { requirements: [], tools: [{
      id: 'claude', label: 'Claude Code', installed: true, runtime: 'local', loggedIn: true,
      version: attempt === 2 && !status ? '2.1.348' : '2.1.347', managed: attempt === 2 && !status,
      status, detail: status === 'failed' ? 'Signature rejected' : undefined,
    }] } })
  })
  await page.goto(appUrl)
  await page.getByRole('button', { name: 'Overview' }).click()
  const button = page.getByRole('button', { name: 'Install for Relay' })
  await button.click()
  await expect(page.getByText('Signature rejected')).toBeVisible()
  await expect(page.getByText('2.1.347')).toBeVisible()
  await button.click()
  await expect(page.getByText('2.1.348')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Update Claude Code' })).toBeEnabled()
})
