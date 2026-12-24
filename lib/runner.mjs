import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { spawnSpec, runCapture, AGENT_META, EXTERNAL_AGENT_IDS } from './registry.mjs'
import { clip } from './store.mjs'
import { createUsageAccumulator } from './usage.mjs'
import { contentToActivityText } from './activity.mjs'
import { withProviderSlot, classifyProviderError } from './guard.mjs'

export function killTree(child, signal) {
  if (!child || child.exitCode !== null) return
  try {
    if (process.platform === 'win32' && child.pid) {
      spawnSpec({ command: 'taskkill.exe', prefixArgs: [] }, ['/pid', String(child.pid), '/T', '/F'], {}).unref()
    } else {
      child.kill(signal || 'SIGTERM')
    }
  } catch {
    try { child.kill() } catch {}
  }
}

export function leadSystemPrompt(team, runId, { planningOnly = false } = {}) {
  const roster = team.members.map((m) => `${m.id}: ${m.name} (${m.engine}/${m.model}, thinking=${m.thinking || 'off'})`).join('; ')
  if (planningOnly) {
    return [
      `You are the LEAD agent (${team.lead.engine}/${team.lead.model}) of Omnia team "${team.name}".`,
      'DISPATCH_GATE: LOCKED — THIS IS THE ROLE-CONFIRMATION TURN.',
      'DO NOT call omnia_dispatch, DO NOT start implementing, and DO NOT claim "团队阵容已确认" or that tasks are being dispatched.',
      `Current selected sub-agents (${team.members.length}): ${roster || '(none selected yet)'}.`,
      'First briefly acknowledge the user\'s task goal, then ask the user these 3 concise multiple-choice questions in Chinese (do NOT copy old fixed role titles blindly; base your suggestion on each sub-agent\'s engine and model and the user\'s actual goal):',
      '1. **主 Agent（领队）负责什么？**',
      '   - 1A. 只负责统筹规划、派活调度与最终整合验收（推荐）',
      '   - 1B. 统筹 + 亲自参与核心代码编写',
      '   - 1C. 统筹 + 亲自负责设计审查与打磨',
      '   - 1D. 由我自行决定',
      '2. **子 Agent 阵容确认**（把上面列出的当前成员和模型逐条写出来）：',
      '   - 2A. 就用当前这些成员',
      '   - 2B. 我想添加成员（提示可在输入框右侧「团队」菜单新增）',
      '   - 2C. 我想删除或替换部分成员',
      '3. **每个子 Agent 分别负责什么角色？**（先给出你按各自 Agent/模型特长推荐的一份分工草案）：',
      '   - 3A. 按上面推荐分工开始',
      '   - 3B. 由我根据各 Agent 和它的模型能力自行决定',
      '   - 3C. 我来指定（请直接写每个成员做什么）',
      'End with one short line telling the user they can reply e.g. `1A 2A 3A`, adjust any item, or say `你决定` to start.',
    ].join('\n')
  }
  return [
    `You are the LEAD agent of Omnia run ${runId}, team "${team.name}".`,
    'DISPATCH_GATE: UNLOCKED — The user has confirmed proceeding. Follow their chosen lead role, roster, and per-member assignments strictly.',
    'You coordinate real native coding agents using Omnia team tools whose names start with omnia_.',
    'Call omnia_dispatch in parallel with clear, self-contained briefs and explicit mode ("read" or "write") per task. Do not merely describe delegating: actually delegate.',
    'Use omnia_wait or omnia_task_status to collect all results before summarizing. When a designer/reviewer produces actionable feedback on a writer\'s deliverable, send a focused follow-up via omnia_message or a new omnia_dispatch so the deliverable is actually refined before final delivery.',
    'Write-capable workers run in isolated Git worktrees. Never claim a change was merged: the lead or human must inspect the diff and explicitly merge it through Omnia.',
    'Read-only workers share the project directory. Do not assign a read-only task to modify files.',
    `Available roster: ${roster}.`,
    'Your final response should be a concise, factual integration of the work, including each task status, evidence, and limitations. The user can inspect full task details and diffs in the Omnia panel.',
  ].join('\n')
}

export function runNdjson({ spec, args, cwd, env, prompt, signal, onDelta, onLine, timeoutMs = 20 * 60 * 1000 }) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawnSpec(spec, args, { cwd, env })
    } catch (error) { reject(error); return }
    let buffer = ''
    let stderr = ''
    let done = false
    const state = { text: '', sessionId: null, usage: null, final: null, events: 0 }
    const finish = (error, value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => {
      killTree(child)
      finish(new Error('Omnia runtime turn timed out'))
    }, timeoutMs)
    const onAbort = () => {
      killTree(child)
      finish(Object.assign(new Error('cancelled'), { code: 'ABORTED' }))
    }
    if (signal?.aborted) { onAbort(); return }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (error) => finish(error))
    child.stderr.on('data', (chunk) => {
      stderr = clip(stderr + chunk.toString('utf8'), 12000)
    })
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      let at
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at).replace(/\r$/, '')
        buffer = buffer.slice(at + 1)
        if (!line.trim()) continue
        state.events += 1
        let record
        try { record = JSON.parse(line) } catch { continue }
        try { onLine?.(record, state, onDelta) } catch (error) { finish(error); return }
      }
    })
    child.on('close', (code) => {
      if (buffer.trim()) {
        try {
          const record = JSON.parse(buffer.replace(/\r$/, ''))
          onLine?.(record, state, onDelta)
        } catch {}
      }
      if (done) return
      if (code !== 0) {
        finish(new Error(`native process exit ${code}${stderr ? `\n${stderr}` : ''}`))
        return
      }
      finish(null, { ...state, stderr })
    })
    if (prompt !== undefined) child.stdin.end(prompt)
    else child.stdin.end()
  })
}

export async function runClaude({ spec, prompt, model, thinking, cwd, sessionId, resume, mode, systemPrompt, mcpConfig, signal, onDelta, onActivity }) {
  const sid = sessionId || crypto.randomUUID()
  const usage = createUsageAccumulator()
  const pendingTools = new Map()
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--model', model,
  ]
  if (thinking) args.push('--effort', thinking)
  if (resume) args.push('--resume', sid)
  else args.push('--session-id', sid)
  if (mode === 'read') args.push('--permission-mode', 'plan')
  else args.push('--permission-mode', 'bypassPermissions')
  if (systemPrompt) args.push('--append-system-prompt', systemPrompt)
  if (mcpConfig) {
    args.push('--mcp-config', mcpConfig)
    args.push('--allowedTools', 'mcp__omnia__*')
  }
  let sawDelta = false
  let sawThinkingDelta = false
  const result = await runNdjson({
    spec, args, cwd, env: {}, prompt, signal, onDelta,
    onLine(record, state, emit) {
      const sidValue = record.session_id || record.sessionId
      if (typeof sidValue === 'string' && sidValue.length > 8) state.sessionId = sidValue
      if (record.type === 'stream_event') {
        const ev = record.event
        if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
          sawDelta = true
          state.text += ev.delta.text
          emit(ev.delta.text)
        } else if (ev?.type === 'content_block_delta' && ev.delta?.type === 'thinking_delta' && ev.delta.thinking) {
          sawThinkingDelta = true
          onActivity?.({ kind: 'reasoning', text: ev.delta.thinking })
        }
      } else if (record.type === 'assistant' && Array.isArray(record.message?.content)) {
        const text = record.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('')
        if (text && !sawDelta) state.text = text
        for (const block of record.message.content) {
          if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
            if (!sawThinkingDelta) onActivity?.({ kind: 'reasoning', text: block.thinking })
          } else if (block?.type === 'tool_use' && block.id) {
            pendingTools.set(block.id, { id: block.id, name: block.name || 'tool', input: block.input ?? {}, title: block.name || '工具调用' })
          }
        }
        sawThinkingDelta = false
      } else if (record.type === 'user' && Array.isArray(record.message?.content)) {
        for (const block of record.message.content) {
          if (block?.type !== 'tool_result') continue
          const tool = pendingTools.get(block.tool_use_id) || { id: block.tool_use_id, name: 'tool', input: {} }
          pendingTools.delete(block.tool_use_id)
          onActivity?.({ ...tool, kind: 'tool', output: contentToActivityText(block.content), isError: Boolean(block.is_error) })
        }
      } else if (record.type === 'result') {
        state.final = record
        state.sessionId = record.session_id || state.sessionId || sid
        if (typeof record.result === 'string' && record.result.length && !state.text) state.text = record.result
        if (record.is_error) state.error = typeof record.result === 'string' ? record.result : 'Claude Code returned an error'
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
          state.usage = usage.snapshot()
        } else if (record.usage && typeof record.usage === 'object') {
          const u = record.usage
          usage.add({
            inputTokens: u.inputTokens ?? u.input_tokens,
            outputTokens: u.outputTokens ?? u.output_tokens,
            cacheReadTokens: u.cacheReadInputTokens ?? u.cache_read_input_tokens,
            cacheWriteTokens: u.cacheCreationInputTokens ?? u.cache_creation_input_tokens,
            reasoningTokens: u.thinkingTokens ?? u.output_tokens_details?.thinking_tokens,
          })
          state.usage = usage.snapshot()
        }
      }
    },
  })
  if (result.error) throw new Error(result.error)
  for (const tool of pendingTools.values()) onActivity?.({ ...tool, kind: 'tool', output: '（工具未返回输出）' })
  if (!result.text.trim()) throw new Error(`Claude Code 返回了空回复${result.stderr ? `\n${result.stderr}` : ''}`)
  return { text: result.text, sessionId: result.sessionId || sid, usage: result.usage, raw: null }
}

export async function runPi({ spec, prompt, model, thinking, cwd, sessionDir, sessionId, resume, mode, systemPrompt, piExtension, env, signal, onDelta, onActivity }) {
  const sid = sessionId || crypto.randomUUID()
  const usage = createUsageAccumulator()
  const pendingTools = new Map()
  let thinkingStreamed = false
  const args = ['-p', '--mode', 'json', '--model', model]
  if (thinking) args.push('--thinking', thinking)
  if (sessionDir) args.push('--session-dir', sessionDir)
  args.push('--session-id', sid)
  if (mode === 'read') args.push('--tools', 'read')
  if (systemPrompt) args.push('--append-system-prompt', systemPrompt)
  if (piExtension) args.push('--extension', piExtension)
  args.push(String(prompt || ''))
  let sawDelta = false
  let finalText = ''
  const result = await runNdjson({
    spec, args, cwd, env: env || {}, prompt: undefined, signal, onDelta,
    onLine(record, state, emit) {
      if (record.type === 'session' && record.id) state.sessionId = record.id
      if (record.type === 'message_start') thinkingStreamed = false
      if (record.type === 'message_update') {
        const ev = record.assistantMessageEvent
        if (ev?.type === 'text_delta' && ev.delta) {
          sawDelta = true
          state.text += ev.delta
          emit(ev.delta)
        } else if (ev?.type === 'thinking_delta' && ev.delta) {
          thinkingStreamed = true
          onActivity?.({ kind: 'reasoning', text: ev.delta })
        }
      }
      if (record.type === 'message_end' && record.message?.role === 'assistant') {
        const blocks = Array.isArray(record.message.content) ? record.message.content : []
        const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('')
        if (text) finalText = text
        for (const block of blocks) {
          if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking && !thinkingStreamed) {
            onActivity?.({ kind: 'reasoning', text: block.thinking })
          }
          if (block?.type === 'toolCall' && block.id) {
            pendingTools.set(block.id, { id: block.id, name: block.name || 'tool', input: block.arguments ?? {}, title: block.name || '工具调用' })
          }
        }
        thinkingStreamed = false
        if (record.message.stopReason === 'error') state.error = record.message.errorMessage || 'Pi returned an error'
        if (record.message.usage) {
          const u = record.message.usage
          // Each assistant message_end is one native model call. Tool loops produce
          // several calls inside this single Omnia response, so add them all.
          usage.add({
            inputTokens: u.input,
            outputTokens: u.output,
            cacheReadTokens: u.cacheRead,
            cacheWriteTokens: u.cacheWrite,
            ...(Number(u.reasoning) > 0 ? { reasoningTokens: Number(u.reasoning) } : {}),
          })
          state.usage = usage.snapshot()
        }
      }
      if (record.type === 'tool_execution_end') {
        const id = record.toolCallId || record.toolUseId
        const tool = pendingTools.get(id) || { id, name: record.toolName || 'tool', input: {} }
        pendingTools.delete(id)
        onActivity?.({ ...tool, kind: 'tool', name: record.toolName || tool.name, output: contentToActivityText(record.result ?? record.output ?? record.error), isError: Boolean(record.isError) })
      }
      if (record.type === 'turn_end' && record.message?.stopReason === 'error') state.error = record.message.errorMessage || 'Pi returned an error'
    },
  })
  if (result.error) throw new Error(result.error)
  for (const tool of pendingTools.values()) onActivity?.({ ...tool, kind: 'tool', output: '（工具未返回输出）' })
  const text = sawDelta ? result.text : finalText
  if (!text.trim()) throw new Error(`Pi 返回了空回复${result.stderr ? `\n${result.stderr}` : ''}`)
  return { text, sessionId: result.sessionId || sid, usage: result.usage }
}

export async function runOpenCode({ spec, prompt, model, thinking, cwd, sessionId, resume, mode, systemPrompt, opencodeMcp, signal, onDelta, onActivity }) {
  const args = ['--standalone', 'run', '--format', 'json', '--model', model]
  const usage = createUsageAccumulator()
  const shownTools = new Set()
  const shownReasoning = new Set()
  if (sessionId && resume) args.push('--session', sessionId)
  if (mode === 'read') args.push('--agent', 'plan')
  else args.push('--auto')
  const env = {}
  if (opencodeMcp) {
    const config = {
      mcp: {
        servers: {
          omnia: {
            type: 'local',
            command: opencodeMcp.command,
            environment: opencodeMcp.environment,
            codemode: false,
          },
        },
      },
    }
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
  }
  let sawText = false
  let finalText = ''
  const effectivePrompt = systemPrompt ? `${systemPrompt}\n\n---\nUSER REQUEST:\n${prompt}` : prompt
  const result = await runNdjson({
    spec, args, cwd, env, prompt: effectivePrompt, signal, onDelta,
    onLine(record, state, emit) {
      if (record.sessionID) state.sessionId = record.sessionID
      if (record.type === 'text' && record.part?.text) {
        sawText = true
        state.text += record.part.text
        finalText = record.part.text
        emit(record.part.text)
      }
      if (record.type === 'reasoning' && record.part?.text) {
        const key = record.part.id || `${record.part.text.length}:${record.part.text.slice(0, 80)}`
        if (!shownReasoning.has(key)) {
          shownReasoning.add(key)
          onActivity?.({ kind: 'reasoning', text: record.part.text })
        }
      }
      if (record.type === 'tool_use' && record.part) {
        const part = record.part
        const id = part.callID || part.callId || part.id
        const status = part.state?.status || ''
        if (id && status && !['pending', 'running'].includes(status) && !shownTools.has(id)) {
          shownTools.add(id)
          const state = part.state || {}
          onActivity?.({
            kind: 'tool', id, name: part.tool || 'tool', input: state.input ?? {}, title: state.title || part.tool || '工具调用',
            output: contentToActivityText(state.output ?? state.error ?? state.result ?? ''), isError: ['error', 'failed'].includes(status),
          })
        }
      }
      if (record.type === 'step_finish' && record.part?.tokens) {
        const t = record.part.tokens
        const reasoningTokens = Number(t.reasoning || 0)
        // OpenCode reports reasoning separately from visible output. DSH treats
        // reasoning as a subset of outputTokens. Multiple step_finish events are
        // independent native model calls, so accumulate every billed step.
        usage.add({
          inputTokens: t.input,
          outputTokens: Number(t.output || 0) + (reasoningTokens > 0 ? reasoningTokens : 0),
          cacheReadTokens: t.cache?.read,
          cacheWriteTokens: t.cache?.write,
          ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
        })
        state.usage = usage.snapshot()
      }
      if (record.type === 'error') state.error = record.error?.message || record.message || 'OpenCode returned an error'
    },
  })
  if (result.error) throw new Error(result.error)
  const text = result.text || finalText
  if (!text.trim()) throw new Error(`OpenCode 返回了空回复${result.stderr ? `\n${result.stderr}` : ''}`)
  return { text, sessionId: result.sessionId || sessionId || null, usage: result.usage }
}

function isProtocolUnavailable(error) {
  if (!error || error.code === 'ABORTED') return false
  const classified = classifyProviderError(error).code
  if (['PROVIDER_RATE_LIMITED', 'PROVIDER_QUOTA_EXHAUSTED', 'PROVIDER_AUTH_REQUIRED'].includes(classified)) return false
  return /unknown option|unknown flag|unrecognized (?:option|subcommand|argument)|invalid (?:subcommand|option)|app-server.*timed out|did not return a threadId|--input-format/i.test(String(error.message || ''))
}

export async function runEngine(options) {
  if (!EXTERNAL_AGENT_IDS.includes(options.engine)) throw new Error(`不支持的运行时：${options.engine}`)
  const meta = AGENT_META[options.engine]
  return withProviderSlot(`native:${options.engine}`, options.signal, async () => {
    if (options.engine === 'claude') {
      if (process.env.OMNIA_CLAUDE_ONESHOT !== '1') {
        try {
          const { defaultClaudeStreamPool } = await import('./persistent.mjs')
          return await defaultClaudeStreamPool.runTurn(options)
        } catch (error) {
          if (!isProtocolUnavailable(error)) throw error
        }
      }
      return runClaude(options)
    }
    if (options.engine === 'pi') return runPi(options)
    if (options.engine === 'opencode') return runOpenCode(options)
    if (options.engine === 'codex') {
      if (process.env.OMNIA_CODEX_ONESHOT !== '1') {
        try {
          const { defaultCodexAppServerPool } = await import('./persistent.mjs')
          return await defaultCodexAppServerPool.runTurn(options)
        } catch (error) {
          if (!isProtocolUnavailable(error)) throw error
        }
      }
      const { runExtendedAgent } = await import('./extended.mjs')
      return runExtendedAgent(options)
    }
    if (meta?.protocol === 'acp') {
      const { runAcpAgent } = await import('./acp.mjs')
      const prompt = options.systemPrompt ? `${options.systemPrompt}\n\n---\nUSER REQUEST:\n${options.prompt}` : options.prompt
      return runAcpAgent({
        agent: { name: meta.name, command: options.spec.command, args: meta.acpArgs || ['acp'] },
        spec: options.spec,
        model: options.model,
        prompt,
        cwd: options.cwd,
        resume: options.resume,
        resumeId: options.sessionId,
        signal: options.signal,
        onDelta: options.onDelta,
        onActivity: options.onActivity,
      })
    }
    if (meta?.protocol === 'template') {
      const prompt = options.systemPrompt ? `${options.systemPrompt}\n\n---\nUSER REQUEST:\n${options.prompt}` : options.prompt
      return runCustomAgent({
        agent: { name: meta.name, command: options.spec.command, args: meta.templateArgs || '{prompt}' },
        model: options.model,
        prompt,
        cwd: options.cwd,
        signal: options.signal,
        onDelta: options.onDelta,
      })
    }
    const { runExtendedAgent } = await import('./extended.mjs')
    return runExtendedAgent(options)
  })
}

export function parseTemplateArgs(template) {
  const tokens = []
  const pattern = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g
  let match
  while ((match = pattern.exec(String(template || '')))) {
    const value = match[1] !== undefined ? match[1].replace(/\\([\\"])/g, '$1') : match[2] !== undefined ? match[2] : match[3]
    if (value) tokens.push(value)
  }
  return tokens
}

/**
 * Generic market-agent runner. Command/argument template and model ids come
 * from the user's saved custom-agent definition. Plain text stdout is streamed
 * directly. `{prompt}`, `{model}` and `{cwd}` are substituted per argument;
 * without `{prompt}` the prompt is written to stdin.
 */
export function runCustomAgent({ agent, model, prompt, cwd, signal, onDelta, timeoutMs = 30 * 60 * 1000 }) {
  return new Promise((resolve, reject) => {
    let hasPrompt = false
    const args = parseTemplateArgs(agent.args).map((token) => token
      .replaceAll('{model}', String(model || ''))
      .replaceAll('{cwd}', String(cwd || ''))
      .replaceAll('{prompt}', () => { hasPrompt = true; return String(prompt || '') }))
    let child
    try {
      let command = agent.command
      if (process.platform === 'win32' && !path.isAbsolute(command) && !/\.(?:exe|cmd|bat|com)$/i.test(command)) {
        try {
          const candidates = execFileSync('where.exe', [command], { encoding: 'utf8' }).split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
          command = candidates.find((candidate) => /\.(?:cmd|bat|exe)$/i.test(candidate)) || candidates[0] || command
        } catch {}
      }
      child = spawnSpec({ command, prefixArgs: [] }, args, { cwd, env: {} })
    } catch (error) { reject(error); return }
    let stdout = ''
    let stderr = ''
    let done = false
    const finish = (error, value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => { killTree(child); finish(new Error(`${agent.name} turn timed out`)) }, timeoutMs)
    const onAbort = () => { killTree(child); finish(Object.assign(new Error('cancelled'), { code: 'ABORTED' })) }
    if (signal?.aborted) { onAbort(); return }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (error) => finish(error))
    child.stderr.on('data', (chunk) => { stderr = clip(stderr + chunk.toString('utf8'), 16000) })
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8')
      stdout = clip(stdout + text, 500000)
      if (text) onDelta?.(text)
    })
    child.on('close', (code) => {
      if (code !== 0) {
        finish(new Error(`${agent.name} exited with code ${code}${stderr ? `\n${stderr}` : ''}`))
        return
      }
      if (!stdout.trim()) finish(new Error(`${agent.name} 返回了空回复${stderr ? `\n${stderr}` : ''}`))
      else finish(null, { text: stdout.trim(), sessionId: null, usage: null })
    })
    if (hasPrompt) child.stdin.end()
    else child.stdin.end(String(prompt || ''))
  })
}

export async function runShell(command, args, options = {}) {
  return runCapture({ command, prefixArgs: [] }, args, options)
}
