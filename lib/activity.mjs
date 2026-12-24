import { CURATED_AGENT_IDS } from './catalog.mjs'

/**
 * Bridge between external-agent activity projections and DSH's native tool
 * card execution loop. External engines have already executed their tools;
 * these records only feed DSH's display cards, never a second real tool run.
 */
export const OMNIA_EXTERNAL_TOOL = 'omnia_external_tool_call'
export const EXTERNAL_ACTIVITY_PROVIDERS = new Set([
  'omnia-claude', 'omnia-pi', 'omnia-opencode', 'omnia-custom', 'omnia-team',
  'omnia-codex', 'omnia-antigravity', 'omnia-gemini', 'omnia-hermes', 'omnia-kimi', 'omnia-qoder',
  ...CURATED_AGENT_IDS.map((id) => `omnia-${id}`),
])
export const externalToolOutputs = new Map()

export function contentToActivityText(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map((item) => contentToActivityText(item, depth + 1)).filter(Boolean).join('\n')
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text
    if (value.type === 'image') return '[image]'
    if (Array.isArray(value.content)) return contentToActivityText(value.content, depth + 1)
    if (value.output !== undefined) return contentToActivityText(value.output, depth + 1)
    if (value.result !== undefined) return contentToActivityText(value.result, depth + 1)
    try { return JSON.stringify(value, null, 2) } catch { return String(value) }
  }
  return ''
}

export function recordExternalToolOutput(callId, output, isError = false) {
  const text = String(output ?? '')
  externalToolOutputs.set(callId, { text: text.length > 50000 ? `${text.slice(0, 50000)}\n…` : text, isError: Boolean(isError) })
  while (externalToolOutputs.size > 400) {
    const oldest = externalToolOutputs.keys().next().value
    if (oldest === undefined) break
    externalToolOutputs.delete(oldest)
  }
}
