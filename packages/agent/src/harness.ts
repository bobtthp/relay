import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { HarnessId } from '../../protocol/src/types.js'

/**
 * A harness is what Relay sends a coding agent around the model: its base
 * instructions, its tools and Relay's own context (shared memory, checkpoints).
 * Each task picks one when it starts; Relay translates it for Codex and Claude.
 * A harness never changes approvals or the sandbox: those stay the user's.
 */
export type HarnessProfile = {
  id: HarnessId
  /** The agent's own tools. Without them nothing reads or changes the project. */
  tools: boolean
  /** Shared memory and checkpoints, which the agent reads and writes with its tools. */
  relayContext: boolean
}

export const harnessProfiles: Record<HarnessId, HarnessProfile> = {
  native: { id: 'native', tools: true, relayContext: true },
  lean: { id: 'lean', tools: false, relayContext: false },
}

export const isHarnessId = (value: unknown): value is HarnessId => typeof value === 'string' && Object.hasOwn(harnessProfiles, value)
/** An unknown id, as from a hand-edited task file, gets the native harness. */
export const harnessProfile = (id?: string) => isHarnessId(id) ? harnessProfiles[id] : harnessProfiles.native

export const leanBaseInstructions = [
  'You are a coding assistant answering inside Relay with no tools.',
  'You cannot read files, run commands or change the project in this session: answer from the conversation and the context the user gives you.',
  'When an answer depends on something you cannot see, say exactly what you need. Be concise.',
].join('\n')

/** Codex features that add tools or tool instructions; a tool-free session turns them all off. */
export const codexToolFeatureOverrides = [
  'features.shell_tool=false', 'features.apps=false', 'features.plugins=false',
  'features.multi_agent=false', 'features.memories=false', 'features.in_app_browser=false',
  'features.skill_mcp_dependency_install=false', 'web_search="disabled"',
]

type CatalogModel = Record<string, unknown>

/** The account's model catalog with every tool surface taken out. */
export function leanCatalog(catalog: { models?: unknown }): { models: CatalogModel[] } {
  if (!Array.isArray(catalog.models) || !catalog.models.length) throw new Error('Codex model catalog has no models')
  return {
    models: catalog.models.map(model => {
      const { tool_mode: _toolMode, multi_agent_version: _multiAgent, apply_patch_tool_type: _patch,
        web_search_tool_type: _search, ...rest } = model as CatalogModel
      return { ...rest, experimental_supported_tools: [], shell_type: 'disabled', supports_search_tool: false }
    }),
  }
}

/**
 * Codex config overrides that replace its base instructions and strip every
 * tool from its model catalog. Codex otherwise sends its whole coding-agent
 * setup with every request: about 27 KB of base instructions, 20 KB of tool
 * definitions, skill listings, permission text and environment context
 * (about 11,800 fixed input tokens per call, measured).
 *
 * Writes the catalog and instructions under `directory`, rewriting only on
 * change. The catalog comes from the account's own models cache, so model
 * limits and reasoning levels stay current. Relies on catalog fields Codex
 * does not document: with no cache, or one it cannot read, it returns no
 * overrides and the session keeps Codex's defaults.
 */
export function leanCodexOverrides(codexHome: string, directory: string, baseInstructions: string): string[] {
  let catalog: { models: CatalogModel[] }
  try { catalog = leanCatalog(JSON.parse(fs.readFileSync(path.join(codexHome, 'models_cache.json'), 'utf8'))) }
  catch { return [] }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const catalogFile = path.join(directory, 'lean-model-catalog.json')
  const instructionsFile = path.join(directory, 'lean-base-instructions.md')
  writeIfChanged(catalogFile, JSON.stringify(catalog))
  writeIfChanged(instructionsFile, baseInstructions + '\n')
  return [
    `model_catalog_json=${JSON.stringify(catalogFile)}`,
    `model_instructions_file=${JSON.stringify(instructionsFile)}`,
    'include_permissions_instructions=false',
    'include_environment_context=false',
    'skills.include_instructions=false',
    'features.view_image=false',
    'features.sleep_tool=false',
  ]
}

const harnessDirectory = path.join(process.env.RELAY_DATA_DIR ?? path.join(os.homedir(), '.relay-web'), 'harness')

/** Launch overrides for a Codex app-server that runs `harness`; they apply to the whole process. */
export function codexHarnessOverrides(harness: HarnessId | undefined, account: { id: string; configDirectory: string }, directory = harnessDirectory): string[] {
  if (harnessProfile(harness).tools) return []
  return [...codexToolFeatureOverrides, ...leanCodexOverrides(account.configDirectory, path.join(directory, harnessProfile(harness).id, account.id), leanBaseInstructions)]
}

/** Claude Agent SDK options for `harness`; the native harness keeps Relay's defaults. */
export function claudeHarnessOptions(harness: HarnessId | undefined): { systemPrompt: string; tools: [] } | undefined {
  return harnessProfile(harness).tools ? undefined : { systemPrompt: leanBaseInstructions, tools: [] }
}

function writeIfChanged(file: string, text: string) {
  try { if (fs.readFileSync(file, 'utf8') === text) return } catch { /* Written below. */ }
  const temporary = `${file}.${randomUUID()}.tmp`
  fs.writeFileSync(temporary, text, { mode: 0o600 })
  fs.renameSync(temporary, file)
}
