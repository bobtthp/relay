/**
 * Rough token estimate for memory overhead. Neither agent reports per-source
 * usage and subscription logins cannot call a token-count API, so Relay
 * estimates: ~4 characters per token for ASCII, ~1 token per other character
 * (CJK text tokenizes close to one token per character).
 */
export function estimateTokens(text: string) {
  let ascii = 0
  let other = 0
  for (const character of text) {
    if (character.charCodeAt(0) < 128) ascii++
    else other++
  }
  return Math.ceil(ascii / 4) + other
}

// The budget applies only to Relay-supplied context, never the user's prompt.
export function fitTokens(text: string, budget: number) {
  if (budget < 1) return ''
  if (estimateTokens(text) <= budget) return text
  let units = (budget - 1) * 4
  let length = 0
  for (const ch of text) {
    units -= ch.charCodeAt(0) < 128 ? 1 : 4
    if (units < 0) break
    length += ch.length
  }
  return text.slice(0, length) + '…'
}

type Message = { role: 'user' | 'assistant'; text: string }

/** Only used when Codex needs a fresh native thread. Keep the original goal and newest turns. */
export function recoveryHistory(history: Message[], budget = 12_000) {
  const selected: Message[] = []
  const goal = history.find(message => message.role === 'user')
  const first = goal && fitTokens(goal.text, Math.min(1000, budget))
  if (first) budget -= estimateTokens(first)
  for (const message of history.slice(-40).reverse()) {
    if (budget <= 0) break
    if (message === goal) continue
    const limit = Math.min(2000, budget)
    const text = estimateTokens(message.text) <= limit ? message.text
      : Array.from(fitTokens(Array.from(message.text).reverse().join(''), limit)).reverse().join('')
    if (text) selected.unshift({ role: message.role, text })
    budget -= estimateTokens(text)
  }
  if (first) selected.unshift({ role: 'user', text: first })
  return selected
}
