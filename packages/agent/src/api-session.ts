import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

// A single structured reply needs no coding tools or workspace instructions.
export const apiBaseInstructions = [
  'You answer one structured request from an API client.',
  'Follow the developer instructions, use no tools, and return only the JSON that matches the output schema.',
].join('\n')

type CatalogModel = Record<string, unknown>

/** The account's model catalog with every tool surface an API task never uses taken out. */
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
 * Codex config overrides for a lean API session. Writes the catalog and
 * base instructions they point to under `directory`, rewriting only on change.
 * The catalog comes from the account's own models cache, so model limits and
 * reasoning levels stay current. Relies on catalog fields Codex does not
 * document: with no cache, or one it cannot read, it returns no overrides and
 * the session keeps Codex's defaults.
 */
export function apiSessionOverrides(codexHome: string, directory: string): string[] {
  let catalog: { models: CatalogModel[] }
  try { catalog = leanCatalog(JSON.parse(fs.readFileSync(path.join(codexHome, 'models_cache.json'), 'utf8'))) }
  catch { return [] }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const catalogFile = path.join(directory, 'lean-model-catalog.json')
  const instructionsFile = path.join(directory, 'lean-base-instructions.md')
  writeIfChanged(catalogFile, JSON.stringify(catalog))
  writeIfChanged(instructionsFile, apiBaseInstructions + '\n')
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

function writeIfChanged(file: string, text: string) {
  try { if (fs.readFileSync(file, 'utf8') === text) return } catch { /* Written below. */ }
  const temporary = `${file}.${randomUUID()}.tmp`
  fs.writeFileSync(temporary, text, { mode: 0o600 })
  fs.renameSync(temporary, file)
}
