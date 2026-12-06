import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, expect, type Page } from '@playwright/test'

let appUrl = ''
let backendUrl = ''
let tempDir = ''
let backend: ChildProcess | undefined
let frontend: ChildProcess | undefined
let serviceEnv: NodeJS.ProcessEnv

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
  serviceEnv = {
    ...process.env,
    PORT: String(backendPort),
    RELAY_HOST: '127.0.0.1',
    RELAY_AGENT_URL: backendUrl,
    RELAY_DATA_DIR: path.join(tempDir, 'relay-data'),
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

test('project instructions show the loaded file and the current revision', async ({ page }) => {
  await mockNonEnvironmentApi(page)
  await page.route('**/api/tasks/task-ci/project-instructions', route => route.fulfill({ json: {
    current: [{ path: 'AGENTS.md', version: 'bbbbbbbb' }],
    sessionStart: [{ path: 'AGENTS.md', version: 'aaaaaaaa' }],
    comparison: 'changed',
    loaded: { source: 'codex-transcript', files: [{ path: 'AGENTS.md', version: 'aaaaaaaa' }] },
  } }))
  await page.goto(appUrl)
  const panel = page.locator('details.project-instructions')
  await expect(panel.locator('summary')).toContainText('1 confirmed loaded')
  await expect(panel.locator('summary')).toContainText('Changed since session start')
  await panel.locator('summary').click()
  await expect(panel.getByText('Codex session startup record')).toBeVisible()
  await expect(panel.getByText('AGENTS.md · bbbbbbbb')).toBeVisible()
  await expect(panel.getByText('AGENTS.md · aaaaaaaa').first()).toBeVisible()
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

test('adds reusable named agent accounts from local settings', async ({ page }) => {
  await mockNonEnvironmentApi(page)
  await page.goto(appUrl)
  await page.getByRole('button', { name: 'Agent settings' }).click()
  const settings = page.locator('.agent-settings-page')
  await expect(settings.getByRole('heading', { name: 'Agent settings' })).toBeVisible()
  await settings.getByLabel('Account name').fill('Personal 1')
  await settings.getByRole('button', { name: 'Add account' }).click()
  await expect(settings.getByText('Personal 1', { exact: true })).toBeVisible()
  await expect(settings.getByRole('button', { name: 'Copy Personal 1 login command' })).toBeVisible()
})

test('configures a custom remote model provider from Agent settings', async ({ page }) => {
  await mockNonEnvironmentApi(page)
  await page.goto(appUrl)
  await page.getByRole('button', { name: 'Agent settings' }).click()
  await page.getByLabel('Name', { exact: true }).fill('Ollama')
  await page.getByLabel('Base URL').fill('https://models.example.com/v1')
  await page.getByLabel('Model ID').fill('qwen2.5-coder:7b')
  await page.getByRole('button', { name: 'Save provider' }).click()
  await expect(page.getByText('Configured Ollama · qwen2.5-coder:7b')).toBeVisible()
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
  const windowInput = page.getByLabel('Claude context window (tokens)', { exact: true })
  const percentInput = page.getByLabel('Auto-compaction percentage (%)', { exact: true })
  await expect(windowInput).toHaveValue('')
  await windowInput.fill('65536')
  await percentInput.fill('50')
  const saved = page.waitForResponse(response => response.request().method() === 'PUT' && new URL(response.url()).pathname === '/api/settings/providers')
  await page.getByRole('button', { name: 'Save Claude context settings', exact: true }).click()
  expect((await saved).status()).toBe(200)
  expect(await (await request.get(endpoint)).json()).toMatchObject({ claudeContextWindow: 65536, claudeAutoCompactPercent: 50 })
  await page.reload()
  await page.getByRole('button', { name: 'Agent settings', exact: true }).click()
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
