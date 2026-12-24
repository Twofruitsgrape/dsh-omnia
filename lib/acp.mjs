import { spawnSpec } from './registry.mjs'
import { parseTemplateArgs } from './runner.mjs'
import { contentToActivityText } from './activity.mjs'
import { createUsageAccumulator } from './usage.mjs'

/**
 * Small Agent Client Protocol (ACP) stdio JSON-RPC client. It follows the ACP
 * spec strictly with zero vendor-specific branches: initialize,
 * session/new|load, session/prompt, streamed message/thought/tool/usage
 * updates and one-shot permission selection. Used by both curated ACP agents
 * and opt-in custom ACP agents.
 */
export function runAcpAgent({ agent, spec, model, prompt, cwd, resume, resumeId, signal, onDelta, onActivity, timeoutMs = 30 * 60 * 1000 }) {
  return new Promise((resolve, reject) => {
    const launchSpec = spec?.command ? spec : { command: agent.command, prefixArgs: [] }
    const rawArgs = Array.isArray(agent?.args) ? agent.args : parseTemplateArgs(agent?.args)
    const args = rawArgs.map((token) => String(token).replaceAll('{model}', String(model || '')).replaceAll('{cwd}', String(cwd || '')))
    const child = spawnSpec(launchSpec, args, { cwd, env: agent?.env || {} })
    let buffer = ''
    let seq = 0
    let settled = false
    let sessionId = null
    let text = ''
    const usageAcc = createUsageAccumulator()
    let sawUsage = false
    const pending = new Map()
    const tools = new Map()
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      try { child.stdin.end() } catch {}
      try { child.kill() } catch {}
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => finish(new Error('ACP agent timed out')), timeoutMs)
    const onAbort = () => finish(Object.assign(new Error('cancelled'), { code: 'ABORTED' }))
    if (signal?.aborted) { onAbort(); return }
    signal?.addEventListener('abort', onAbort, { once: true })
    const send = (message) => { if (!settled) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`) }
    const request = (method, params, timeout = 60000) => new Promise((resolveRequest, rejectRequest) => {
      const id = ++seq
      const timerRequest = setTimeout(() => { pending.delete(id); rejectRequest(new Error(`ACP ${method} timed out`)) }, timeout)
      pending.set(id, { resolve: (value) => { clearTimeout(timerRequest); resolveRequest(value) }, reject: (error) => { clearTimeout(timerRequest); rejectRequest(error) } })
      send({ id, method, params })
    })
    const updateTool = (update) => {
      const id = update.toolCallId || update.callId || update.id
      if (!id) return
      const current = tools.get(id) || { id, name: update.kind || update.title || 'tool', title: update.title || update.kind || '工具调用', input: update.rawInput ?? {} }
      if (update.title) current.title = update.title
      if (update.rawInput !== undefined) current.input = update.rawInput
      if (update.kind) current.name = update.kind
      tools.set(id, current)
      const status = update.status
      if (['completed', 'failed', 'error'].includes(status)) {
        onActivity?.({ ...current, kind: 'tool', output: contentToActivityText(update.content ?? update.rawOutput ?? update.output ?? ''), isError: status !== 'completed' })
        tools.delete(id)
      }
    }
    const onUpdate = (params) => {
      const update = params?.update || params
      if (!update || typeof update !== 'object') return
      if (params?.sessionId && !sessionId) sessionId = params.sessionId
      const kind = update.sessionUpdate || update.type
      if (kind === 'agent_message_chunk') {
        const chunk = contentToActivityText(update.content)
        if (chunk) { text += chunk; onDelta?.(chunk) }
      } else if (kind === 'agent_thought_chunk') {
        const chunk = contentToActivityText(update.content)
        if (chunk) onActivity?.({ kind: 'reasoning', text: chunk })
      } else if (kind === 'tool_call' || kind === 'tool_call_update') updateTool(update)
      else if (kind === 'usage_update') {
        const tokenUsage = update.usage || update
        if (tokenUsage && typeof tokenUsage === 'object' && (tokenUsage.inputTokens !== undefined || tokenUsage.input_tokens !== undefined)) {
          usageAcc.add({
            inputTokens: tokenUsage.inputTokens ?? tokenUsage.input_tokens,
            outputTokens: tokenUsage.outputTokens ?? tokenUsage.output_tokens,
            cacheReadTokens: tokenUsage.cacheReadTokens ?? tokenUsage.cache_read_tokens ?? tokenUsage.cacheReadInputTokens,
            cacheWriteTokens: tokenUsage.cacheWriteTokens ?? tokenUsage.cache_write_tokens ?? tokenUsage.cacheCreationInputTokens,
            reasoningTokens: tokenUsage.reasoningTokens ?? tokenUsage.reasoning_tokens ?? tokenUsage.thinkingTokens,
          })
          sawUsage = true
        }
      }
    }
    const handle = (message) => {
      if (!message || typeof message !== 'object') return
      if (message.id !== undefined && message.method) {
        if (message.method === 'session/request_permission') {
          const options = Array.isArray(message.params?.options) ? message.params.options : []
          const selected = options.find((option) => option.kind === 'allow_once') || options.find((option) => String(option.kind || '').startsWith('allow_')) || null
          send({ id: message.id, result: { outcome: selected ? { outcome: 'selected', optionId: selected.optionId } : { outcome: 'cancelled' } } })
        } else send({ id: message.id, error: { code: -32601, message: 'Method not supported by Omnia ACP host' } })
        return
      }
      if (message.id !== undefined && pending.has(message.id)) {
        const waiter = pending.get(message.id)
        pending.delete(message.id)
        if (message.error) waiter.reject(new Error(message.error.message || JSON.stringify(message.error)))
        else waiter.resolve(message.result)
        return
      }
      if (message.method === 'session/update') onUpdate(message.params)
    }
    child.on('error', (error) => finish(error))
    child.stderr.on('data', (chunk) => { if (!settled && child.stderr.readableEnded) finish(new Error(chunk.toString('utf8'))) })
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      let at
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at).trim()
        buffer = buffer.slice(at + 1)
        if (!line) continue
        try { handle(JSON.parse(line)) } catch (error) { /* non-protocol diagnostics on stdout are ignored */ }
      }
    })
    child.on('close', (code) => {
      for (const waiter of pending.values()) waiter.reject(new Error(`ACP process exited (${code})`))
      pending.clear()
      if (!settled) finish(new Error(`ACP process exited before completing the turn (code ${code})`))
    })
    ;(async () => {
      await request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'Omnia', version: '0.1.1' },
      })
      if (resume && resumeId) {
        try {
          await request('session/load', { sessionId: resumeId, cwd, mcpServers: [] })
          sessionId = resumeId
        } catch {}
      }
      if (!sessionId) {
        const created = await request('session/new', { cwd, mcpServers: [] })
        sessionId = created?.sessionId || created?.session_id
      }
      if (!sessionId) throw new Error('ACP agent did not return a session id')
      const outcome = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }, timeoutMs)
      for (const tool of tools.values()) onActivity?.({ ...tool, kind: 'tool', output: '（工具未返回最终状态）' })
      if (!text.trim()) { finish(new Error('ACP agent returned an empty response')); return }
      if (outcome?.stopReason === 'cancelled') { finish(Object.assign(new Error('cancelled'), { code: 'ABORTED' })); return }
      finish(null, { text: text.trim(), sessionId, usage: sawUsage ? usageAcc.snapshot() : null })
    })().catch((error) => finish(error))
  })
}
