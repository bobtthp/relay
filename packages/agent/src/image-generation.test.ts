import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { generatedImageBytes } from './image-generation.js'
import { MAX_PROJECT_IMAGE_BYTES } from './project-images.js'

const completed = { type: 'imageGeneration', status: 'completed' } as const
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII='

test('generated images require valid content and a successful tool response', async () => {
  const image = await generatedImageBytes({ ...completed, result: 'data:image/png;base64,' + png }, '', 'thread')
  assert.equal(image.mimeType, 'image/png')
  assert.deepEqual(image.bytes, Buffer.from(png, 'base64'))
  for (const result of [undefined, 'file-id', png + '!', Buffer.from('<html>').toString('base64')]) {
    await assert.rejects(generatedImageBytes({ ...completed, result }, '', 'thread'), { code: 'INVALID_IMAGE' })
  }
  await assert.rejects(generatedImageBytes({ ...completed, failure: { type: 'usageLimitExceeded' }, result: png }, '', 'thread'),
    { code: 'IMAGE_LIMIT', status: 429 })
  await assert.rejects(generatedImageBytes({ ...completed, status: 'failed', result: png }, '', 'thread'), { code: 'NO_IMAGE' })
})

test('saved images must belong to this account and thread and fit within the byte limit', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-image-test-'))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  const dir = path.join(home, 'generated_images', 'current')
  await fs.mkdir(dir, { recursive: true })
  const saved = path.join(dir, 'result.png')
  const load = (savedPath: string, thread = 'current') => generatedImageBytes({ ...completed, savedPath }, home, thread)
  await fs.writeFile(saved, Buffer.from(png, 'base64'))
  assert.equal((await load(saved)).mimeType, 'image/png')
  await assert.rejects(load(saved, 'other'), { code: 'INVALID_IMAGE' })
  await assert.rejects(load(saved, '../current'), { code: 'INVALID_IMAGE' })
  const outside = path.join(home, 'private.png')
  await fs.copyFile(saved, outside)
  const link = path.join(dir, 'link.png')
  await fs.symlink(outside, link)
  await assert.rejects(load(link), { code: 'INVALID_IMAGE' })
  await fs.truncate(saved, MAX_PROJECT_IMAGE_BYTES + 1)
  await assert.rejects(load(saved), { code: 'IMAGE_TOO_LARGE' })
})
