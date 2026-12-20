import type { ContextUsage, Task } from '../../protocol/src/types.js'
import { isLocalModel, type ProviderSettings } from './provider-settings.js'

const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined

// The cumulative session bill can exceed the window many times. Only the
// latest model request belongs in the context meter.
export function codexContext(raw: unknown): ContextUsage | undefined {
  if (!raw || typeof raw !== 'object') return
  const usage = raw as Record<string, unknown>
  const last = (usage.last ?? usage.last_token_usage) as Record<string, unknown> | undefined
  const input = count(last?.inputTokens ?? last?.input_tokens)
  const output = count(last?.outputTokens ?? last?.output_tokens)
  const usedTokens = count(last?.totalTokens ?? last?.total_tokens) ?? (input == null ? undefined : input + (output ?? 0))
  const windowTokens = count(usage.modelContextWindow ?? usage.model_context_window) || undefined
  if (usedTokens == null && !windowTokens) return
  return { usedTokens, windowTokens }
}

export function claudeContext(usage: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null } | null | undefined): ContextUsage | undefined {
  if (!usage) return
  const input = count(usage.input_tokens)
  if (input == null) return
  const usedTokens = input + (count(usage.output_tokens) ?? 0) + (count(usage.cache_creation_input_tokens) ?? 0) + (count(usage.cache_read_input_tokens) ?? 0)
  return usedTokens ? { usedTokens, estimated: true } : undefined
}

type ContextTask = Pick<Task, 'agent' | 'model' | 'context' | 'autoCompact'>
export function contextStatus(task: ContextTask, settings: ProviderSettings) {
  const local = task.agent === 'Codex' && isLocalModel(task.model) ? settings.localModel : undefined
  const claude = task.agent === 'Claude'
  const windowTokens = (claude ? settings.claudeContextWindow : undefined) ?? task.context?.windowTokens ?? local?.contextWindow
  const percent = (claude && settings.claudeAutoCompactPercent) || 80
  const threshold = local?.autoCompactTokenLimit ?? (windowTokens ? Math.ceil(windowTokens * percent / 100) : undefined)
  return {
    autoCompact: task.autoCompact !== false,
    context: { ...task.context, windowTokens, threshold, ...(local?.autoCompactTokenLimit == null ? { thresholdPercent: percent } : {}) },
  }
}

/** Require a new measurement on an ordinary successful turn. A compaction
 * boundary or a manual/automatic compact turn consumes the trigger. */
export class ContextMonitor {
  private fresh = new WeakSet<Task>()
  private compacting = new WeakSet<Task>()
  private boundary = new WeakSet<Task>()

  start(task: Task, compact = false) {
    this.fresh.delete(task)
    this.boundary.delete(task)
    if (compact) this.compacting.add(task)
    else this.compacting.delete(task)
  }

  update(task: Task, usage: ContextUsage) {
    task.context = { ...usage, windowTokens: usage.windowTokens ?? task.context?.windowTokens }
    if (usage.usedTokens != null) this.fresh.add(task)
  }

  compacted(task: Task, postTokens?: number) {
    this.start(task, true)
    this.boundary.add(task)
    task.context = { windowTokens: task.context?.windowTokens, usedTokens: count(postTokens), estimated: task.agent === 'Claude' }
  }

  hasPostCompactUsage(task: Task) {
    return this.boundary.has(task) || this.fresh.has(task)
  }

  shouldCompact(task: Task, settings: ProviderSettings) {
    const { context, autoCompact } = contextStatus(task, settings)
    return autoCompact && task.status === 'completed' && !!task.remoteSessionId &&
      !task.pendingApprovals?.length && !task.handoffPending && !task.projectInstructionReloadPending &&
      this.fresh.has(task) && !this.compacting.has(task) &&
      context.threshold != null && context.usedTokens != null && context.usedTokens >= context.threshold
  }
}
