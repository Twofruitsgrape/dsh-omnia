import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { AGENT_BY_PROVIDER, AGENT_META, EXTERNAL_AGENT_IDS, PROVIDER_BY_AGENT } from './registry.mjs'
import { runEngine, runCustomAgent, leadSystemPrompt } from './runner.mjs'
import { ensureDir, nowIso, clip } from './store.mjs'
import { parseDshModelId } from './team.mjs'
import { normalizeReportedUsage } from './usage.mjs'
import { OMNIA_EXTERNAL_TOOL, recordExternalToolOutput } from './activity.mjs'
import { runAcpAgent } from './acp.mjs'
import { withProviderSlot, classifyProviderError } from './guard.mjs'
import { getWorkingDirectory } from './host-compat.mjs'

const PROVIDER_NAMES = Object.fromEntries([
  ...EXTERNAL_AGENT_IDS.map((id) => [PROVIDER_BY_AGENT[id], `Omnia · ${AGENT_META[id]?.name || id}`]),
  ['omnia-team', 'Omnia · Team'],
  ['omnia-custom', 'Omnia · Custom Agents'],
])

function isRealUserMessage(message, text) {
  return message?.source?.kind === 'user' || (
    !text.trimStart().startsWith('<system-reminder>')
    && !text.trimStart().startsWith('<project_instructions>')
  )
}

function plainText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((block) => block && block.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n')
}

/**
 * Extract the conversation the user actually sees. DSH appends synthetic
 * project/runtime reminders as role=user messages; those are not part of the
 * dialogue and must not be handed to another agent as if the user wrote them.
 */
export function conversationForPrompt(messages) {
  const items = []
  if (!Array.isArray(messages)) return { prior: [], current: '' }
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    if (message.role === 'user') {
      const text = plainText(message.content)
      if (!text.trim() || !isRealUserMessage(message, text)) continue
      items.push({ role: 'user', text })
    } else if (message.role === 'assistant') {
      const text = plainText(message.content)
      if (text.trim()) items.push({ role: 'assistant', text })
      else if (Array.isArray(message.content) && message.content.some((block) => block && block.type !== 'text' && block.type !== 'reasoning')) {
        items.push({ role: 'assistant', text: '(The assistant performed tool actions.)' })
      }
    }
  }
  let currentIndex = -1
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index].role === 'user') { currentIndex = index; break }
  }
  if (currentIndex < 0) return { prior: [], current: '' }
  return { prior: items.slice(0, currentIndex), current: items[currentIndex].text }
}

function lastUserPrompt(messages) {
  return conversationForPrompt(messages).current
}

function isRosterSignatureSame(a, b) {
  return String(a || '') === String(b || '')
}

export function teamRosterSignature(team) {
  const lead = `${team.lead.engine}/${team.lead.model}`
  const members = (team.members || []).map((m) => `${m.id}:${m.engine}/${m.model}`).sort().join(',')
  return `${team.id}|${lead}|${members}`
}

export function shouldRequireTeamPlanning({ planState, team, userPrompt }) {
  const text = String(userPrompt || '').trim()
  const sig = teamRosterSignature(team)
  const explicitSkip = /不用问|直接开始干|直接派活|跳过确认/.test(text)
  if (explicitSkip) return { planningOnly: false, nextStatus: 'confirmed', sig }
  const wantsRosterEdit = /先添加|先删|删除某个|去掉|换个模型|换一个|先改一下|等等|再加一个/.test(text) && !/1[a-d]|2a|开始|确认|你决定/i.test(text)
  if (!planState || !isRosterSignatureSame(planState.signature, sig)) {
    return { planningOnly: true, nextStatus: 'awaiting_confirm', sig }
  }
  if (planState.status === 'awaiting_confirm') {
    if (wantsRosterEdit) return { planningOnly: true, nextStatus: 'awaiting_confirm', sig }
    return { planningOnly: false, nextStatus: 'confirmed', sig }
  }
  return { planningOnly: false, nextStatus: 'confirmed', sig }
}

export function inheritedPrompt(prior, current, engineName) {
  if (!prior.length) return current
  const transcript = prior.map((item) => `${item.role === 'user' ? 'USER' : 'ASSISTANT'}:\n${item.text}`).join('\n\n')
  return [
    `You are ${engineName}, taking over an ongoing conversation in DeepSeek Harness through Omnia.`,
    'The transcript below is the shared conversation history produced by earlier assistants (which may be other Agent engines). Treat it as authoritative context: preserve the user\'s goals, decisions, constraints, file paths, and unfinished work. Do not repeat or summarize the transcript unless asked; continue the conversation by answering the latest user request.',
    `<shared_conversation_history messages="${prior.length}">`,
    transcript,
    '</shared_conversation_history>',
    '',
    'USER\'S LATEST REQUEST:',
    current,
  ].join('\n')
}

export function deltaHandoffPrompt(missed, current, engineName) {
  if (!missed.length) return current
  const transcript = missed.map((item) => `${item.role === 'user' ? 'USER' : 'ASSISTANT'}:\n${item.text}`).join('\n\n')
  return [
    `[Omnia delta sync for ${engineName}]`,
    'While you were away, the user continued this conversation with another Agent. Below are ONLY the new messages since your last turn; your earlier native context remains active. Incorporate them silently without repeating them, then answer the latest user request.',
    `<missed_conversation_messages count="${missed.length}">`,
    transcript,
    '</missed_conversation_messages>',
    '',
    'USER\'S LATEST REQUEST:',
    current,
  ].join('\n')
}

export function resolveTurnHandoff({ mapping, engine, prior, current, engineName, sessionId, root }) {
  const hasNative = Boolean(mapping?.nativeSessionId) && mapping.engine === engine
  const synced = Number.isInteger(mapping?.syncedHistoryCount) ? mapping.syncedHistoryCount : -1
  if (hasNative && synced === prior.length) {
    return { resume: true, sessionId: mapping.nativeSessionId, prompt: current, mode: 'resume' }
  }
  if (hasNative && synced >= 0 && synced < prior.length) {
    const missed = prior.slice(synced)
    return {
      resume: true,
      sessionId: mapping.nativeSessionId,
      prompt: deltaHandoffPrompt(missed, current, engineName),
      mode: 'delta',
    }
  }
  return {
    resume: false,
    sessionId: null,
    prompt: promptForEngine({ engine, sessionId, root, prior, current, engineName }),
    mode: 'seed',
  }
}

function isStaleSessionError(error) {
  if (!error || error.code === 'ABORTED') return false
  const code = classifyProviderError(error).code
  if (['PROVIDER_RATE_LIMITED', 'PROVIDER_QUOTA_EXHAUSTED', 'PROVIDER_AUTH_REQUIRED'].includes(code)) return false
  return /(?:session|thread|conversation).*(?:not found|missing|expired|invalid|unknown|no such|cannot resume|failed to resume)/i.test(String(error.message || ''))
}

export function promptForEngine({ engine, sessionId, root, prior, current, engineName }) {
  const full = inheritedPrompt(prior, current, engineName)
  // Pi takes its prompt as a positional command-line argument. Windows caps a
  // command line around 32K characters, so long handoffs are written to a
  // private file and Pi is asked to read it before continuing the conversation.
  if (engine === 'pi' && full.length > 16000 && prior.length) {
    const dir = ensureDir(path.join(root, 'native', 'handoffs'))
    const file = path.join(dir, `handoff-${String(sessionId || 'session').replace(/[^\w-]/g, '_')}.md`)
    fs.writeFileSync(file, full, 'utf8')
    return [
      `You are Pi, taking over an ongoing conversation through Omnia in DeepSeek Harness.`,
      `The complete shared conversation history and the user's latest request are in this handoff file: ${file}`,
      'Use the read tool to read that file first, then continue the conversation by answering the latest request. Preserve all earlier decisions, constraints, paths, and unfinished work.',
    ].join('\n')
  }
  return full
}

function titleForRequest(options, provider, model) {
  const raw = lastUserPrompt(options.messages || [])
  let source = raw
  const array = raw.match(/\[[\s\S]*\]/)
  if (array) {
    try {
      const parsed = JSON.parse(array[0])
      if (Array.isArray(parsed) && typeof parsed[0]?.text === 'string') source = parsed[0].text
    } catch {}
  }
  const compact = String(source || '').replace(/[`*#>\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!compact) return provider === 'omnia-team' ? 'Omnia 团队任务' : 'Omnia 对话'
  const short = compact.length > 26 ? `${compact.slice(0, 26)}…` : compact
  return short
}

function isTitleRequest(options) {
  if (options.purpose === 'session-title') return true
  const systemText = typeof options.system === 'string'
    ? options.system
    : Array.isArray(options.system) ? options.system.map((b) => b?.text || '').join('\n') : ''
  if (systemText.includes('Create a concise title for an AI coding-assistant session')) return true
  return Array.isArray(options.messages) && options.messages.some((message) => {
    if (message?.role !== 'system') return false
    const text = typeof message.content === 'string'
      ? message.content
      : Array.isArray(message.content) ? message.content.map((b) => b?.text || '').join('\n') : ''
    return text.includes('Create a concise title for an AI coding-assistant session')
  })
}

export class OmniaLlmAdapter {
  constructor({ registry, store, kernel, hostCtx, root, packageRoot, paseoMonitor = null, ledger = null }) {
    this.registry = registry
    this.store = store
    this.kernel = kernel
    this.ctx = hostCtx
    this.root = root
    this.packageRoot = packageRoot
    this.paseoMonitor = paseoMonitor
    this.ledger = ledger
    this.stream = this.stream.bind(this)
  }

  providerInfo(provider) {
    return { id: provider, name: PROVIDER_NAMES[provider] || 'Omnia' }
  }

  providerRetryPolicy() { return undefined }
  imageRequestPricing() { return undefined }

  async listModels(provider) {
    if (provider === 'omnia-custom') {
      return (this.store.data.customAgents || []).flatMap((agent) => (agent.models || []).map((model) => ({
        provider,
        id: `${agent.id}::${model.id}`,
        name: `${agent.name} · ${model.name || model.id}`,
        description: `${agent.command} · 自定义 Agent`,
        contextWindow: model.contextWindow || 200000,
        maxTokens: 32000,
      })))
    }
    if (provider === 'omnia-team') {
      return this.store.data.teams.map((team) => {
        const leadCatalog = this.registry.catalog(team.lead.engine) || []
        const leadModel = leadCatalog.find((m) => m.id === team.lead.model)
        const efforts = Array.isArray(leadModel?.thinking) ? leadModel.thinking : []
        const effort = efforts.includes(team.lead.thinking) ? team.lead.thinking : (leadModel?.defaultThinking || efforts[0] || 'off')
        return {
          provider,
          id: team.id,
          name: leadModel?.name || team.lead.model,
          description: `${AGENT_META[team.lead.engine]?.name || team.lead.engine} 领队 · ${team.name} · ${team.members.length} 位成员`,
          ...(leadModel?.contextWindow ? { contextWindow: leadModel.contextWindow } : {}),
          ...(leadModel?.maxTokens ? { maxTokens: leadModel.maxTokens } : {}),
          ...(efforts.length > 1 ? { reasoning: {
            efforts: efforts.map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1) })),
            defaultEffort: effort,
          } } : {}),
        }
      })
    }
    const engine = AGENT_BY_PROVIDER[provider]
    if (!engine || engine === 'team') return []
    return this.registry.catalog(engine).map((model) => ({
      provider,
      id: model.id,
      name: model.name,
      ...(model.description ? { description: model.description } : {}),
      ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
      ...(model.maxTokens ? { maxTokens: model.maxTokens } : {}),
    }))
  }

  async resolveModel(provider, model) {
    const models = await this.listModels(provider)
    const found = models.find((m) => m.id === model)
    if (!found && provider !== 'omnia-team' && provider !== 'omnia-custom') {
      // Keep custom model ids usable for vendor CLIs that support ids beyond a reported catalog.
      const base = { provider, id: model, name: model }
      return base
    }
    if (!found) throw new Error(`Omnia 团队不存在：${model}`)
    const resolved = {
      ...found,
      ...(found.contextWindow ? { context: { contextWindow: found.contextWindow } } : {}),
      ...(found.maxTokens ? { defaultMaxTokens: found.maxTokens } : {}),
    }
    const engine = AGENT_BY_PROVIDER[provider]
    if (engine && engine !== 'team') {
      const detail = this.registry.catalog(engine).find((m) => m.id === model)
      if (detail?.thinking?.length > 1) {
        return {
          ...resolved,
          reasoning: {
            efforts: detail.thinking.map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1) })),
            defaultEffort: detail.defaultThinking || detail.thinking[0],
          },
        }
      }
    }
    return resolved
  }

  async prepareCall(provider, model, signal) {
    const resolved = await this.resolveModel(provider, model, signal)
    return { model: resolved, stream: (options) => this.stream(options) }
  }

  cwdFor(sessionId) {
    try {
      const agent = sessionId ? this.ctx.agents?.get?.(sessionId) : null
      return getWorkingDirectory(this.ctx, agent, process.cwd())
    } catch {}
    return process.cwd()
  }

  sessionKey(sessionId, provider, model) {
    return `${sessionId || 'transient'}::${provider}::${model}`
  }

  async *stream(options) {
    const provider = options.provider
    if (isTitleRequest(options)) {
      const title = titleForRequest(options, provider, options.model)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: title }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: title } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (options.sessionId) {
      this.store.data.lockedSessions[options.sessionId] = true
      this.store.save()
    }
    const queue = []
    let wake = null
    let done = false
    let fullText = ''
    const notify = () => { if (wake) { const fn = wake; wake = null; fn() } }
    const emit = (delta) => {
      if (typeof delta !== 'string' || !delta) return
      fullText += delta
      queue.push({ event: 'text', text: delta })
      notify()
    }
    const emitActivity = (activity) => {
      if (!activity || typeof activity !== 'object') return
      try { this.paseoMonitor?.observeActivity(options.sessionId, activity) } catch {}
      queue.push({ event: 'activity', activity })
      notify()
    }
    const nextItem = async () => {
      while (!queue.length && !done) await new Promise((resolve) => { wake = resolve })
      return queue.shift()
    }

    let work
    if (provider === 'omnia-team') {
      work = this.streamTeam(options, emit, emitActivity)
    } else if (provider === 'omnia-custom') {
      work = this.streamCustom(options, emit, emitActivity)
    } else {
      work = this.streamExternal(options, emit, emitActivity)
    }
    work.then((result) => {
      done = true
      result.finalText = fullText || result.text || ''
      notify()
      return result
    }, (error) => {
      done = true
      notify()
      throw error
    }).catch(() => {})

    let nextIndex = 0
    let active = null
    let activeIndex = -1
    let activeText = ''
    let sawText = false
    const observed = work.catch((error) => ({ error }))
    while (true) {
      const item = await nextItem()
      if (item === undefined && done) break
      if (!item) continue
      if (item.event === 'text') {
        if (active !== 'text') {
          if (active !== null) yield { type: 'block-end', index: activeIndex, block: active === 'reasoning' ? { type: 'reasoning', text: activeText } : { type: 'text', text: activeText } }
          active = 'text'; activeIndex = nextIndex++; activeText = ''
          yield { type: 'block-start', index: activeIndex, blockType: 'text' }
        }
        activeText += item.text
        sawText = true
        yield { type: 'text-delta', index: activeIndex, text: item.text }
        continue
      }
      const activity = item.activity
      if (activity.kind === 'reasoning') {
        if (typeof activity.text !== 'string' || !activity.text) continue
        if (active !== 'reasoning') {
          if (active !== null) yield { type: 'block-end', index: activeIndex, block: active === 'reasoning' ? { type: 'reasoning', text: activeText } : { type: 'text', text: activeText } }
          active = 'reasoning'; activeIndex = nextIndex++; activeText = ''
          yield { type: 'block-start', index: activeIndex, blockType: 'reasoning' }
        }
        activeText += activity.text
        yield { type: 'reasoning-delta', index: activeIndex, text: activity.text }
      } else if (activity.kind === 'tool') {
        if (active !== null) {
          yield { type: 'block-end', index: activeIndex, block: active === 'reasoning' ? { type: 'reasoning', text: activeText } : { type: 'text', text: activeText } }
          active = null; activeText = ''
        }
        const callId = activity.id || `omnia-external-${crypto.randomUUID()}`
        const outputText = typeof activity.output === 'string' ? activity.output : (activity.output !== undefined ? JSON.stringify(activity.output) : '')
        const envelope = JSON.stringify({
          description: activity.title || activity.name || '外部工具调用',
          tool: activity.name || 'tool',
          input: activity.input ?? {},
          ...(outputText ? { preview: outputText.length > 6000 ? `${outputText.slice(0, 6000)}\n…` : outputText, isError: Boolean(activity.isError), done: true } : {}),
        })
        recordExternalToolOutput(callId, activity.output, activity.isError)
        const index = nextIndex++
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: callId, name: OMNIA_EXTERNAL_TOOL, argumentsDelta: envelope }
        yield { type: 'block-end', index, block: { type: 'tool-call', id: callId, name: OMNIA_EXTERNAL_TOOL, arguments: envelope } }
      }
    }
    const result = await observed
    if (result.error) {
      if (active !== null) {
        yield { type: 'block-end', index: activeIndex, block: active === 'reasoning' ? { type: 'reasoning', text: activeText } : { type: 'text', text: activeText } }
      }
      const normalized = classifyProviderError(result.error)
      const message = String(normalized.message || normalized)
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { message, code: normalized.code || 'OMNIA_RUNTIME_ERROR' } },
      }
      return
    }
    if (!sawText && (fullText || result.text)) {
      const text = fullText || result.text || ''
      if (active !== null) yield { type: 'block-end', index: activeIndex, block: active === 'reasoning' ? { type: 'reasoning', text: activeText } : { type: 'text', text: activeText } }
      active = 'text'; activeIndex = nextIndex++; activeText = text
      yield { type: 'block-start', index: activeIndex, blockType: 'text' }
      yield { type: 'text-delta', index: activeIndex, text }
      fullText = text
    }
    if (active !== null) {
      yield { type: 'block-end', index: activeIndex, block: active === 'reasoning' ? { type: 'reasoning', text: activeText } : { type: 'text', text: activeText } }
    }
    if (result.usage) {
      const reported = normalizeReportedUsage(result.usage)
      if (reported) {
        try {
          const engine = result.usageEngine || (provider === 'omnia-team' ? null : provider === 'omnia-custom' ? 'custom' : (AGENT_BY_PROVIDER[provider] || provider))
          const model = result.usageModel || options.model
          if (engine && engine !== 'team') this.ledger?.record({ engine, model, usage: reported })
        } catch {}
        yield { type: 'usage', usage: reported }
      }
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  async streamExternal(options, emit, onActivity) {
    const engine = AGENT_BY_PROVIDER[options.provider]
    if (!engine || engine === 'team') throw new Error(`未知 Omnia provider：${options.provider}`)
    const spec = this.registry.descriptorFor(engine)
    if (!spec?.command) throw new Error(`${AGENT_META[engine].name} 尚未安装或不可用`)
    const conversation = conversationForPrompt(options.messages)
    if (!conversation.current.trim()) throw new Error('没有可发送给原生引擎的用户输入')
    const cwd = this.cwdFor(options.sessionId)
    // One native thread per DSH session and engine.
    // - syncedHistoryCount === prior.length -> warm resume with only current input
    // - 0 <= syncedHistoryCount < prior.length -> warm resume with DELTA handoff
    //   so earlier native prompt cache stays intact after switching back
    // - otherwise -> seed a fresh native thread with visible history
    const key = this.sessionKey(options.sessionId, options.provider, 'work')
    const mapping = this.store.data.nativeSessions[key]
    const engineName = AGENT_META[engine]?.name || engine
    const handoff = resolveTurnHandoff({
      mapping, engine, prior: conversation.prior, current: conversation.current,
      engineName, sessionId: options.sessionId, root: this.root,
    })
    const baseOpts = {
      engine,
      spec,
      prompt: handoff.prompt,
      model: options.model,
      thinking: options.reasoningEffort || mapping?.thinking || undefined,
      cwd,
      sessionDir: path.join(ensureDir(path.join(this.root, 'native', engine)), 'sessions'),
      sessionId: handoff.sessionId,
      resume: handoff.resume,
      mode: 'write',
      signal: options.signal,
      onDelta: emit,
      onActivity,
    }
    let result
    try {
      result = await runEngine(baseOpts)
    } catch (error) {
      if (!handoff.resume || !isStaleSessionError(error)) throw error
      const coldPrompt = promptForEngine({
        engine, sessionId: options.sessionId, root: this.root,
        prior: conversation.prior, current: conversation.current, engineName,
      })
      result = await runEngine({ ...baseOpts, prompt: coldPrompt, sessionId: null, resume: false })
    }
    this.store.data.nativeSessions[key] = {
      engine,
      nativeSessionId: result.sessionId,
      thinking: options.reasoningEffort || mapping?.thinking,
      updatedAt: nowIso(),
      dshSessionId: options.sessionId,
      syncedHistoryCount: conversation.prior.length + 2,
    }
    this.store.save()
    return result
  }

  async streamCustom(options, emit, onActivity) {
    const separator = String(options.model || '').indexOf('::')
    const agentId = separator >= 0 ? options.model.slice(0, separator) : options.model
    const modelId = separator >= 0 ? options.model.slice(separator + 2) : 'default'
    const agent = (this.store.data.customAgents || []).find((item) => item.id === agentId)
    if (!agent) throw new Error(`自定义 Agent 不存在：${agentId}`)
    const conversation = conversationForPrompt(options.messages)
    if (!conversation.current.trim()) throw new Error('没有可发送给自定义 Agent 的用户输入')
    if (agent.protocol === 'acp') {
      const key = this.sessionKey(options.sessionId, 'omnia-custom-acp', agent.id)
      const mapping = this.store.data.nativeSessions[key]
      const handoff = resolveTurnHandoff({
        mapping, engine: 'custom-acp', prior: conversation.prior, current: conversation.current,
        engineName: agent.name, sessionId: options.sessionId, root: this.root,
      })
      const result = await withProviderSlot(`custom-acp:${agent.id}`, options.signal, () => runAcpAgent({
        agent, model: modelId, prompt: handoff.prompt, cwd: this.cwdFor(options.sessionId),
        resume: handoff.resume, resumeId: handoff.sessionId, signal: options.signal, onDelta: emit, onActivity,
      }))
      this.store.data.nativeSessions[key] = { engine: 'custom-acp', nativeSessionId: result.sessionId, updatedAt: nowIso(), dshSessionId: options.sessionId, syncedHistoryCount: conversation.prior.length + 2 }
      this.store.save()
      return result
    }
    // Generic market CLIs do not share a session-resume format, so every turn
    // receives the visible shared history as context. This also makes switching
    // into and out of a custom Agent lossless.
    const prompt = inheritedPrompt(conversation.prior, conversation.current, agent.name)
    return withProviderSlot(`custom-cli:${agent.id}`, options.signal, () => runCustomAgent({
      agent, model: modelId, prompt, cwd: this.cwdFor(options.sessionId), signal: options.signal, onDelta: emit,
    }))
  }

  async streamTeam(options, emit, onActivity) {
    const team = this.store.data.teams.find((t) => t.id === options.model)
    if (!team) throw new Error(`Omnia 团队不存在：${options.model}`)
    const agent = options.sessionId ? this.ctx.agents?.get?.(options.sessionId) : null
    if (!agent) throw new Error('团队需要一个活动的 DSH 会话')
    const conversation = conversationForPrompt(options.messages)
    const userPrompt = conversation.current
    if (!userPrompt.trim()) throw new Error('没有可发送给团队的输入')
    const cwd = this.cwdFor(options.sessionId)
    const key = this.sessionKey(options.sessionId, 'omnia-team', team.id)
    this.store.data.teamPlanStates ||= {}
    const previousPlanState = this.store.data.teamPlanStates[key] || null
    const planDecision = shouldRequireTeamPlanning({
      planState: previousPlanState,
      team,
      userPrompt,
    })
    const { planningOnly } = planDecision
    // Persist awaiting_confirm BEFORE invoking the lead model so the interactive
    // choice prompt appears immediately after the user submits a team task.
    // When proceeding directly to confirmed execution, flip status BEFORE
    // running the lead so the orange "awaiting confirm" dot clears immediately.
    if (planningOnly) {
      this.store.data.teamPlanStates[key] = {
        status: 'awaiting_confirm',
        signature: planDecision.sig,
        teamId: team.id,
        sessionId: options.sessionId,
        userTask: clip(userPrompt, 1200),
        updatedAt: nowIso(),
      }
      this.store.saveNow()
    } else if (planDecision.nextStatus === 'confirmed' && previousPlanState?.status !== 'confirmed') {
      this.store.data.teamPlanStates[key] = {
        status: 'confirmed',
        signature: planDecision.sig,
        teamId: team.id,
        sessionId: options.sessionId,
        userTask: previousPlanState?.userTask || '',
        updatedAt: nowIso(),
      }
      this.store.saveNow()
    }
    const { run } = this.kernel.createRun(team, options.sessionId, cwd, { planningOnly })
    const mapping = this.store.data.nativeSessions[key]
    const instructions = leadSystemPrompt(team, run.id, { planningOnly })
    try {
      let result
      if (team.lead.engine === 'dsh') {
        const parsed = parseDshModelId(team.lead.model)
        const controller = new AbortController()
        const onAbort = () => controller.abort()
        if (options.signal?.aborted) onAbort()
        else options.signal?.addEventListener('abort', onAbort, { once: true })
        const activation = await this.ctx.subagents.startActivation({
          provider: 'spawn',
          label: `omnia-lead-${run.id}`,
          prompt: [{ type: 'text', text: `${instructions}\n\n${inheritedPrompt(conversation.prior, userPrompt, 'DeepSeek Harness')}` }],
          parent: agent,
          cwd,
          signal: controller.signal,
          delivery: 'caller',
          agentOptions: { provider: parsed.provider, model: parsed.model },
          maxDepth: 3,
        })
        this.kernel.runByAgentId.set(activation.childId, run.id)
        this.kernel.activations.set(`lead:${run.id}`, activation)
        try {
          const leadResult = await activation.result
          const text = (leadResult.output || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
          if (leadResult.stopReason !== 'completed') throw new Error(leadResult.diagnostic || `DSH 领队结束：${leadResult.stopReason}`)
          result = { text, sessionId: activation.childId, usage: null }
        } finally {
          this.kernel.activations.delete(`lead:${run.id}`)
          this.kernel.runByAgentId.delete(activation.childId)
          try { await activation.dispose() } catch {}
          options.signal?.removeEventListener('abort', onAbort)
        }
      } else {
        const engine = team.lead.engine
        const spec = this.registry.descriptorFor(engine)
        if (!spec?.command) throw new Error(`${AGENT_META[engine].name} 尚未安装或不可用`)
        const handoff = resolveTurnHandoff({
          mapping, engine, prior: conversation.prior, current: userPrompt,
          engineName: AGENT_META[engine]?.name || engine, sessionId: options.sessionId, root: this.root,
        })
        const common = {
          engine,
          spec,
          prompt: handoff.prompt,
          model: team.lead.model,
          thinking: team.lead.thinking,
          cwd,
          sessionDir: path.join(ensureDir(path.join(this.root, 'native', 'team', engine)), 'sessions'),
          sessionId: handoff.sessionId,
          resume: handoff.resume,
          mode: planningOnly ? 'read' : 'lead',
          systemPrompt: instructions,
          signal: options.signal,
          onDelta: emit,
          onActivity,
        }
        // Physically omit dispatch tools during the 3-question planning turn so
        // the lead can NEVER jump ahead and auto-dispatch before the user answers.
        if (!planningOnly) {
          if (engine === 'claude') common.mcpConfig = this.kernel.createClaudeMcpConfig(run.id)
          if (engine === 'pi') {
            common.env = this.kernel.bridgeEnv(run.id)
            common.piExtension = this.kernel.piExtensionPath()
          }
          if (engine === 'opencode') {
            common.opencodeMcp = {
              command: [process.execPath, this.kernel.mcpServerPath()],
              environment: this.kernel.bridgeEnv(run.id),
            }
          }
        }
        result = await runEngine(common)
        this.store.data.nativeSessions[key] = {
          engine,
          nativeSessionId: result.sessionId,
          updatedAt: nowIso(),
          dshSessionId: options.sessionId,
          teamId: team.id,
          syncedHistoryCount: conversation.prior.length + 2,
        }
      }
      this.store.data.teamPlanStates[key] = {
        status: planDecision.nextStatus,
        signature: planDecision.sig,
        teamId: team.id,
        sessionId: options.sessionId,
        userTask: planDecision.nextStatus === 'awaiting_confirm' ? clip(userPrompt, 1200) : (this.store.data.teamPlanStates[key]?.userTask || ''),
        updatedAt: nowIso(),
      }
      run.status = 'completed'
      run.endedAt = nowIso()
      run.leadOutput = clip(result.text, 100000)
      this.store.saveNow()
      if (result && typeof result === 'object') {
        result.usageEngine = team.lead.engine
        result.usageModel = team.lead.model
      }
      return result
    } catch (error) {
      run.status = error.code === 'ABORTED' ? 'cancelled' : 'error'
      run.error = clip(error.message || String(error), 8000)
      run.endedAt = nowIso()
      // If the user stops a turn during the planning step (e.g. a typo),
      // roll back the stale awaiting_confirm marker so no stuck orange dot remains.
      if (error.code === 'ABORTED' && planningOnly) {
        if (previousPlanState) this.store.data.teamPlanStates[key] = previousPlanState
        else delete this.store.data.teamPlanStates[key]
      }
      this.store.saveNow()
      throw error
    }
  }
}
