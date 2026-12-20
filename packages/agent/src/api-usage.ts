// One ephemeral thread per API task. Token events are cumulative snapshots.
export interface ApiProviderUsage {
  inputTokens: number | null
  cachedInputTokens: number | null
  outputTokens: number | null
  reasoningTokens: number | null
  toolInvocations: number
  toolResponses: Array<{ id: string; kind: string; bytes: number | null }>
}
const tools = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'imageView', 'imageGeneration', 'collabAgentToolCall'])
const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null
export function apiUsage(onUpdate?: (value: ApiProviderUsage) => void) {
  const calls = new Map<string, ApiProviderUsage['toolResponses'][number]>()
  const usage: ApiProviderUsage = { inputTokens: null, cachedInputTokens: null, outputTokens: null, reasoningTokens: null, toolInvocations: 0, toolResponses: [] }
  function emit() { onUpdate?.({ ...usage, toolInvocations: calls.size, toolResponses: Array.from(calls.values()) }) }
  emit()
  return (method: string, params: Record<string, unknown>) => {
    if (method === 'thread/tokenUsage/updated') {
      const totals = (params.tokenUsage as { total?: Record<string, unknown> } | undefined)?.total
      if (!totals) return
      usage.inputTokens = count(totals.inputTokens) ?? usage.inputTokens
      usage.cachedInputTokens = count(totals.cachedInputTokens) ?? usage.cachedInputTokens
      usage.outputTokens = count(totals.outputTokens) ?? usage.outputTokens
      usage.reasoningTokens = count(totals.reasoningOutputTokens) ?? usage.reasoningTokens
    } else {
      if (method !== 'item/started' && method !== 'item/completed') return
      const item = params.item as Record<string, unknown> | undefined
      if (!item || typeof item.id !== 'string' || typeof item.type !== 'string' || !tools.has(item.type)) return
      const prior = calls.get(item.id)
      const value = item.aggregatedOutput ?? item.result ?? item.error ?? item.contentItems
      const bytes = method === 'item/completed' && value != null
        ? Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value)) : prior?.bytes ?? null
      calls.set(item.id, { id: item.id, kind: item.type, bytes })
    }
    emit()
  }
}
