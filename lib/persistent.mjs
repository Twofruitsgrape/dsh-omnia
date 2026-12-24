import crypto from 'node:crypto'
import { spawnSpec } from './registry.mjs'
import { killTree } from './runner.mjs'
import { createUsageAccumulator } from './usage.mjs'
import { contentToActivityText } from './activity.mjs'

const DEFAULT_IDLE_MS = 10 * 60 * 1000

function num(value) {
  const n = Number(value ?? 0)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function addOpenAiStyleUsage(usage, raw, seen) {
  if (!raw || typeof raw !== 'object') return
  const fp = JSON.stringify(raw)
  if (seen.has(fp)) return
  seen.add(fp)
  const cached = num(raw.cached_input_tokens ?? raw.cachedInputTokens ?? raw.cached_tokens ?? raw.cacheReadTokens ?? raw.cache_read_input_tokens)
  const cacheWrite = num(raw.cache_write_tokens ?? raw.cacheWriteTokens ?? raw.cache_creation_input_tokens)
  const rawInput = num(raw.input_tokens ?? raw.inputTokens ?? raw.prompt_tokens)
  const includesCached = raw.cached_input_tokens !== undefined || raw.cachedInputTokens !== undefined || raw.cached_tokens !== undefined || raw.prompt_tokens !== undefined
  const inputTokens = includesCached ? Math.max(0, rawInput - cached - cacheWrite) : rawInput
  const reasoning = num(raw.reasoning_output_tokens ?? raw.reasoningOutputTokens ?? raw.reasoning_tokens ?? raw.reasoningTokens ?? raw.thinking_tokens)
  const outputBase = num(raw.output_tokens ?? raw.outputTokens ?? raw.completion_tokens)
  const outputTokens = outputBase + (raw.output_tokens === undefined && raw.outputTokens === undefined ? reasoning : 0)
  usage.add({ inputTokens, outputTokens, cacheReadTokens: cached, cacheWriteTokens: cacheWrite, ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}) })
}

function addClaudeUsage(usage, record) {
  if (record.modelUsage && typeof record.modelUsage === 'object' && Object.keys(record.modelUsage).length) {
    for (const item of Object.values(record.modelUsage)) {
      if (!item || typeof item !== 'object') continue
      usage.add({
        inputTokens: item.inputTokens ?? item.input_tokens,
        outputTokens: item.outputTokens ?? item.output_tokens,
        cacheReadTokens: item.cacheReadInputTokens ?? item.cache_read_input_tokens,
        cacheWriteTokens: item.cacheCreationInputTokens ?? item.cache_creation_input_tokens,
        reasoningTokens: item.thinkingTokens ?? item.output_tokens_details?.thinking_tokens,
      })
    }
    return
  }
  const u = record.usage
  if (u && typeof u === 'object') {
    usage.add({
      inputTokens: u.inputTokens ?? u.input_tokens,
      outputTokens: u.outputTokens ?? u.output_tokens,
      cacheReadTokens: u.cacheReadInputTokens ?? u.cache_read_input_tokens,
      cacheWriteTokens: u.cacheCreationInputTokens ?? u.cache_creation_input_tokens,
      reasoningTokens: u.thinkingTokens ?? u.output_tokens_details?.thinking_tokens,
    })
  }
}

/**
 * Persistent bidirectional Claude Code stream-json session pool.
 * Reuses a single live CLI process per `(cwd, model, thinking, mode, sessionId, mcpConfig)`
 * so multi-turn chats skip repeated startup cost while keeping every native flag
 * (`--effort`, `--permission-mode`, `--mcp-config`, exact `modelUsage` cache buckets).
 */
export class ClaudeStreamPool {
  constructor({ idleMs = DEFAULT_IDLE_MS } = {}) {
    this.idleMs = idleMs
    this.entries = new Map()
  }

  _keyFor(opts) {
    return JSON.stringify([
      opts.spec?.command || '',
      opts.spec?.prefixArgs || [],
      opts.cwd || '',
      opts.model || '',
      opts.thinking || '',
      opts.mode || '',
      opts.systemPrompt || '',
      opts.mcpConfig || '',
      opts.sessionId || '',
    ])
  }

  dispose(key) {
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    clearTimeout(entry.idleTimer)
    entry.alive = false
    try { entry.child.stdin.end() } catch {}
    killTree(entry.child)
  }

  disposeAll() {
    for (const key of [...this.entries.keys()]) this.dispose(key)
  }

  _spawn(opts, key) {
    const sid = opts.sessionId || crypto.randomUUID()
    const args = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--model', opts.model,
    ]
    if (opts.thinking) args.push('--effort', opts.thinking)
    if (opts.resume) args.push('--resume', sid)
    else args.push('--session-id', sid)
    if (opts.mode === 'read') args.push('--permission-mode', 'plan')
    else args.push('--permission-mode', 'bypassPermissions')
    if (opts.systemPrompt) args.push('--append-system-prompt', opts.systemPrompt)
    if (opts.mcpConfig) {
      args.push('--mcp-config', opts.mcpConfig)
      args.push('--allowedTools', 'mcp__omnia__*')
    }
    const child = spawnSpec(opts.spec, args, { cwd: opts.cwd, env: opts.env || {} })
    const entry = {
      key,
      child,
      sessionId: sid,
      alive: true,
      buffer: '',
      stderr: '',
      activeTurn: null,
      idleTimer: null,
      touchIdle: () => {
        clearTimeout(entry.idleTimer)
        entry.idleTimer = setTimeout(() => {
          if (!entry.activeTurn) this.dispose(key)
        }, this.idleMs)
        entry.idleTimer.unref?.()
      },
    }
    entry.touchIdle()

    child.stderr?.on('data', (chunk) => {
      entry.stderr = `${entry.stderr}${chunk.toString('utf8')}`.slice(-8000)
    })
    child.stdout?.on('data', (chunk) => {
      entry.buffer += chunk.toString('utf8')
      let at
      while ((at = entry.buffer.indexOf('\n')) >= 0) {
        const line = entry.buffer.slice(0, at).replace(/\r$/, '')
        entry.buffer = entry.buffer.slice(at + 1)
        if (!line.trim()) continue
        let record
        try { record = JSON.parse(line) } catch { continue }
        const sidValue = record.session_id || record.sessionId
        if (typeof sidValue === 'string' && sidValue.length > 8) entry.sessionId = sidValue
        entry.activeTurn?.onRecord(record)
      }
    })
    const onDead = (reason) => {
      if (!entry.alive) return
      entry.alive = false
      clearTimeout(entry.idleTimer)
      if (this.entries.get(key) === entry) this.entries.delete(key)
      const turn = entry.activeTurn
      entry.activeTurn = null
      if (turn) turn.fail(reason)
    }
    child.on('error', (error) => onDead(error))
    child.on('close', (code) => {
      const detail = entry.stderr.trim() ? `\n${entry.stderr.trim()}` : ''
      onDead(new Error(`Claude stream process exited (${code})${detail}`))
    })
    this.entries.set(key, entry)
    return entry
  }

  runTurn(opts) {
    const key = this._keyFor(opts)
    let entry = this.entries.get(key)
    if (!entry || !entry.alive || entry.activeTurn) {
      if (entry && !entry.alive) this.dispose(key)
      entry = this._spawn(opts, key)
    }
    const { prompt, signal, onDelta, onActivity, timeoutMs = 20 * 60 * 1000 } = opts
    clearTimeout(entry.idleTimer)

    return new Promise((resolve, reject) => {
      const usage = createUsageAccumulator()
      const pendingTools = new Map()
      let settled = false
      let sawDelta = false
      let sawThinkingDelta = false
      let text = ''
      let turnError = null

      const finish = (error, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (entry.activeTurn === turn) entry.activeTurn = null
        if (error) {
          this.dispose(key)
          reject(error)
        } else {
          entry.touchIdle()
          resolve(value)
        }
      }

      const timer = setTimeout(() => finish(new Error('Claude stream turn timed out')), timeoutMs)
      const onAbort = () => finish(Object.assign(new Error('cancelled'), { code: 'ABORTED' }))
      if (signal?.aborted) { onAbort(); return }
      signal?.addEventListener('abort', onAbort, { once: true })

      const turn = {
        fail: (err) => finish(err),
        onRecord: (record) => {
          if (record.type === 'stream_event') {
            const ev = record.event
            if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
              sawDelta = true
              text += ev.delta.text
              onDelta?.(ev.delta.text)
            } else if (ev?.type === 'content_block_delta' && ev.delta?.type === 'thinking_delta' && ev.delta.thinking) {
              sawThinkingDelta = true
              onActivity?.({ kind: 'reasoning', text: ev.delta.thinking })
            }
            return
          }
          if (record.type === 'assistant' && Array.isArray(record.message?.content)) {
            const full = record.message.content.filter((b) => b?.type === 'text').map((b) => b.text).join('')
            if (full && !sawDelta) text = full
            for (const block of record.message.content) {
              if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
                if (!sawThinkingDelta) onActivity?.({ kind: 'reasoning', text: block.thinking })
              } else if (block?.type === 'tool_use' && block.id) {
                pendingTools.set(block.id, { id: block.id, name: block.name || 'tool', input: block.input ?? {}, title: block.name || '工具调用' })
              }
            }
            sawThinkingDelta = false
            return
          }
          if (record.type === 'user' && Array.isArray(record.message?.content)) {
            for (const block of record.message.content) {
              if (block?.type !== 'tool_result') continue
              const tool = pendingTools.get(block.tool_use_id) || { id: block.tool_use_id, name: 'tool', input: {} }
              pendingTools.delete(block.tool_use_id)
              onActivity?.({ ...tool, kind: 'tool', output: contentToActivityText(block.content), isError: Boolean(block.is_error) })
            }
            return
          }
          if (record.type === 'result') {
            if (typeof record.result === 'string' && record.result.length && !text) text = record.result
            if (record.is_error) turnError = typeof record.result === 'string' ? record.result : 'Claude Code returned an error'
            addClaudeUsage(usage, record)
            for (const tool of pendingTools.values()) onActivity?.({ ...tool, kind: 'tool', output: '（工具未返回输出）' })
            pendingTools.clear()
            if (turnError) {
              finish(new Error(turnError))
              return
            }
            if (!text.trim()) {
              finish(new Error(`Claude Code 返回了空回复${entry.stderr.trim() ? `\n${entry.stderr.trim()}` : ''}`))
              return
            }
            finish(null, { text, sessionId: record.session_id || entry.sessionId, usage: usage.snapshot(), raw: null })
          }
        },
      }
      entry.activeTurn = turn
      const payload = {
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: String(prompt ?? '') }] },
      }
      try {
        entry.child.stdin.write(`${JSON.stringify(payload)}\n`)
      } catch (error) {
        finish(error)
      }
    })
  }
}

/**
 * Persistent Codex app-server JSON-RPC 2.0 pool.
 * Preserves native `thread`, `sandbox`, `approval`, streaming reasoning/items
 * and exact cached token usage across turns with zero cold-start overhead.
 */
export class CodexAppServerPool {
  constructor({ idleMs = DEFAULT_IDLE_MS } = {}) {
    this.idleMs = idleMs
    this.entries = new Map()
  }

  _keyFor(opts) {
    return JSON.stringify([
      opts.spec?.command || '',
      opts.spec?.prefixArgs || [],
      opts.cwd || '',
      opts.mode || '',
    ])
  }

  dispose(key) {
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    clearTimeout(entry.idleTimer)
    entry.alive = false
    for (const waiter of entry.pending.values()) waiter.reject(new Error('Codex app-server closed'))
    entry.pending.clear()
    try { entry.child.stdin.end() } catch {}
    killTree(entry.child)
  }

  disposeAll() {
    for (const key of [...this.entries.keys()]) this.dispose(key)
  }

  async _ensureServer(opts, key) {
    const existing = this.entries.get(key)
    if (existing?.alive && existing.initialized) return existing
    if (existing) this.dispose(key)

    const args = ['app-server']
    const child = spawnSpec(opts.spec, args, { cwd: opts.cwd, env: opts.env || {} })
    const entry = {
      key,
      child,
      alive: true,
      initialized: false,
      seq: 0,
      buffer: '',
      stderr: '',
      pending: new Map(),
      activeTurn: null,
      idleTimer: null,
      touchIdle: () => {
        clearTimeout(entry.idleTimer)
        entry.idleTimer = setTimeout(() => {
          if (!entry.activeTurn) this.dispose(key)
        }, this.idleMs)
        entry.idleTimer.unref?.()
      },
      send: (message) => {
        if (!entry.alive) throw new Error('Codex app-server is not running')
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
      },
      request: (method, params, timeoutMs = 30000) => new Promise((resolve, reject) => {
        const id = ++entry.seq
        const timer = setTimeout(() => {
          entry.pending.delete(id)
          reject(new Error(`Codex app-server ${method} timed out`))
        }, timeoutMs)
        entry.pending.set(id, {
          resolve: (value) => { clearTimeout(timer); resolve(value) },
          reject: (error) => { clearTimeout(timer); reject(error) },
        })
        try { entry.send({ id, method, params }) } catch (error) {
          clearTimeout(timer)
          entry.pending.delete(id)
          reject(error)
        }
      }),
    }

    child.stderr?.on('data', (chunk) => {
      entry.stderr = `${entry.stderr}${chunk.toString('utf8')}`.slice(-8000)
    })
    child.stdout?.on('data', (chunk) => {
      entry.buffer += chunk.toString('utf8')
      let at
      while ((at = entry.buffer.indexOf('\n')) >= 0) {
        const line = entry.buffer.slice(0, at).replace(/\r$/, '')
        entry.buffer = entry.buffer.slice(at + 1)
        if (!line.trim()) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.id !== undefined && msg.method) {
          // Server-initiated approval request: obey current mode conservatively.
          const isRead = opts.mode === 'read'
          const decision = isRead ? 'decline' : 'accept'
          try { entry.send({ id: msg.id, result: { decision } }) } catch {}
          continue
        }
        if (msg.id !== undefined && entry.pending.has(msg.id)) {
          const waiter = entry.pending.get(msg.id)
          entry.pending.delete(msg.id)
          if (msg.error) waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
          else waiter.resolve(msg.result)
          continue
        }
        if (msg.method) entry.activeTurn?.onNotification(msg.method, msg.params || {})
      }
    })
    const onDead = (error) => {
      if (!entry.alive) return
      entry.alive = false
      clearTimeout(entry.idleTimer)
      if (this.entries.get(key) === entry) this.entries.delete(key)
      for (const waiter of entry.pending.values()) waiter.reject(error)
      entry.pending.clear()
      const turn = entry.activeTurn
      entry.activeTurn = null
      if (turn) turn.fail(error)
    }
    child.on('error', onDead)
    child.on('close', (code) => {
      const detail = entry.stderr.trim() ? `\n${entry.stderr.trim()}` : ''
      onDead(new Error(`Codex app-server exited (${code})${detail}`))
    })

    this.entries.set(key, entry)
    try {
      await entry.request('initialize', {
        clientInfo: { name: 'dsh-omnia', title: 'Omnia', version: '0.3.0' },
        capabilities: { experimentalApi: true },
      }, 15000)
      entry.initialized = true
      entry.touchIdle()
      return entry
    } catch (error) {
      this.dispose(key)
      throw error
    }
  }

  async runTurn(opts) {
    const key = this._keyFor(opts)
    const entry = await this._ensureServer(opts, key)
    clearTimeout(entry.idleTimer)
    const { prompt, model, thinking, cwd, resume, sessionId, mode, systemPrompt, signal, onDelta, onActivity, timeoutMs = 20 * 60 * 1000 } = opts
    const modelId = model && model !== 'default' ? model : undefined
    const sandbox = mode === 'read' ? 'read-only' : 'workspace-write'

    let threadId = null
    if (resume && sessionId) {
      try {
        const resumed = await entry.request('thread/resume', { threadId: sessionId }, 15000)
        threadId = resumed?.threadId || resumed?.thread?.id || sessionId
      } catch {
        threadId = null
      }
    }
    if (!threadId) {
      const params = {
        cwd,
        sandbox,
        ...(modelId ? { model: modelId } : {}),
        ...(systemPrompt ? { baseInstructions: systemPrompt } : {}),
        ...(thinking && thinking !== 'off' ? { config: { model_reasoning_effort: thinking } } : {}),
      }
      const started = await entry.request('thread/start', params, 20000)
      threadId = started?.threadId || started?.thread?.id
    }
    if (!threadId) {
      this.dispose(key)
      throw new Error('Codex app-server did not return a threadId')
    }

    return new Promise((resolve, reject) => {
      const usage = createUsageAccumulator()
      const seenUsage = new Set()
      const seenTools = new Set()
      const seenReasoning = new Set()
      let text = ''
      let settled = false
      let turnError = null

      const finish = (error, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (entry.activeTurn === turn) entry.activeTurn = null
        if (error) {
          this.dispose(key)
          reject(error)
        } else {
          entry.touchIdle()
          resolve(value)
        }
      }

      const timer = setTimeout(() => finish(new Error('Codex app-server turn timed out')), timeoutMs)
      const onAbort = () => finish(Object.assign(new Error('cancelled'), { code: 'ABORTED' }))
      if (signal?.aborted) { onAbort(); return }
      signal?.addEventListener('abort', onAbort, { once: true })

      const turn = {
        fail: (err) => finish(err),
        onNotification: (method, params) => {
          if (method === 'item/agentMessage/delta' || method === 'agent_message_delta') {
            const delta = params.delta || params.text || ''
            if (delta) { text += delta; onDelta?.(delta) }
            return
          }
          if (method === 'item/reasoning/delta' || method === 'reasoning_delta') {
            const delta = params.delta || params.text || ''
            if (delta) onActivity?.({ kind: 'reasoning', text: delta })
            return
          }
          if (method === 'item/completed' && params.item) {
            const item = params.item
            if (item.type === 'agent_message' || item.type === 'agentMessage') {
              const full = typeof item.text === 'string' ? item.text : ''
              if (full && !text) { text = full; onDelta?.(full) }
            } else if (item.type === 'reasoning') {
              const r = typeof item.text === 'string' ? item.text : (Array.isArray(item.summary) ? item.summary.join('\n') : '')
              const rKey = item.id || r.slice(0, 60)
              if (r && !seenReasoning.has(rKey)) {
                seenReasoning.add(rKey)
                onActivity?.({ kind: 'reasoning', text: r })
              }
            } else if (item.id && !seenTools.has(item.id)) {
              seenTools.add(item.id)
              onActivity?.({
                kind: 'tool',
                id: item.id,
                name: item.type || 'tool',
                title: item.command || item.type || '工具调用',
                input: item.command ?? item.arguments ?? item.query ?? item,
                output: contentToActivityText(item.aggregated_output ?? item.aggregatedOutput ?? item.output ?? item.result ?? item.error ?? ''),
                isError: item.status === 'failed',
              })
            }
            return
          }
          if (method === 'thread/tokenUsage/updated' || method === 'token_usage/updated') {
            addOpenAiStyleUsage(usage, params.usage || params.tokenUsage?.last || params.tokenUsage, seenUsage)
            return
          }
          if (method === 'turn/failed' || method === 'error') {
            turnError = params.error?.message || params.message || 'Codex turn failed'
            finish(new Error(turnError))
            return
          }
          if (method === 'turn/completed') {
            addOpenAiStyleUsage(usage, params.usage || params.turn?.usage, seenUsage)
            if (params.turn?.status === 'failed') {
              finish(new Error(params.turn?.error?.message || turnError || 'Codex turn failed'))
              return
            }
            if (!text.trim()) {
              finish(new Error('Codex app-server 返回了空回复'))
              return
            }
            finish(null, { text: text.trim(), sessionId: threadId, usage: usage.snapshot() })
          }
        },
      }
      entry.activeTurn = turn
      entry.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: String(prompt ?? '') }],
      }, 20000).catch((error) => finish(error))
    })
  }
}

export const defaultClaudeStreamPool = new ClaudeStreamPool()
export const defaultCodexAppServerPool = new CodexAppServerPool()

export function disposeAllPersistentPools() {
  defaultClaudeStreamPool.disposeAll()
  defaultCodexAppServerPool.disposeAll()
}
