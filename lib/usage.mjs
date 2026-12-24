/**
 * Token accounting shared by the native engine runners and the DSH adapter.
 *
 * DSH's TokenUsage buckets are disjoint and provider-authoritative:
 *   inputTokens      uncached prompt input
 *   cacheReadTokens  prompt tokens served from cache
 *   cacheWriteTokens prompt tokens written to cache
 *   outputTokens     visible output + reasoning (reasoningTokens is a subset)
 *   totalTokens      exact sum of the four disjoint buckets
 * Every bucket is integer, non-negative and safe. Missing fields are zero only
 * for adapters whose native stream always emits the complete usage object.
 */

export function createUsageAccumulator() {
  let calls = 0
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let reasoningTokens = 0
  let sawReasoning = false

  const count = (value) => {
    const number = Number(value ?? 0)
    return Number.isSafeInteger(number) && number > 0 ? number : 0
  }

  return {
    add(usage) {
      if (!usage || typeof usage !== 'object') return
      calls += 1
      inputTokens += count(usage.inputTokens)
      outputTokens += count(usage.outputTokens)
      cacheReadTokens += count(usage.cacheReadTokens)
      cacheWriteTokens += count(usage.cacheWriteTokens)
      if (usage.reasoningTokens !== undefined) {
        sawReasoning = true
        reasoningTokens += count(usage.reasoningTokens)
      }
    },
    snapshot() {
      if (calls === 0) return null
      return {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
        ...(sawReasoning && reasoningTokens > 0 && reasoningTokens <= outputTokens ? { reasoningTokens } : {}),
      }
    },
  }
}

/** Normalize an already-aggregated provider usage object for DSH's usage chunk. */
export function normalizeReportedUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  const count = (value) => {
    const number = Number(value ?? 0)
    return Number.isSafeInteger(number) && number > 0 ? number : 0
  }
  const inputTokens = count(usage.inputTokens)
  const outputTokens = count(usage.outputTokens)
  const cacheReadTokens = count(usage.cacheReadTokens)
  const cacheWriteTokens = count(usage.cacheWriteTokens)
  const reasoning = count(usage.reasoningTokens)
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
    ...(reasoning > 0 && reasoning <= outputTokens ? { reasoningTokens: reasoning } : {}),
  }
}
