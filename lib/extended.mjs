import crypto from 'node:crypto'
import { runNdjson } from './runner.mjs'
import { createUsageAccumulator } from './usage.mjs'
import { contentToActivityText } from './activity.mjs'

function num(value) {
  const n = Number(value ?? 0)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function textOf(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map((item) => item?.text ?? textOf(item)).filter(Boolean).join('')
  if (value && typeof value === 'object') return value.text ?? value.content ?? ''
  return ''
}

function addReportedUsage(usage, raw, seen) {
  if (!raw || typeof raw !== 'object') return
  const fingerprint = JSON.stringify(raw)
  if (seen.has(fingerprint)) return
  seen.add(fingerprint)
  const cached = num(raw.cacheReadTokens ?? raw.cache_read_input_tokens ?? raw.cache_read_tokens ?? raw.cacheReadInputTokens ?? raw.cached_input_tokens ?? raw.cached_tokens ?? raw.cached ?? raw.cachedContentTokenCount)
  const cacheWrite = num(raw.cacheWriteTokens ?? raw.cache_write_tokens ?? raw.cacheWriteInputTokens ?? raw.cacheCreationInputTokens ?? raw.cache_creation_input_tokens)
  const rawInput = num(raw.inputTokens ?? raw.input_tokens ?? raw.input ?? raw.prompt_tokens ?? raw.promptTokenCount)
  // OpenAI-style prompt totals include cached prompt tokens; Claude-style input is already uncached.
  const includesCached = raw.cached_input_tokens !== undefined || raw.cached_tokens !== undefined || raw.cached !== undefined || raw.cachedContentTokenCount !== undefined || raw.prompt_tokens !== undefined || raw.promptTokenCount !== undefined
  const inputTokens = includesCached ? Math.max(0, rawInput - cached - cacheWrite) : rawInput
  const reasoning = num(raw.reasoningTokens ?? raw.reasoning_tokens ?? raw.reasoning_output_tokens ?? raw.thinking_tokens ?? raw.thinkingTokens)
  const visibleOrTotalOutput = num(raw.outputTokens ?? raw.output_tokens ?? raw.output ?? raw.completion_tokens ?? raw.candidatesTokenCount)
  const outputTokens = visibleOrTotalOutput + (raw.output_tokens === undefined && raw.outputTokens === undefined && raw.output === undefined ? reasoning : 0)
  usage.add({ inputTokens, outputTokens, cacheReadTokens: cached, cacheWriteTokens: cacheWrite, ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}) })
}

export function argsFor(engine, opts, sid) {
  const { prompt, model, thinking, cwd, resume, mode, systemPrompt } = opts
  const modelId = model && model !== 'default' ? model : ''
  if (engine === 'codex') {
    const options = ['--json', '--skip-git-repo-check', '--color', 'never', '-C', cwd, '--sandbox', mode === 'read' ? 'read-only' : 'workspace-write']
    if (modelId) options.push('--model', modelId)
    if (resume && opts.sessionId) return ['exec', 'resume', opts.sessionId, ...options, prompt]
    return ['exec', ...options, prompt]
  }
  if (engine === 'gemini') {
    const args = ['-p', prompt, '-o', 'stream-json']
    if (modelId) args.push('-m', modelId)
    if (mode === 'read') args.push('--approval-mode', 'plan')
    else args.push('--yolo')
    if (resume && opts.sessionId) args.push('--resume', opts.sessionId)
    else args.push('--session-id', sid)
    return args
  }
  if (engine === 'antigravity') {
    const args = ['-p', prompt, '--output-format', 'stream-json', '--mode', mode === 'read' ? 'plan' : 'accept-edits']
    if (mode !== 'read') args.push('--dangerously-skip-permissions')
    if (modelId) args.push('--model', modelId)
    if (thinking && thinking !== 'off') args.push('--effort', thinking)
    if (resume && opts.sessionId) args.push('--conversation', opts.sessionId)
    return args
  }
  if (engine === 'hermes') {
    const args = ['chat', '-q', prompt, '--oneshot', '--format', 'stream-json']
    if (modelId) args.push('--model', modelId)
    if (thinking && thinking !== 'off') args.push('--reasoning', thinking)
    if (mode !== 'read') args.push('--yolo')
    if (resume && opts.sessionId) args.push('--resume', opts.sessionId)
    return args
  }
  if (engine === 'kimi') {
    const args = ['-p', prompt, '--output-format', 'stream-json']
    if (modelId) args.push('--model', modelId)
    if (mode !== 'read') args.push('--yolo')
    if (resume && opts.sessionId) args.push('--session', opts.sessionId)
    return args
  }
  if (engine === 'qoder') {
    const args = ['-p', prompt, '-o', 'stream-json', '--session-id', resume && opts.sessionId ? opts.sessionId : sid]
    if (modelId) args.push('--model', modelId)
    if (mode !== 'read') args.push('--dangerously-skip-permissions')
    return args
  }
  throw new Error(`不支持的扩展运行时：${engine}`)
}

/**
 * Protocol adapters for first-class extended agents. Text/tool/reasoning
 * events are normalized into the same DSH projections as the original three
 * engines; usage is accumulated per native turn and sessions resume by ID.
 */
export async function runExtendedAgent(opts) {
  const { engine, spec, signal, onDelta, onActivity } = opts
  const sid = opts.sessionId || crypto.randomUUID()
  const prompt = opts.systemPrompt ? `${opts.systemPrompt}\n\n---\nUSER REQUEST:\n${opts.prompt}` : opts.prompt
  const args = argsFor(engine, { ...opts, prompt }, sid)
  const usage = createUsageAccumulator()
  const seenUsage = new Set()
  const seenText = new Set()
  const seenReasoning = new Set()
  const seenTools = new Set()
  const pendingTools = new Map()
  let finalText = ''
  const emitText = (text, key = '') => {
    if (typeof text !== 'string' || !text) return
    if (key && seenText.has(key)) return
    if (key) seenText.add(key)
    finalText += text
    onDelta?.(text)
  }
  const emitReasoning = (text, key = '') => {
    if (typeof text !== 'string' || !text) return
    if (key && seenReasoning.has(key)) return
    if (key) seenReasoning.add(key)
    onActivity?.({ kind: 'reasoning', text })
  }
  const startTool = (id, name, input, title) => {
    if (!id) return
    pendingTools.set(id, { id, name: name || 'tool', input: input ?? {}, title: title || name || '工具调用' })
  }
  const finishTool = (id, output, isError = false, fallback = {}) => {
    const key = id || `${fallback.name || 'tool'}:${fallback.title || ''}`
    if (seenTools.has(key)) return
    seenTools.add(key)
    const tool = pendingTools.get(id) || { id: key, name: fallback.name || 'tool', input: fallback.input ?? {}, title: fallback.title || fallback.name || '工具调用' }
    pendingTools.delete(id)
    onActivity?.({ ...tool, kind: 'tool', output: contentToActivityText(output), isError })
  }
  const onLine = (record) => {
    if (!record || typeof record !== 'object') return
    // Session identity appears under a few names across CLI generations.
    const discovered = record.thread_id || record.session_id || record.sessionId || record.conversation_id || record.sessionID || record.message?.session_id || record.result?.session_id
    if (typeof discovered === 'string' && discovered.length > 3) onLine.sessionId = discovered
    if (record.error || record.type === 'error' || record.type === 'turn.failed') {
      const err = record.error?.message || record.message || record.error
      if (typeof err === 'string' || err?.message) onLine.error = err?.message || err
    }
    if (engine === 'codex') {
      if (record.type === 'item.completed' && record.item) {
        const item = record.item
        if (item.type === 'agent_message') emitText(textOf(item.text ?? item.content), `msg:${item.id || finalText.length}`)
        else if (item.type === 'reasoning') emitReasoning(textOf(item.text ?? item.summary), `reason:${item.id || textOf(item.text).slice(0, 60)}`)
        else if (item.id) finishTool(item.id, item.aggregated_output ?? item.output ?? item.result ?? item.changes ?? item.error ?? '', item.status === 'failed', { name: item.type, input: item.command ?? item.arguments ?? item.query ?? item, title: item.command || item.type })
      } else if (record.type === 'turn.completed') {
        addReportedUsage(usage, record.usage, seenUsage)
      } else if (record.type === 'turn.failed') {
        onLine.error = record.error?.message || 'Codex turn failed'
      }
      return
    }
    if (engine === 'antigravity') {
      if (record.event === 'init') return
      if (record.event === 'result') {
        const result = record.result || {}
        if (result.conversation_id) onLine.sessionId = result.conversation_id
        if (!finalText && typeof result.response === 'string') emitText(result.response, 'result:response')
        addReportedUsage(usage, result.usage, seenUsage)
        if (result.status && !['SUCCESS', 'success', 'completed'].includes(result.status)) onLine.error = result.error?.message || result.message || `Antigravity ${result.status}`
        onLine.stop = true
        return
      }
      if (record.event === 'step_update' && record.step_update) {
        const step = record.step_update
        if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') emitText(step.text_delta, `agy-step:${step.step_index}:${step.text_delta.length}`)
        if (typeof step.thinking_delta === 'string' && step.thinking_delta) emitReasoning(step.thinking_delta, '')
        else if (typeof step.thought_delta === 'string' && step.thought_delta) emitReasoning(step.thought_delta, '')
        else if (typeof step.reasoning === 'string' && step.reasoning) emitReasoning(step.reasoning, `agy-reason:${step.step_index}:${step.reasoning.length}`)
        addReportedUsage(usage, step.usage, seenUsage)
        return
      }
      if (record.event === 'tool_call' || record.event === 'tool_result') {
        const data = record.tool_call || record.tool_result || {}
        if (record.event === 'tool_call') startTool(data.call_id || data.id, data.tool || data.name, data.input || data.arguments || data, data.title)
        else finishTool(data.call_id || data.id, data.output ?? data.result ?? data.error ?? data.content ?? '', data.status === 'ERROR' || data.is_error === true, { name: data.tool || data.name, input: data.input || data.arguments })
        return
      }
    }

    // Claude-compatible stream-json events (also used by several CLI forks).
    if (record.type === 'assistant' && Array.isArray(record.message?.content)) {
      for (const block of record.message.content) {
        if (block?.type === 'text' && block.text) emitText(block.text, `assistant:${record.message.id || finalText.length}:${block.text.length}`)
        if (block?.type === 'thinking' && typeof block.thinking === 'string') emitReasoning(block.thinking, `thinking:${block.thinking.length}:${block.thinking.slice(0, 80)}`)
        if (block?.type === 'tool_use' && block.id) startTool(block.id, block.name, block.input, block.name)
      }
      addReportedUsage(usage, record.message.usage, seenUsage)
      return
    }
    if (record.type === 'user' && Array.isArray(record.message?.content)) {
      for (const block of record.message.content) if (block?.type === 'tool_result') finishTool(block.tool_use_id, block.content, Boolean(block.is_error))
      return
    }

    // Gemini / Antigravity / Hermes style message and tool events.
    if (['message', 'text', 'text_delta', 'assistant_message', 'assistant/message', 'content'].includes(record.type)) {
      const role = record.role || record.message?.role
      const content = typeof record.delta === 'string' ? record.delta : (record.deltaText ?? record.content ?? record.text ?? record.message?.content)
      if (!role || role === 'assistant' || role === 'model') {
        if (record.thought === true || record.type === 'thought') emitReasoning(textOf(content), record.id || `${String(content).length}:${String(content).slice(0, 60)}`)
        else emitText(textOf(content), record.delta === undefined ? `full:${String(content).length}:${String(content).slice(0, 80)}` : '')
      }
      return
    }
    if (['reasoning', 'thinking', 'thought', 'thinking_delta'].includes(record.type)) {
      emitReasoning(textOf(record.text ?? record.delta ?? record.content ?? record.part?.text), record.id || `${textOf(record.text ?? record.delta ?? record.content).slice(0, 80)}`)
      return
    }
    if (['tool_use', 'tool_call', 'tool.start', 'tool_start'].includes(record.type)) {
      const id = record.tool_id || record.tool_call_id || record.callID || record.id || record.tool?.id
      startTool(id, record.tool_name || record.name || record.tool?.name, record.parameters ?? record.input ?? record.arguments ?? record.args ?? {}, record.title || record.tool_name || record.name)
      return
    }
    if (['tool_result', 'tool.call', 'tool_result_event'].includes(record.type)) {
      finishTool(record.tool_id || record.tool_call_id || record.callID || record.id || record.tool?.id, record.output ?? record.result ?? record.content ?? record.error ?? '', record.is_error === true || record.status === 'error')
      return
    }
    if (record.type === 'result') {
      if (typeof record.response === 'string' && !finalText) emitText(record.response, 'result:response')
      else if (typeof record.result === 'string' && !finalText) emitText(record.result, 'result:result')
      addReportedUsage(usage, record.usage ?? record.stats, seenUsage)
      if (record.is_error || record.status === 'error') onLine.error = record.error?.message || record.message || 'Agent returned an error'
      return
    }
    if (record.usage || record.stats || record.tokens) addReportedUsage(usage, record.usage ?? record.stats ?? record.tokens, seenUsage)
  }

  let result
  try {
    result = await runNdjson({ spec, args, cwd: opts.cwd, env: {}, prompt: undefined, signal, onDelta, onLine, timeoutMs: 30 * 60 * 1000 })
  } catch (error) {
    if (engine === 'codex' && /resume|session|thread/i.test(String(error.message))) {
      // A stale native thread id must not wedge the DSH conversation; the
      // adapter can still perform a fresh turn, though cache will be cold.
      throw error
    }
    throw error
  }
  for (const tool of pendingTools.values()) onActivity?.({ ...tool, kind: 'tool', output: '（工具未返回输出）' })
  const text = finalText || result.text || ''
  if (onLine.error) throw new Error(onLine.error)
  if (!text.trim()) throw new Error(`${engine} 返回了空回复`)
  return { text: text.trim(), sessionId: onLine.sessionId || sid, usage: usage.snapshot() }
}
