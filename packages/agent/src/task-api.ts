import { ImageError, validImageModel, validImagePrompt } from './image-generation.js'
import type { ApiProviderUsage } from './api-usage.js'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import express from 'express'
import type { CodexAppServer } from './codex-app-server.js'

type RecordValue = Record<string, unknown>
const object = (value: unknown): value is RecordValue => Boolean(value && typeof value === 'object' && !Array.isArray(value))
type Schema = { type?: string | string[]; anyOf?: Schema[]; properties?: Record<string, Schema>; items?: Schema; required?: string[]; additionalProperties?: false; enum?: (string | null)[]; maxItems?: number; minimum?: number; maximum?: number }
const string = { type: 'string' }
const integer = { type: 'integer' }
const boolean = { type: 'boolean' }
const array = (items: Schema): Schema => ({ type: 'array', items })
const shape = (properties: Record<string, Schema>): Schema => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
})
const schemas = {
  storyboard: shape({
    summary: string, explicit: boolean, question: string, preferredStyleIds: array(string),
    shots: array(shape({
      id: string, description: string, purpose: string, sourceId: string, sourceStartFrame: integer,
      frames: integer, title: string, startFrame: integer, endFrame: integer,
      needs: array(shape({ element: string, action: string, required: boolean, catalogId: string })),
    })),
  }),
  inspect: shape({ verdict: { type: 'string', enum: ['pass', 'fail'] }, finding: string }),
}
// Accept only the closed, finite schema vocabulary used by structured tasks.
function outputSchema(value: unknown, depth = 0): value is Schema {
  if (!object(value) || depth > 12) return false
  const keys = (...allowed: string[]) => Object.keys(value).every(key => allowed.includes(key))
  if (Array.isArray(value.anyOf)) return keys('anyOf') && value.anyOf.length > 0 && value.anyOf.length <= 4 &&
    value.anyOf.every(branch => outputSchema(branch, depth + 1))
  if (Array.isArray(value.type)) return keys('type', 'enum') && value.type.join(',') === 'string,null' &&
    Array.isArray(value.enum) && value.enum.every(item => item === null || typeof item === 'string')
  switch (value.type) {
    case 'object': {
      if (!keys('type', 'properties', 'required', 'additionalProperties') || value.additionalProperties !== false
          || !object(value.properties) || !Array.isArray(value.required)) return false
      const names = Object.keys(value.properties)
      return names.length <= 64 && names.length === value.required.length && names.every(name =>
        /^[a-zA-Z][a-zA-Z0-9_]*$/.test(name) && (value.required as unknown[]).includes(name)
        && outputSchema((value.properties as RecordValue)[name], depth + 1))
    }
    case 'array': return keys('type', 'items', 'maxItems') && outputSchema(value.items, depth + 1)
      && (value.maxItems === undefined || Number.isSafeInteger(value.maxItems) && Number(value.maxItems) >= 0)
    case 'integer': return keys('type', 'minimum', 'maximum') && [value.minimum, value.maximum].every(n => n === undefined || Number.isSafeInteger(n))
    case 'string': return keys('type', 'enum') && (value.enum === undefined || Array.isArray(value.enum) && value.enum.every(s => typeof s === 'string'))
    case 'number': case 'null': case 'boolean': return keys('type')
    default: return false
  }
}
function matches(value: unknown, schema: Schema): boolean {
  if (schema.anyOf) return schema.anyOf.some(branch => matches(value, branch))
  if (schema.type === 'null') return value === null
  if (schema.properties) {
    return object(value) && Object.keys(value).length === schema.required!.length
      && Object.entries(schema.properties).every(([key, field]) => matches(value[key], field))
  }
  if (schema.items) return Array.isArray(value) && value.length <= (schema.maxItems ?? Infinity) && value.every(item => matches(item, schema.items!))
  if (schema.enum) return (typeof value === 'string' || value === null) && schema.enum.includes(value)
  if (schema.type === 'integer') return Number.isSafeInteger(value) && Number(value) >= (schema.minimum ?? -Infinity) && Number(value) <= (schema.maximum ?? Infinity)
  return typeof value === schema.type
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (object(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  return value
}
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const maxFrames = 8

type Task = {
  startedAt?: number; finishedAt?: number; imageCount?: number; imageBytes?: number; requestJsonBytes?: number; usage?: ApiProviderUsage
  taskId: string; operationId: string; status: 'running' | 'completed' | 'failed' | 'cancelled'
  model: string | null; result?: unknown; visibleText?: string; effectiveRequest?: RecordValue; error?: { code: string; retryable: boolean }
}
type StoredTask = Task & { fingerprint: string }
const publicTask = ({ fingerprint: _fingerprint, ...task }: StoredTask): Task => task

export function taskApi(options: {
  token: string
  requestRule?: string
  directory: string
  generateImage?: (prompt: string, model: string | undefined, signal: AbortSignal) => Promise<{ model?: string; mimeType: string; bytes: Buffer }>
  runner: () => Pick<CodexAppServer, 'runApiTurn' | 'stop'>
  models: () => Promise<Array<{ model: string; supportedReasoningEfforts?: Array<{ reasoningEffort: string }> }>>
}) {
  const router = express.Router()
  const token = Buffer.from(options.token)
  const active = new Map<string, AbortController>()
  const workspace = path.join(options.directory, 'workspace')
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 })
  const tasks = new Map<string, StoredTask>()
  const operations = new Map<string, StoredTask>()
  function save(task: StoredTask) {
    if (task.status !== 'running' && task.startedAt !== undefined) task.finishedAt ??= Date.now()
    const file = path.join(options.directory, task.taskId + '.json')
    fs.writeFileSync(file + '.tmp', JSON.stringify(task), { mode: 0o600 })
    fs.renameSync(file + '.tmp', file)
    tasks.set(task.taskId, task)
    operations.set(task.operationId, task)
  }
  for (const file of fs.readdirSync(options.directory)) {
    if (!/^task-[0-9a-f-]+\.json$/.test(file)) continue
    const task = JSON.parse(fs.readFileSync(path.join(options.directory, file), 'utf8')) as StoredTask
    if (task.status === 'running') save({ ...task, status: 'failed', error: { code: 'RELAY_RESTARTED', retryable: true } })
    else {
      tasks.set(task.taskId, task)
      operations.set(task.operationId, task)
    }
  }

  router.use((req, res, next) => {
    const supplied = Buffer.from(req.get('authorization')?.match(/^Bearer (.+)$/i)?.[1] ?? '')
    if (supplied.length !== token.length || !timingSafeEqual(supplied, token)) {
      return res.status(401).json({ error: { code: 'UNAUTHORIZED', retryable: false } })
    }
    next()
  })
  router.get('/models', async (_req, res) => {
    try { res.json({ items: await options.models(), maxFrames }) }
    catch { res.status(503).json({ error: { code: 'MODELS_UNAVAILABLE', retryable: true } }) }
  })
  router.post('/tasks', express.json({ limit: '64kb', inflate: false }), express.raw({
    type: 'multipart/form-data', limit: '24mb', inflate: false,
  }), async (req, res) => {
    const invalid = () => res.status(400).json({ error: { code: 'INVALID_REQUEST', retryable: false } })
    let body: unknown = req.body
    let form: FormData | undefined
    try {
      if (Buffer.isBuffer(body)) {
        form = await new Response(new Uint8Array(body), { headers: { 'Content-Type': req.get('content-type')! } }).formData()
        const request = form.getAll('request')
        if (request.length !== 1 || typeof request[0] !== 'string' || Buffer.byteLength(request[0]) > 65536) return invalid()
        body = JSON.parse(request[0])
      }
    } catch { return invalid() }
    if (!object(body) || typeof body.operationId !== 'string' || !/^[\w.-]{1,128}$/.test(body.operationId)
      || (body.type !== 'structured' && body.type !== 'storyboard' && body.type !== 'inspect' && body.type !== 'inspect_v2' && body.type !== 'storyboard_v2') || !object(body.context)
      || (body.model !== undefined && (typeof body.model !== 'string' || !/^[\w.:-]{1,128}$/.test(body.model)))) return invalid()
    const { type, context, operationId, model } = body
    const reasoningEffort = body.reasoningEffort
    if (reasoningEffort !== undefined && (reasoningEffort !== 'high' || !model)) return invalid()
    const images: Buffer[] = []
    if (type === 'storyboard') {
      if (form || typeof context.request !== 'string' || !context.request.trim() || !context.catalog
        || typeof context.targetDurationSeconds !== 'number' || !Number.isFinite(context.targetDurationSeconds) || context.targetDurationSeconds <= 0) return invalid()
    } else {
      if (!form && type !== 'structured') return invalid()
      let descriptors: unknown[]
      if (type === 'structured' || type === 'inspect_v2' || type === 'storyboard_v2') {
        if (!object(context.input) || typeof context.instructions !== 'string' || !context.instructions.trim()
            || context.schema === undefined || !outputSchema(context.schema) || context.schema.type !== 'object'
            || !Array.isArray(context.parts) || (type === 'inspect_v2' && !context.parts.length) || context.parts.length > 24
            || !context.parts.every((part, index) => part === 'image_' + index)) return invalid()
        descriptors = context.parts.map(part => ({ part }))
      } else {
        if (typeof context.brief !== 'string' || !Array.isArray(context.frames) || !context.frames.length || context.frames.length > maxFrames) return invalid()
        descriptors = context.frames
      }
      const parts = new Set(['request'])
      for (const frame of descriptors) {
        if (!object(frame) || (type === 'inspect' && (!Number.isSafeInteger(frame.frame) || Number(frame.frame) < 0))
            || typeof frame.part !== 'string' || parts.has(frame.part)) return invalid()
        parts.add(frame.part)
        if (!form) return invalid()
        const files = form.getAll(frame.part)
        const file = files[0]
        if (files.length !== 1 || typeof file === 'string' || file.type !== 'image/png' || file.size > 8 * 1024 * 1024) return invalid()
        const image = Buffer.from(await file.arrayBuffer())
        if (!image.subarray(0, 8).equals(pngSignature)) return invalid()
        images.push(image)
      }
      if (form && [...form.keys()].some(key => !parts.has(key))) return invalid()
    }
    const fingerprint = digest(JSON.stringify(canonical({ type, context, model, ...(reasoningEffort ? { reasoningEffort } : {}), images: images.map(digest) })))
    const accepted = accept(res, operationId, fingerprint, {
      imageCount: images.length, imageBytes: images.reduce((n, image) => n + image.length, 0),
      requestJsonBytes: Buffer.byteLength(form ? String(form.get('request')) : JSON.stringify(body)),
    })
    if (!accepted) return
    const { task, controller } = accepted
    void execute(task, type, context, images, model, controller, reasoningEffort)
  })

  function accept(res: express.Response, operationId: string, fingerprint: string, stats: Pick<Task, 'imageCount' | 'imageBytes' | 'requestJsonBytes'>) {
    const existing = operations.get(operationId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) res.status(409).json({ error: { code: 'OPERATION_CONFLICT', retryable: false } })
      else res.status(202).json(publicTask(existing))
      return
    }
    const task: StoredTask = { taskId: `task-${randomUUID()}`, operationId, fingerprint, status: 'running', model: null,
      startedAt: Date.now(), ...stats }
    save(task)
    const controller = new AbortController()
    active.set(task.taskId, controller)
    res.status(202).json(publicTask(task))
    return { task, controller }
  }

  const imageFile = (taskId: string) => path.join(options.directory, taskId + '.image')
  router.post('/images/generations', express.json({ limit: '64kb', inflate: false }), async (req, res) => {
    const generate = options.generateImage
    if (!generate) return res.status(503).json({ error: { code: 'SERVICE_UNAVAILABLE', retryable: true } })
    const body: unknown = req.body
    if (!object(body) || Object.keys(body).some(key => !['operationId', 'prompt', 'model'].includes(key))
        || typeof body.operationId !== 'string' || !/^[\w.-]{1,128}$/.test(body.operationId)
        || !validImagePrompt(body.prompt) || (body.model !== undefined && !validImageModel(body.model))) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', retryable: false } })
    }
    const { operationId, prompt, model } = body
    const fingerprint = digest(JSON.stringify({ type: 'image', prompt, model }))
    const accepted = accept(res, operationId, fingerprint, { requestJsonBytes: Buffer.byteLength(JSON.stringify(body)) })
    if (!accepted) return
    const { task, controller } = accepted
    const file = imageFile(task.taskId)
    try {
      if (model && !(await options.models()).some(item => item.model === model)) {
        throw new ImageError(400, 'MODEL_UNAVAILABLE', 'Unknown model')
      }
      controller.signal.throwIfAborted()
      const generated = await generate(prompt, model, controller.signal)
      controller.signal.throwIfAborted()
      await fs.promises.writeFile(file, generated.bytes, { mode: 0o600, flag: 'wx' })
      controller.signal.throwIfAborted()
      save({ ...task, status: 'completed', model: generated.model ?? null, result: {
        downloadUrl: req.baseUrl + '/tasks/' + task.taskId + '/image', mimeType: generated.mimeType,
        bytes: generated.bytes.length, sha256: digest(generated.bytes),
      } })
    } catch (error) {
      await fs.promises.unlink(file).catch(() => undefined)
      if (controller.signal.aborted) return
      const code = error instanceof ImageError ? error.code : 'EXECUTION_FAILED'
      const retryable = !['ACCOUNT_NOT_FOUND', 'MODEL_UNAVAILABLE', 'NO_IMAGE'].includes(code)
      try { save({ ...task, status: 'failed', error: { code, retryable } }) }
      catch { console.error('Unable to persist API image outcome', task.taskId) }
    } finally {
      active.delete(task.taskId)
    }
  })

  router.get('/tasks/:taskId/image', (req, res) => {
    const task = tasks.get(req.params.taskId)
    const result = task?.result
    if (!task || task.status !== 'completed' || !object(result) || !result.downloadUrl || typeof result.mimeType !== 'string') {
      return res.status(404).json({ error: { code: 'IMAGE_NOT_FOUND', retryable: false } })
    }
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
    res.type(result.mimeType).sendFile(imageFile(task.taskId), { dotfiles: 'allow' }, error => {
      if (!error) return
      if (res.headersSent) res.destroy()
      else res.status(404).json({ error: { code: 'IMAGE_NOT_FOUND', retryable: false } })
    })
  })

  async function execute(task: StoredTask, type: keyof typeof schemas | 'structured' | 'inspect_v2' | 'storyboard_v2', context: RecordValue, images: Buffer[], model: string | undefined, controller: AbortController, reasoningEffort?: 'high') {
    let runner: ReturnType<typeof options.runner> | undefined
    const update = (patch: Partial<Task>) => {
      const current = tasks.get(task.taskId)!
      if (current.status === 'running') save({ ...current, ...patch })
    }
    try {
      const selected = model ? (await options.models()).find(item => item.model === model) : undefined
      if (model && !selected) {
        update({ status: 'failed', error: { code: 'MODEL_UNAVAILABLE', retryable: false } })
        return
      }
      if (reasoningEffort && !selected?.supportedReasoningEfforts?.some(item => item.reasoningEffort === reasoningEffort)) {
        update({ status: 'failed', error: { code: 'EFFORT_UNAVAILABLE', retryable: false } })
        return
      }
      controller.signal.throwIfAborted()
      runner = options.runner()
      const structured = type === 'structured' || type === 'inspect_v2' || type === 'storyboard_v2'
      const schema = structured ? context.schema as Schema : schemas[type]
      const stage = type === 'structured' ? 'structured' : type === 'inspect_v2' || type === 'inspect' ? 'inspect' : 'storyboard'
      const result = await runner.runApiTurn(workspace, stage, JSON.stringify(structured ? context.input : context),
        images, schema, model, controller.signal, structured ? context.instructions as string : undefined,
        structured ? request => update({ effectiveRequest: { ...request, rule: options.requestRule ?? 'relay.output-json/1' } }) : undefined, usage => update({ usage }), reasoningEffort)
      let value: unknown
      try { value = JSON.parse(result.text) } catch { /* The schema check handles invalid JSON. */ }
      const evidence = structured ? { visibleText: result.text } : {}
      if (matches(value, schema)) update({ status: 'completed', model: result.model, result: value, ...evidence })
      else update({ status: 'failed', model: result.model, ...evidence, error: { code: 'OUTPUT_SCHEMA_INVALID', retryable: true } })
    } catch (error) {
      const code = error instanceof Error && error.name === 'TimeoutError' ? 'EXECUTION_TIMEOUT' : 'EXECUTION_FAILED'
      try { update({ status: 'failed', error: { code, retryable: true } }) }
      catch { console.error('Unable to persist API task outcome', task.taskId) }
    } finally {
      runner?.stop()
      active.delete(task.taskId)
    }
  }

  router.get('/tasks/:taskId', (req, res) => {
    const task = tasks.get(req.params.taskId)
    if (!task) return res.status(404).json({ error: { code: 'TASK_NOT_FOUND', retryable: false } })
    res.json(publicTask(task))
  })
  router.post('/tasks/:taskId/cancel', (req, res) => {
    const task = tasks.get(req.params.taskId)
    if (!task) return res.status(404).json({ error: { code: 'TASK_NOT_FOUND', retryable: false } })
    if (task.status === 'running') {
      save({ ...task, status: 'cancelled' })
      active.get(task.taskId)?.abort()
    }
    return res.json(publicTask(tasks.get(task.taskId)!))
  })
  const errors: express.ErrorRequestHandler = (error, _req, res, _next) => {
    const status = [400, 413, 415].includes(error.status) ? error.status : 503
    const codes: Record<number, string> = {
      400: 'INVALID_REQUEST',
      413: 'PAYLOAD_TOO_LARGE',
      415: 'UNSUPPORTED_ENCODING',
      503: 'SERVICE_UNAVAILABLE',
    }
    res.status(status).json({ error: { code: codes[status], retryable: status === 503 } })
  }
  router.use(errors)
  return router
}
