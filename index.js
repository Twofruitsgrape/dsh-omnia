import path from 'node:path'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { JsonStore, ensureDir, omniaRoot, clip, nowIso, isObject } from './lib/store.mjs'
import { RuntimeRegistry, AGENT_META, AGENT_IDS, EXTERNAL_AGENT_IDS, AGENT_BY_PROVIDER, PROVIDER_BY_AGENT } from './lib/registry.mjs'
import { TeamKernel, parseDshModelId } from './lib/team.mjs'
import { OmniaLlmAdapter, teamRosterSignature } from './lib/adapter.mjs'
import { OMNIA_EXTERNAL_TOOL, EXTERNAL_ACTIVITY_PROVIDERS, externalToolOutputs } from './lib/activity.mjs'
import { PaseoMonitor, paseoActivityItems } from './lib/paseo.mjs'
import { UsageLedger } from './lib/ledger.mjs'
import {
  getHostVersion,
  getCurrentModelSelection,
  selectModelOnHost,
  registerLlmAdapterCompat,
  registerExternalCardToolCompat,
  registerToolCompat,
  detectHostCompat,
} from './lib/host-compat.mjs'
import { disposeAllPersistentPools } from './lib/persistent.mjs'

export const inject = ['llm', 'webServer', 'tools', 'modelController', 'sessionController', 'agents', 'subagents', 'workingDirectory']

const PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_VERSION = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function messageContent(input) {
  if (!isObject(input)) return ''
  if (typeof input.content === 'string') return input.content
  if (Array.isArray(input.content)) {
    return input.content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
  }
  if (typeof input.text === 'string') return input.text
  return ''
}

export function apply(ctx, config = {}) {
  const root = omniaRoot()
  ensureDir(root)
  const controlTokenFile = path.join(root, 'control-token')
  let controlToken = ''
  try { controlToken = fs.readFileSync(controlTokenFile, 'utf8').trim() } catch {}
  if (!controlToken) {
    controlToken = crypto.randomBytes(32).toString('hex')
    fs.writeFileSync(controlTokenFile, controlToken, { encoding: 'utf8', mode: 0o600 })
  }
  const store = new JsonStore(path.join(root, 'state.json'), {
    version: 1,
    teams: [],
    runs: [],
    tasks: [],
    messages: [],
    installs: {},
    customAgents: [],
    versionCache: {},
    updateCache: {},
    paseoBindings: {},
    nativeSessions: {},
    teamPlanStates: {},
    sessionSelections: {},
    lastDshSelections: {},
    lastByEngine: {},
    dshTeamBindings: {},
    lockedSessions: {},
    settings: { maxParallel: 4, maxMembers: 8 },
  })
  const registry = new RuntimeRegistry({ root, store, hostCtx: ctx })
  const kernel = new TeamKernel({
    root,
    store,
    registry,
    hostCtx: ctx,
    packageRoot: PACKAGE_ROOT,
    getOrigin: () => ctx.webServer.getOrigin(),
  })
  const paseoMonitor = new PaseoMonitor({ store, omniaRoot: root })
  const ledger = new UsageLedger({ root })
  const adapter = new OmniaLlmAdapter({ registry, store, kernel, hostCtx: ctx, root, packageRoot: PACKAGE_ROOT, paseoMonitor, ledger })

  ctx.effect(() => registerLlmAdapterCompat(ctx, [...Object.values(PROVIDER_BY_AGENT), 'omnia-custom'], adapter))
  ctx.effect(() => () => { disposeAllPersistentPools() })

  // External engines already run their own tools. Emit a reserved virtual tool
  // for each activity card so DSH records a real result and draws its native
  // expandable card, then concludes the turn instead of asking the model again.
  const externalCardDefinition = {
    name: OMNIA_EXTERNAL_TOOL,
    description: 'Omnia: display card for a tool already executed inside an external Agent process.',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' }, isError: { type: 'boolean' } }, required: ['text'], additionalProperties: true },
      render(_args, value) { return [{ type: 'text', text: String(value?.text ?? '') }] },
    },
    async execute(_args, exec) {
      const callId = typeof exec?.callId === 'string' ? exec.callId : ''
      const stored = externalToolOutputs.get(callId)
      externalToolOutputs.delete(callId)
      exec?.concludeTurn?.()
      return { text: stored?.text || '该工具已在外部 Agent 进程内执行，未返回可显示的输出。' }
    },
  }
  const admitsExternalCard = (scope) => {
    if (scope === undefined) return true
    try {
      const model = scope?.model
      const selection = typeof model?.current === 'function' ? model.current() : undefined
      return EXTERNAL_ACTIVITY_PROVIDERS.has(selection?.provider)
    } catch { return false }
  }
  ctx.effect(() => registerExternalCardToolCompat(ctx, externalCardDefinition, admitsExternalCard, EXTERNAL_ACTIVITY_PROVIDERS))

  const externalToolSpecs = [
    ['omnia_team_list', 'List configured Omnia team workers available to the current designated team lead.', { type: 'object', properties: {}, additionalProperties: false }],
    ['omnia_dispatch', 'Dispatch a concrete task to a configured Omnia worker and run it in parallel. Available only to a designated Omnia team lead.', {
      type: 'object', properties: {
        worker: { type: 'string', description: 'Worker id or name.' },
        task: { type: 'string', description: 'Self-contained task brief and expected deliverable.' },
        mode: { type: 'string', enum: ['read', 'write'], description: 'Optional override; read-only workers reject write.' },
      }, required: ['worker', 'task'], additionalProperties: false,
    }],
    ['omnia_task_status', 'Inspect statuses and results for tasks dispatched in this Omnia lead turn; wait=true waits for settlement.', {
      type: 'object', properties: { taskId: { type: 'string' }, wait: { type: 'boolean' }, timeoutSeconds: { type: 'number' } }, additionalProperties: false,
    }],
    ['omnia_wait', 'Wait for all tasks dispatched in this Omnia lead turn, then return outcomes and evidence.', {
      type: 'object', properties: { timeoutSeconds: { type: 'number' } }, additionalProperties: false,
    }],
    ['omnia_message', 'Queue an additional instruction for a running worker or resume a finished worker session.', {
      type: 'object', properties: { taskId: { type: 'string' }, message: { type: 'string' } }, required: ['taskId', 'message'], additionalProperties: false,
    }],
    ['omnia_cancel', 'Cancel a queued or running Omnia worker task.', {
      type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false,
    }],
  ]
  for (const [name, description, parameters] of externalToolSpecs) {
    ctx.effect(() => registerToolCompat(ctx, {
      name,
      description,
      parameters,
      output: {
        schema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
          additionalProperties: true,
        },
        render(_args, value) { return [{ type: 'text', text: String(value?.text ?? '') }] },
      },
      async execute(args, exec) {
        const runId = kernel.runByAgent(exec.agent)
        if (!runId) throw new Error('omnia tools are only active for a designated Omnia team lead; call them through an Omnia team conversation.')
        const result = await kernel.handleTool(runId, name, args || {})
        return { text: result.text }
      },
    }))
  }

  function currentAgentSelection(sessionId) {
    return getCurrentModelSelection(ctx, sessionId)
  }

  function sessionIsLocked(sessionId) {
    if (!sessionId) return false
    if (store.data.lockedSessions[sessionId]) return true
    try {
      const agent = ctx.agents?.get?.(sessionId)
      const events = agent?.session?.events
      if (Array.isArray(events)) {
        return events.some((e) => e && (
          e.type === 'user/message' || e.type === 'user/input' || e.type === 'turn/start'
          || (typeof e.type === 'string' && e.type.startsWith('user/'))
        ))
      }
    } catch {}
    return false
  }

  async function dshModelCatalog() {
    const catalog = await ctx.modelController.catalog()
    const groups = []
    for (const group of catalog.groups || []) {
      if (String(group.id).startsWith('omnia') || group.id === 'omnia') continue
      const models = group.models.map((m) => ({
        id: `dsh::${group.id}::${m.id}`,
        name: m.name || m.id,
        provider: group.id,
        description: group.name || group.id,
        thinking: m.reasoning?.efforts?.map((e) => e.id) || [],
        defaultThinking: m.reasoning?.defaultEffort || null,
      }))
      if (models.length) groups.push({ id: group.id, name: group.name || group.id, models })
    }
    return { groups, default: catalog.default }
  }

  async function sessionSnapshot(sessionId) {
    const current = currentAgentSelection(sessionId)
    const stored = sessionId ? store.data.sessionSelections[sessionId] : null
    const selection = current || stored
    let engine = 'dsh'
    let modelId = null
    let provider = selection?.provider || null
    let model = selection?.model || null
    let teamId = null
    let thinking = selection?.reasoningEffort || null
    const nativeTeam = sessionId ? store.data.dshTeamBindings?.[sessionId] : null
    if (nativeTeam?.teamId && provider && !String(provider).startsWith('omnia')) {
      engine = 'team'
      teamId = nativeTeam.teamId
      modelId = nativeTeam.teamId
    } else
    if (provider === 'omnia-team') {
      engine = 'team'
      teamId = model
      modelId = model
    } else if (provider === 'omnia-custom') {
      const agentId = stored?.engine?.startsWith('custom:') ? stored.engine.slice(7) : String(model || '').split('::')[0]
      engine = `custom:${agentId}`
      modelId = model
    } else if (provider && AGENT_BY_PROVIDER[provider]) {
      engine = AGENT_BY_PROVIDER[provider]
      modelId = model
    } else if (provider && model) {
      engine = 'dsh'
      modelId = `dsh::${provider}::${model}`
    }
    if (stored && !current) {
      engine = stored.engine
      provider = stored.provider
      model = stored.model
      modelId = stored.modelId
      teamId = stored.teamId || null
      thinking = stored.thinking || null
    }
    return { sessionId: sessionId || null, engine, provider, model, modelId, teamId, thinking, locked: false, canSwitchAgent: true, cwd: kernel.ctx ? (() => { try { return adapter.cwdFor(sessionId) } catch { return null } })() : null }
  }

  async function selectSessionModel(input) {
    if (!isObject(input) || typeof input.sessionId !== 'string' || !input.sessionId) throw new Error('缺少 sessionId')
    const sessionId = input.sessionId
    const before = await sessionSnapshot(sessionId)
    const engine = String(input.engine || '')
    const customEngine = engine.startsWith('custom:') && engine.length > 7
    if (![...AGENT_IDS, 'team'].includes(engine) && !customEngine) throw new Error('工作 Agent 无效')
    store.data.lastByEngine ||= {}
    store.data.lastByEngine[sessionId] ||= {}
    const applySessionSelection = async (request) => selectModelOnHost(ctx, sessionId, request)

    if (engine === 'dsh') {
      let model = String(input.model || '')
      if (!model && before.engine === 'dsh' && before.modelId?.startsWith('dsh::')) model = before.modelId
      let parsed
      if (model.startsWith('dsh::')) parsed = parseDshModelId(model.slice(5))
      else if (input.provider && input.model) parsed = { provider: input.provider, model: input.model }
      else parsed = null
      if (!parsed) {
        const saved = store.data.lastDshSelections[sessionId]
        if (saved) { parsed = saved; if (!input.thinking) input.thinking = saved.thinking }
        else {
          const cat = await dshModelCatalog()
          const def = cat.default
          if (!def?.provider || !def?.model) throw new Error('当前没有可用的 DSH 原生模型')
          parsed = { provider: def.provider, model: def.model }
        }
      }
      const target = { engine: 'dsh', provider: parsed.provider, model: parsed.model, modelId: `dsh::${parsed.provider}::${parsed.model}`, thinking: input.thinking || null }
      const request = { sessionId, provider: parsed.provider, model: parsed.model }
      if (input.thinking && input.thinking !== 'off') request.reasoningEffort = input.thinking
      const result = await applySessionSelection(request)
      delete store.data.dshTeamBindings[sessionId]
      store.data.sessionSelections[sessionId] = target
      store.data.lastDshSelections[sessionId] = { provider: parsed.provider, model: parsed.model, thinking: input.thinking || null }
      store.data.lastByEngine[sessionId].dsh = { model: target.modelId, thinking: target.thinking || 'off' }
      store.save()
      return { selected: result?.selected || request, session: await sessionSnapshot(sessionId) }
    }

    if (engine === 'team') {
      const team = store.data.teams.find((t) => t.id === (input.teamId || input.model))
      if (!team) throw new Error('团队不存在')
      if (team.lead.engine === 'dsh') {
        const parsed = parseDshModelId(team.lead.model)
        const target = { engine: 'team', provider: parsed.provider, model: parsed.model, modelId: team.id, teamId: team.id, thinking: team.lead.thinking || null }
        const request = { sessionId, provider: parsed.provider, model: parsed.model }
        if (team.lead.thinking && team.lead.thinking !== 'off') request.reasoningEffort = team.lead.thinking
        const result = await applySessionSelection(request)
        store.data.dshTeamBindings[sessionId] = { teamId: team.id, cwd: before.cwd || adapter.cwdFor(sessionId), boundAt: nowIso() }
        store.data.sessionSelections[sessionId] = target
        store.data.lastDshSelections[sessionId] = { provider: parsed.provider, model: parsed.model, thinking: team.lead.thinking || null }
        store.saveNow()
        return { selected: result?.selected || request, session: await sessionSnapshot(sessionId) }
      }
      const target = { engine: 'team', provider: 'omnia-team', model: team.id, modelId: team.id, teamId: team.id, thinking: team.lead.thinking || null }
      const request = { sessionId, provider: 'omnia-team', model: team.id }
      if (team.lead.thinking && team.lead.thinking !== 'off') request.reasoningEffort = team.lead.thinking
      const result = await applySessionSelection(request)
      delete store.data.dshTeamBindings[sessionId]
      store.data.sessionSelections[sessionId] = target
      store.save()
      return { selected: result?.selected || request, session: await sessionSnapshot(sessionId) }
    }

    if (customEngine) {
      const agentId = engine.slice(7)
      const definition = (store.data.customAgents || []).find((item) => item.id === agentId)
      if (!definition) throw new Error('自定义 Agent 不存在或已移除')
      const catalog = definition.models || []
      if (!catalog.length) throw new Error('该自定义 Agent 没有配置模型')
      let model = String(input.model || '')
      if (model.startsWith(`${definition.id}::`)) model = model.slice(definition.id.length + 2)
      let remembered = store.data.lastByEngine[sessionId]?.[engine]
      if (!model && before.engine === engine && typeof before.model === 'string') model = before.model.includes('::') ? before.model.slice(before.model.indexOf('::') + 2) : before.model
      if (!model && remembered?.model && catalog.some((item) => item.id === remembered.model)) model = remembered.model
      if (!model || !catalog.some((item) => item.id === model)) model = catalog[0].id
      const composite = `${definition.id}::${model}`
      const target = { engine, provider: 'omnia-custom', model: composite, modelId: composite, thinking: null }
      const request = { sessionId, provider: 'omnia-custom', model: composite }
      const result = await applySessionSelection(request)
      delete store.data.dshTeamBindings[sessionId]
      store.data.sessionSelections[sessionId] = target
      store.data.lastByEngine[sessionId][engine] = { model, thinking: 'off' }
      store.save()
      return { selected: result?.selected || request, session: await sessionSnapshot(sessionId) }
    }

    if (!registry.catalog(engine).length) await registry.refresh().catch(() => {})
    const catalog = registry.catalog(engine)
    if (!catalog.length) throw new Error(`${AGENT_META[engine].name} 当前没有可用模型；请先检测并登录`)
    let model = String(input.model || '')
    let remembered = store.data.lastByEngine[sessionId]?.[engine]
    let inheritedThinking = null
    if (!model && before.engine === engine && before.modelId && catalog.some((m) => m.id === before.modelId)) {
      model = before.modelId
      inheritedThinking = before.thinking || null
    }
    if (!model && remembered?.model && catalog.some((m) => m.id === remembered.model)) {
      model = remembered.model
      inheritedThinking = remembered.thinking || null
    }
    if (!model || !catalog.some((m) => m.id === model)) model = catalog.find((m) => m.defaultThinking)?.id || catalog[0].id
    const detail = catalog.find((m) => m.id === model) || catalog[0]
    let thinking = input.thinking || inheritedThinking || detail.defaultThinking || 'off'
    if (Array.isArray(detail.thinking) && detail.thinking.length && !detail.thinking.includes(thinking)) thinking = detail.defaultThinking || detail.thinking[0]
    const target = { engine, provider: PROVIDER_BY_AGENT[engine], model, modelId: model, thinking: thinking !== 'off' ? thinking : null }
    const request = { sessionId, provider: target.provider, model }
    if (thinking && thinking !== 'off') request.reasoningEffort = thinking
    const result = await applySessionSelection(request)
    delete store.data.dshTeamBindings[sessionId]
    if (before.engine === 'dsh' && before.provider && before.model) {
      store.data.lastDshSelections[sessionId] = { provider: before.provider, model: before.model, thinking: before.thinking || null }
    }
    store.data.sessionSelections[sessionId] = target
    store.data.lastByEngine[sessionId][engine] = { model, thinking }
    store.save()
    return { selected: result?.selected || request, session: await sessionSnapshot(sessionId) }
  }

  function serializeTask(task) {
    const { diff, ...rest } = task
    return { ...rest, hasDiff: Boolean(diff), diffPreview: diff ? diff.split('\n').slice(0, 12).join('\n') : '' }
  }

  async function statePayload(sessionId) {
    let sessionCwd = null
    if (sessionId) {
      try {
        const candidate = adapter.cwdFor(sessionId)
        if (candidate && fs.existsSync(candidate)) sessionCwd = candidate
      } catch {}
    }
    const targetCwd = sessionCwd || registry.activeCwd || registry.root
    const cwdChanged = Boolean(sessionCwd && registry.activeCwd && path.resolve(sessionCwd) !== path.resolve(registry.activeCwd))
    // Detection may launch native CLIs (and GUI-attached binaries such as agy).
    // Do it on startup, workspace changes or explicit refresh only; never on
    // the UI's 2-second status poll.
    if (!registry.lastRefresh || cwdChanged) {
      await registry.refresh(targetCwd).catch(() => {})
    } else {
      await registry.snapshot().catch(() => {})
    }
    let dshCatalog
    let dshCatalogError = null
    try { dshCatalog = await dshModelCatalog() } catch (error) { dshCatalog = { groups: [], default: null }; dshCatalogError = String(error.message || error) }
    const engines = {}
    engines.dsh = { ...(registry.health.dsh || await registry.detectDsh()), models: dshCatalog.groups.flatMap((g) => g.models), groups: dshCatalog.groups, catalogError: dshCatalogError }
    for (const engine of EXTERNAL_AGENT_IDS) {
      engines[engine] = { ...(registry.health[engine] || {}), models: registry.catalog(engine) }
    }
    let session = await sessionSnapshot(sessionId)
    // A configured model list can change between sessions (for example Claude
    // aliases replaced by modelPicker entries). Heal an old remembered id to the
    // engine's current configured default instead of leaving a blank model seat.
    if (sessionId && EXTERNAL_AGENT_IDS.includes(session.engine) && session.modelId) {
      const models = engines[session.engine].models || []
      if (models.length && !models.some((model) => model.id === session.modelId)) {
        const fallback = models[0]
        const request = { sessionId, provider: PROVIDER_BY_AGENT[session.engine], model: fallback.id }
        if (fallback.defaultThinking && fallback.defaultThinking !== 'off') request.reasoningEffort = fallback.defaultThinking
        try {
          const agent = ctx.agents?.get?.(sessionId)
          if (agent?.model?.select) {
            agent.model.select(request)
            const target = { engine: session.engine, provider: request.provider, model: fallback.id, modelId: fallback.id, teamId: null, thinking: fallback.defaultThinking && fallback.defaultThinking !== 'off' ? fallback.defaultThinking : null }
            store.data.sessionSelections[sessionId] = target
            store.data.lastByEngine ||= {}
            store.data.lastByEngine[sessionId] ||= {}
            store.data.lastByEngine[sessionId][session.engine] = { model: fallback.id, thinking: fallback.defaultThinking || 'off' }
            store.save()
            session = await sessionSnapshot(sessionId)
          }
        } catch {}
      }
    }
    const teams = store.data.teams
    const tasks = [...store.data.tasks].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 120).map(serializeTask)
    let pendingTeamPlan = null
    if (sessionId && session.engine === 'team' && session.teamId) {
      const team = teams.find((t) => t.id === session.teamId)
      const planKey = `${sessionId}::omnia-team::${session.teamId}`
      const planState = store.data.teamPlanStates?.[planKey]
      if (team && planState?.status === 'awaiting_confirm') {
        pendingTeamPlan = {
          key: planKey,
          sessionId,
          teamId: team.id,
          teamName: team.name,
          lead: { ...team.lead },
          members: (team.members || []).map((m) => ({ id: m.id, name: m.name, engine: m.engine, model: m.model, thinking: m.thinking || 'off', mode: m.mode || 'write' })),
          userTask: planState.userTask || '',
          updatedAt: planState.updatedAt || nowIso(),
        }
      }
    }
    return {
      name: 'Omnia',
      version: PACKAGE_VERSION,
      hostVersion: getHostVersion(ctx),
      hostCompat: detectHostCompat(ctx),
      root,
      agentOrder: AGENT_IDS,
      engines,
      teams,
      customAgents: store.data.customAgents || [],
      runs: store.data.runs.slice(0, 40),
      tasks,
      messages: store.data.messages.slice(-160),
      installs: store.data.installs,
      usageSummary: (() => { try { return ledger.summary({ days: 365 }) } catch { return null } })(),
      pendingTeamPlan,
      session,
      serverTime: nowIso(),
    }
  }

  async function rpc(action, args = {}) {
    if (action === 'bootstrap') return statePayload(args.sessionId)
    if (action === 'refresh') {
      registry.lastRefresh = 0
      await registry.refresh(undefined, { forceUpdates: true })
      return statePayload(args.sessionId)
    }
    if (action === 'check_updates') {
      registry.lastRefresh = 0
      await registry.refresh(undefined, { forceUpdates: true })
      return statePayload(args.sessionId)
    }
    if (action === 'update_agent') {
      const install = await registry.updateAgent(String(args.engine || ''))
      return { install, state: await statePayload(args.sessionId) }
    }
    if (action === 'usage_summary') {
      return ledger.summary({ days: Math.max(7, Math.min(365, Number(args.days) || 365)), forceScan: Boolean(args.force) })
    }
    if (action === 'save_team') {
      if (!registry.lastRefresh || !registry.catalog('pi').length || !registry.catalog('opencode').length) await registry.refresh()
      const dshModels = (await dshModelCatalog()).groups.flatMap((g) => g.models.map((m) => m.id))
      const validFor = (engine) => engine === 'dsh' ? dshModels : registry.catalog(engine).map((m) => m.id)
      const requested = isObject(args.team) ? [args.team.lead, ...(Array.isArray(args.team.members) ? args.team.members : [])].filter(Boolean) : []
      for (const role of requested) {
        if (!AGENT_META[role.engine]) throw new Error(`未知引擎：${role.engine}`)
        const ids = validFor(role.engine)
        if (ids.length && !ids.includes(role.model)) throw new Error(`${AGENT_META[role.engine].name} 当前模型目录中没有：${role.model}`)
      }
      const savedTeam = kernel.saveTeam(args.team)
      if (args.sessionId) {
        const active = store.data.sessionSelections?.[args.sessionId]
        if (active?.engine === 'team' && active?.teamId === savedTeam.id) {
          try { await selectSessionModel({ sessionId: args.sessionId, engine: 'team', teamId: savedTeam.id }) } catch {}
        }
      }
      return { team: savedTeam, state: await statePayload(args.sessionId) }
    }
    if (action === 'delete_team') {
      kernel.deleteTeam(String(args.id || ''))
      return { ok: true, state: await statePayload(args.sessionId) }
    }
    if (action === 'install_agent') {
      const install = await registry.install(String(args.engine || ''))
      return { install, state: await statePayload(args.sessionId) }
    }
    if (action === 'rollback_agent') return { result: registry.rollback(String(args.engine || '')), state: await statePayload(args.sessionId) }
    if (action === 'select_session_model') return await selectSessionModel(args)
    if (action === 'get_task_diff') {
      const task = kernel.findTask(String(args.taskId || ''))
      if (!task) throw new Error('任务不存在')
      return { taskId: task.id, diff: task.diff || '', changedFiles: task.changedFiles || [], mergeStatus: task.mergeStatus }
    }
    if (action === 'merge_task') return { task: serializeTask(await kernel.mergeTask(String(args.taskId || ''))), state: await statePayload(args.sessionId) }
    if (action === 'discard_task') return { task: serializeTask(await kernel.discardTask(String(args.taskId || ''))), state: await statePayload(args.sessionId) }
    if (action === 'cancel_task') {
      const task = kernel.findTask(String(args.taskId || ''))
      if (!task) throw new Error('任务不存在')
      await kernel.cancelTask(task.id)
      return { task: serializeTask(task), state: await statePayload(args.sessionId) }
    }
    if (action === 'message_task') {
      const task = kernel.findTask(String(args.taskId || ''))
      if (!task) throw new Error('任务不存在')
      const result = kernel.toolMessage(task.runId, { taskId: task.id, message: String(args.message || '') })
      return { result, state: await statePayload(args.sessionId) }
    }
    if (action === 'manual_dispatch') {
      const result = await kernel.dispatchManual(args)
      return { result, state: await statePayload(args.sessionId) }
    }
    if (action === 'open_login') {
      const engine = String(args.engine || '')
      const meta = AGENT_META[engine]
      if (!meta?.installable) throw new Error('该 Agent 无需登录终端')
      return { command: engine === 'claude' ? 'claude auth login' : engine === 'opencode' ? 'opencode auth login' : 'pi', hint: '请在可交互终端中完成原生登录，然后回到 Omnia 点击刷新。' }
    }
    if (action === 'session_create') {
      const created = await ctx.sessionController.create({ cwd: typeof args.cwd === 'string' && args.cwd ? args.cwd : process.cwd() })
      return { sessionId: created.sessionId, session: await sessionSnapshot(created.sessionId) }
    }
    if (action === 'confirm_team_plan') {
      const sessionId = String(args.sessionId || '')
      const teamId = String(args.teamId || '')
      if (!sessionId || !teamId) throw new Error('缺少 sessionId 或 teamId')
      let team = store.data.teams.find((t) => t.id === teamId)
      if (isObject(args.team)) {
        team = kernel.saveTeam({ ...args.team, id: teamId })
        try { await selectSessionModel({ sessionId, engine: 'team', teamId: team.id }) } catch {}
      }
      if (!team) throw new Error('团队不存在')
      const planKey = `${sessionId}::omnia-team::${team.id}`
      store.data.teamPlanStates ||= {}
      store.data.teamPlanStates[planKey] = {
        status: 'confirmed',
        signature: teamRosterSignature(team),
        teamId: team.id,
        sessionId,
        confirmedChoices: args.choices || null,
        updatedAt: nowIso(),
      }
      store.saveNow()
      const leadLabels = {
        orchestrate: '仅负责统筹规划、并行派活与最终整合验收',
        code: '统筹 + 亲自参与核心代码编写',
        review: '统筹 + 亲自负责设计审查与打磨',
        auto: '由领队自行决定自身职责',
      }
      const choices = isObject(args.choices) ? args.choices : {}
      const leadChoice = choices.leadRole === 'custom' && String(choices.customLeadRole || '').trim()
        ? String(choices.customLeadRole).trim()
        : (leadLabels[choices.leadRole] || leadLabels.orchestrate)
      const assignMode = choices.assignMode === 'custom' ? 'custom' : 'auto'
      const roleList = Array.isArray(choices.memberRoleList) ? choices.memberRoleList : []
      const memberLines = (team.members || []).map((m, idx) => {
        const picked = assignMode === 'custom' ? (roleList[idx] ?? choices.memberRoles?.[m.id]) : null
        const roleDesc = picked && picked !== 'auto' && picked !== 'custom' ? picked : '由领队根据 Agent 和模型能力自行决定'
        return `- ${m.name} (${m.engine} / ${m.model} / 思考=${m.thinking || 'off'})：${roleDesc}`
      })
      const promptLines = [
        '我已通过分工确认弹框完成选择，请立即开始并行派活执行：',
        `1. 主 Agent（领队）职责：${leadChoice}`,
        `2. 已确认子 Agent 阵容（共 ${team.members.length} 位）：`,
        ...(memberLines.length ? memberLines : ['- （无子 Agent，由领队独立完成）']),
        '请按以上分工立刻调用 omnia_dispatch 并行派发并等待结算；如有设计/审查意见，请跟进让实现者打磨后再汇总交付。',
      ]
      const accepted = await ctx.sessionController.prompt(
        { requestId: crypto.randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: promptLines.join('\n') }] },
        new AbortController().signal,
      )
      return { ok: true, accepted: accepted.accepted, team, state: await statePayload(sessionId) }
    }
    if (action === 'session_prompt') {
      const sessionId = String(args.sessionId || '')
      if (!sessionId) throw new Error('缺少 sessionId')
      const text = String(args.text || '')
      if (!text.trim()) throw new Error('消息为空')
      const accepted = await ctx.sessionController.prompt({ requestId: crypto.randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text }] }, new AbortController().signal)
      return { accepted: accepted.accepted, session: await sessionSnapshot(sessionId) }
    }
    if (action === 'session_state') {
      const sessionId = String(args.sessionId || '')
      if (!sessionId) throw new Error('缺少 sessionId')
      const state = await ctx.sessionController.state({ sessionId }, new AbortController().signal)
      const page = await ctx.sessionController.events({ address: { kind: 'session', sessionId }, maxMessages: Math.max(2, Math.min(60, Number(args.maxMessages) || 20)) }, new AbortController().signal)
      return { state, records: page.records, session: await sessionSnapshot(sessionId) }
    }
    if (action === 'session_cancel') {
      const sessionId = String(args.sessionId || '')
      return ctx.sessionController.cancel({ sessionId })
    }
    if (action === 'activity_state') {
      // Compact feed for the native DSH session-island ("background tasks") badge.
      // Paseo records are read from disk (never by spawning a CLI) and are
      // attributed to a session only through its own tool activity/native log.
      const sessionId = typeof args.sessionId === 'string' ? args.sessionId : ''
      let paseoAgents = []
      if (sessionId) {
        try {
          const mappings = Object.entries(store.data.nativeSessions || {})
            .filter(([key, value]) => value?.dshSessionId === sessionId || key.startsWith(`${sessionId}::`))
            .map(([, value]) => value)
          paseoAgents = paseoActivityItems(paseoMonitor.activeForSession(sessionId, mappings))
        } catch {}
      }
      return {
        paseoAgents,
        tasks: store.data.tasks
          .filter((task) => (task.status === 'queued' || task.status === 'running') && (!args.sessionId || task.dshSessionId === args.sessionId))
          .map((task) => ({
            id: task.id,
            runId: task.runId,
            workerId: task.workerId,
            workerName: task.workerName,
            engine: task.engine,
            model: task.model,
            status: task.status,
            createdAt: task.createdAt,
            startedAt: task.startedAt || null,
          })),
      }
    }
    if (action === 'save_custom_agent') {
      const rawAgent = isObject(args.agent) ? args.agent : {}
      const name = String(rawAgent.name || '').trim().slice(0, 40)
      const command = String(rawAgent.command || '').trim().slice(0, 500)
      const template = String(rawAgent.args || '').trim().slice(0, 4000)
      if (!name) throw new Error('请填写 Agent 名称')
      if (!command) throw new Error('请填写启动命令')
      const rawModels = Array.isArray(rawAgent.models) ? rawAgent.models : String(rawAgent.models || '').split(/[\r\n,]+/)
      const seen = new Set()
      const models = []
      for (const item of rawModels) {
        const id = String(typeof item === 'object' && item ? item.id || '' : item).trim().slice(0, 160)
        const modelName = String(typeof item === 'object' && item ? item.name || id : id).trim().slice(0, 120) || id
        if (!id || seen.has(id)) continue
        seen.add(id)
        models.push({ id, name: modelName, thinking: ['off'], defaultThinking: 'off' })
        if (models.length >= 64) break
      }
      if (!models.length) models.push({ id: 'default', name: '默认模型', thinking: ['off'], defaultThinking: 'off' })
      store.data.customAgents ||= []
      const existing = typeof rawAgent.id === 'string' ? store.data.customAgents.find((item) => item.id === rawAgent.id) : null
      const agent = {
        id: existing?.id || `ca-${crypto.randomBytes(4).toString('hex')}`,
        name,
        command,
        args: template,
        protocol: rawAgent.protocol === 'acp' ? 'acp' : 'cli',
        models,
        createdAt: existing?.createdAt || nowIso(),
        updatedAt: nowIso(),
      }
      if (existing) Object.assign(existing, agent)
      else store.data.customAgents.push(agent)
      store.saveNow()
      return { agent, state: await statePayload(args.sessionId) }
    }
    if (action === 'delete_custom_agent') {
      const id = String(args.id || '')
      store.data.customAgents ||= []
      store.data.customAgents = store.data.customAgents.filter((item) => item.id !== id)
      const engine = `custom:${id}`
      for (const mapName of ['sessionSelections', 'lastByEngine', 'lastDshSelections']) {
        const map = store.data[mapName] || {}
        for (const sessionId of Object.keys(map)) {
          if (mapName === 'sessionSelections' && map[sessionId]?.engine === engine) delete map[sessionId]
          if (mapName === 'lastByEngine') delete map[sessionId]?.[engine]
        }
      }
      store.saveNow()
      return { state: await statePayload(args.sessionId) }
    }
    if (action === 'presets') {
      const service = ctx.get('agentPresets')
      return { presets: typeof service?.list === 'function' ? await service.list() : [] }
    }
    if (action === 'preset_doc') {
      const service = ctx.get('agentPresets')
      return { document: await service.readDocument(String(args.id || 'chat')) }
    }
    throw new Error(`未知 Omnia 请求：${action}`)
  }

  function sendNodeJson(res, value, status = 200) {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(value))
  }

  async function readNodeJson(req) {
    let raw = ''
    for await (const chunk of req) {
      raw += chunk.toString('utf8')
      if (raw.length > 4 * 1024 * 1024) throw new Error('request body too large')
    }
    return raw ? JSON.parse(raw) : {}
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/api/omnia',
    auth: 'required',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { sendNodeJson(res, { error: 'POST required' }, 405); return }
        const body = await readNodeJson(req)
        const result = await rpc(String(body?.action || ''), isObject(body?.args) ? body.args : {})
        sendNodeJson(res, { ok: true, result })
      } catch (error) {
        sendNodeJson(res, { ok: false, error: clip(error.message || String(error), 8000) }, 400)
      }
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/api/omnia-internal',
    auth: 'anonymous',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { sendNodeJson(res, { error: 'not found' }, 404); return }
        const token = String(req.headers['x-omnia-token'] || '')
        const body = await readNodeJson(req)
        const pathname = new URL(req.url || '/', 'http://localhost').pathname
        if (pathname.endsWith('/rpc')) {
          if (!token || token.length !== controlToken.length || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(controlToken))) {
            sendNodeJson(res, { error: 'invalid local control token' }, 403); return
          }
          const result = await rpc(String(body?.action || ''), isObject(body?.args) ? body.args : {})
          sendNodeJson(res, { ok: true, result }); return
        }
        if (!pathname.endsWith('/tool')) { sendNodeJson(res, { error: 'not found' }, 404); return }
        const runId = kernel.tokenValid(token)
        if (!runId || body?.runId !== runId) { sendNodeJson(res, { error: 'invalid capability' }, 403); return }
        if (!isObject(body?.args)) { sendNodeJson(res, { error: 'invalid tool arguments' }, 400); return }
        const result = await kernel.handleTool(runId, String(body?.tool || ''), body.args)
        sendNodeJson(res, { ok: true, ...result })
      } catch (error) {
        sendNodeJson(res, { error: clip(error.message || String(error), 6000) }, 400)
      }
    },
  }))

  // Warm detection shortly after boot so startup never contends with the host.
  const warmTimer = setTimeout(() => { void registry.refresh().catch(() => {}) }, 2000)
  warmTimer.unref?.()
  ctx.effect(() => () => { clearTimeout(warmTimer) })
}
