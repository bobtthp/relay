import { constants } from 'node:fs'
import { mkdtemp, open, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { RequestHandler } from 'express'
import { agentAccount, agentAccountEnvironment } from './agent-accounts.js'
import { CodexAppServer, type GeneratedImageItem } from './codex-app-server.js'
import { detectImage, MAX_PROJECT_IMAGE_BYTES, saveProjectImage, type ProjectImage } from './project-images.js'

export class ImageError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}

const invalidImage = () => new ImageError(502, 'INVALID_IMAGE', 'Codex did not return a supported image')
const tooLarge = () => new ImageError(502, 'IMAGE_TOO_LARGE', 'Generated image exceeds 10 MiB')

async function readSavedImage(home: string, threadId: string, savedPath: string) {
  // Only accept a tool-reported file in this specific account and thread.
  // Never use paths mentioned in assistant text or supplied by the caller.
  if (!/^[a-zA-Z0-9_-]+$/.test(threadId) || !path.isAbsolute(savedPath)) throw invalidImage()
  const expected = path.join(await realpath(home), 'generated_images', threadId)
  const file = await realpath(savedPath)
  if (path.dirname(file) !== expected) throw invalidImage()
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || !stat.size) throw invalidImage()
    if (stat.size > MAX_PROJECT_IMAGE_BYTES) throw tooLarge()
    return await handle.readFile()
  } finally { await handle.close() }
}

export async function generatedImageBytes(item: GeneratedImageItem | undefined, home: string, threadId: string) {
  if (item?.failure?.type === 'usageLimitExceeded') {
    throw new ImageError(429, 'IMAGE_LIMIT', 'Codex image generation limit reached')
  }
  if (!item || item.status !== 'completed' || item.failure) {
    throw new ImageError(502, 'NO_IMAGE', 'Codex did not generate an image. Check the prompt and account capabilities.')
  }
  let bytes: Buffer
  if (item.result) {
    const data = item.result.replace(/^data:image\/(?:png|webp|jpeg|gif);base64,/, '')
    if (data.length > 4 * Math.ceil(MAX_PROJECT_IMAGE_BYTES / 3)) throw tooLarge()
    bytes = Buffer.from(data, 'base64')
    if (bytes.toString('base64') !== data) throw invalidImage()
  } else if (item.savedPath) {
    bytes = await readSavedImage(home, threadId, item.savedPath)
  } else throw invalidImage()
  if (bytes.length > MAX_PROJECT_IMAGE_BYTES) throw tooLarge()
  const type = detectImage(bytes)
  if (!type) throw invalidImage()
  return { bytes, ...type }
}

export function validImagePrompt(prompt: unknown): prompt is string {
  return typeof prompt === 'string' && !!prompt.trim() && prompt.length <= 12000
}

export function validImageModel(model: unknown): model is string {
  return typeof model === 'string' && /^[a-zA-Z0-9._-]{1,100}$/.test(model)
}

export function createImageGenerator(proxy: () => NodeJS.ProcessEnv, shutdown: AbortSignal) {
  let active = 0
  return async (accountId: string | undefined, prompt: string, model: string | undefined, cancel: AbortSignal) => {
    const account = agentAccount(accountId, 'Codex')
    if (!account) throw new ImageError(404, 'ACCOUNT_NOT_FOUND', 'Codex account not found')
    if (active >= 2 || shutdown.aborted) throw new ImageError(503, 'BUSY', 'Image generation is busy. Try again later.')
    active++
    const timeout = AbortSignal.timeout(5 * 60_000)
    const signal = AbortSignal.any([timeout, cancel, shutdown])
    let cwd: string | undefined
    try {
      cwd = await mkdtemp(path.join(os.tmpdir(), 'relay-image-'))
      const runner = new CodexAppServer(() => {
        const env = { ...agentAccountEnvironment(account), ...proxy() }
        delete env.RELAY_AUTH_TOKEN
        delete env.RELAY_API_TOKEN
        return { env, configOverrides: [
          'features.image_generation=true', 'features.shell_tool=false', 'features.apps=false',
          'features.plugins=false', 'features.multi_agent=false', 'features.multi_agent_v2=false',
          'features.memories=false', 'features.in_app_browser=false', 'web_search="disabled"',
          'skills.include_instructions=false',
        ] }
      })
      const result = await runner.runImageTurn(cwd, prompt.trim(), model, signal)
      const { bytes, mimeType } = await generatedImageBytes(result.image, account.configDirectory, result.threadId)
      signal.throwIfAborted()
      return { model: result.model, bytes, mimeType }
    } catch (error) {
      if (timeout.aborted) throw new ImageError(504, 'TIMEOUT', 'Image generation timed out')
      if (shutdown.aborted) throw new ImageError(503, 'SHUTDOWN', 'Relay is stopping')
      if (error instanceof ImageError) throw error
      throw new ImageError(502, 'GENERATION_FAILED', 'Unable to generate the image. Check Codex installation and sign-in.')
    } finally {
      active--
      if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

export function imageGeneration(options: {
  generate: ReturnType<typeof createImageGenerator>
  projectExists: (id: string) => boolean
  imageResponse: (id: string, image: ProjectImage) => ProjectImage & { previewUrl: string }
}): RequestHandler {
  return async (request, response) => {
    const body = request.body
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(key => !['prompt', 'projectId', 'model', 'accountId', 'n'].includes(key))
      || !validImagePrompt(body.prompt)
      || (body.n !== undefined && body.n !== 1)
      || (body.model !== undefined && !validImageModel(body.model))
      || (body.accountId !== undefined && (typeof body.accountId !== 'string' || !body.accountId.trim()))
      || (body.projectId !== undefined && typeof body.projectId !== 'string')) {
      response.status(400).json({ code: 'INVALID_REQUEST', error: 'Provide a prompt (1–12000 characters) and optionally projectId, accountId, model or n=1' })
      return
    }
    const { projectId, model, prompt, accountId } = body
    if (projectId !== undefined && !options.projectExists(projectId)) {
      response.status(404).json({ code: 'PROJECT_NOT_FOUND', error: 'Project not found' })
      return
    }
    const disconnected = new AbortController()
    const onClose = () => disconnected.abort()
    response.once('close', onClose)
    try {
      const { bytes, mimeType, model: actualModel } = await options.generate(accountId, prompt, model, disconnected.signal)
      if (response.destroyed) return
      let image
      if (projectId !== undefined) {
        if (!options.projectExists(projectId)) throw new ImageError(404, 'PROJECT_NOT_FOUND', 'Project was removed')
        try { image = options.imageResponse(projectId, saveProjectImage(projectId, 'generated', mimeType, bytes)) }
        catch { throw new ImageError(500, 'SAVE_FAILED', 'Unable to save generated image') }
      }
      response.set('Cache-Control', 'no-store').json({
        created: Math.floor(Date.now() / 1000), model: actualModel, image,
        data: [{ b64_json: bytes.toString('base64'), mime_type: mimeType }],
      })
    } catch (error) {
      if (response.destroyed || response.headersSent) return
      const failure = error instanceof ImageError ? error : new ImageError(500, 'INTERNAL_ERROR', 'Image generation failed')
      response.status(failure.status).json({ code: failure.code, error: failure.message })
    } finally {
      response.off('close', onClose)
    }
  }
}
