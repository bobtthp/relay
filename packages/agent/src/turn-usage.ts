import type { TokenUsage } from '../../protocol/src/types.js'

/** Event method for the tokens one turn used; the browser shows it under that turn's reply. */
export const TURN_USAGE_METHOD = 'relay/turnUsage'

const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0

/** The thread's running total from a Codex `thread/tokenUsage/updated` notification. */
export function codexUsageTotal(params: Record<string, unknown>): TokenUsage | undefined {
  const total = (params.tokenUsage as { total?: Record<string, unknown> } | undefined)?.total
  if (!total || typeof total.totalTokens !== 'number') return undefined
  return { inputTokens: count(total.inputTokens), cachedInputTokens: count(total.cachedInputTokens), outputTokens: count(total.outputTokens), totalTokens: count(total.totalTokens) }
}

export function usageDelta(before: TokenUsage, after: TokenUsage): TokenUsage | undefined {
  const delta = {
    inputTokens: after.inputTokens - before.inputTokens,
    cachedInputTokens: after.cachedInputTokens - before.cachedInputTokens,
    outputTokens: after.outputTokens - before.outputTokens,
    totalTokens: after.totalTokens - before.totalTokens,
  }
  // A total that went down is not one running count (a new thread, say): no reliable figure.
  if (Object.values(delta).some(value => value < 0) || delta.totalTokens === 0) return undefined
  return delta
}

const zero: TokenUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }

/**
 * Codex reports only a thread's running total, so a turn's usage is the total
 * at its end minus the total when it started. `knownTotal` supplies the total
 * when this process has not seen one yet, as for a thread resumed from disk.
 */
export class CodexTurnUsage {
  private totals = new Map<string, TokenUsage>()
  private baselines = new Map<string, TokenUsage>()

  update(threadId: string, total: TokenUsage) { this.totals.set(threadId, total) }

  start(threadId: string, knownTotal: () => TokenUsage | undefined) {
    const baseline = this.totals.get(threadId) ?? knownTotal() ?? zero
    this.totals.set(threadId, baseline)
    this.baselines.set(threadId, baseline)
  }

  finish(threadId: string): TokenUsage | undefined {
    const baseline = this.baselines.get(threadId)
    this.baselines.delete(threadId)
    const total = this.totals.get(threadId)
    return baseline && total ? usageDelta(baseline, total) : undefined
  }
}

export function turnUsageText(usage: TokenUsage) {
  const number = (value: number) => value.toLocaleString('en-US')
  return `Turn tokens: ${number(usage.totalTokens)} total · ${number(usage.inputTokens)} input (${number(usage.cachedInputTokens)} cached) · ${number(usage.outputTokens)} output`
}
