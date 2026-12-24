/**
 * Host compatibility & capability-detection layer for DSH 0.3.x / 0.4.x / 0.5.x.
 * All host-facing method assumptions live here so a DSH upgrade normally
 * requires changing only this file (and manifest engines.dsh if needed).
 */

export function getHostVersion(ctx) {
  try {
    const fromRuntime = ctx?.get?.('runtime')?.getVersion?.()
    if (typeof fromRuntime === 'string' && fromRuntime.trim()) return fromRuntime.trim()
  } catch {}
  try {
    if (typeof process.env.DSH_CLIENT_VERSION === 'string' && process.env.DSH_CLIENT_VERSION.trim()) {
      return process.env.DSH_CLIENT_VERSION.trim()
    }
  } catch {}
  return 'unknown'
}

export function getHostSeries(version) {
  const match = String(version || '').match(/^(\d+)\.(\d+)/)
  return match ? `${match[1]}.${match[2]}` : 'unknown'
}

export function getWorkingDirectory(ctx, agent, fallback = process.cwd()) {
  if (!agent?.session) return fallback
  try {
    const fromService = ctx?.workingDirectory?.get?.(agent.session)
    if (typeof fromService === 'string' && fromService) return fromService
  } catch {}
  try {
    const fromGetter = ctx?.get?.('workingDirectory')?.get?.(agent.session)
    if (typeof fromGetter === 'string' && fromGetter) return fromGetter
  } catch {}
  if (typeof agent.session.header?.cwd === 'string' && agent.session.header.cwd) return agent.session.header.cwd
  if (typeof agent.session.cwd === 'string' && agent.session.cwd) return agent.session.cwd
  return fallback
}

export function getCurrentModelSelection(ctx, sessionId) {
  try {
    const agent = sessionId ? ctx?.agents?.get?.(sessionId) : null
    const model = agent?.model
    if (!model) return null
    const value = typeof model.current === 'function' ? model.current() : model.selection || null
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

export async function selectModelOnHost(ctx, sessionId, request) {
  const agent = sessionId ? ctx?.agents?.get?.(sessionId) : null
  if (agent?.model?.select) {
    agent.model.select(request)
    return { selected: request, via: 'agent.model.select' }
  }
  if (ctx?.sessionController?.selectModel) {
    const result = await ctx.sessionController.selectModel(request)
    return { selected: result?.selected || request, via: 'sessionController.selectModel' }
  }
  throw new Error('DSH host does not expose agent.model.select or sessionController.selectModel')
}

export function registerLlmAdapterCompat(ctx, providers, adapter) {
  const llm = ctx?.llm || ctx?.get?.('llm')
  if (!llm || typeof llm.registerAdapter !== 'function') {
    throw new Error('DSH host does not expose llm.registerAdapter')
  }
  const handle = llm.registerAdapter(providers, adapter)
  return () => {
    try {
      if (typeof handle === 'function') handle()
      else if (typeof handle?.dispose === 'function') handle.dispose()
    } catch {}
  }
}

/**
 * Registers the virtual display-only tool card used for external engine tools.
 * Supports DSH 0.4+ (`tools.include(source)`) and DSH 0.3.x (`tools.register(def, { when })`).
 */
export function registerExternalCardToolCompat(ctx, definition, admitsScope, allowedProviders) {
  const tools = ctx?.get?.('tools') || ctx?.tools
  if (!tools) return undefined
  const source = {
    get: (name, scope) => (name === definition.name && admitsScope(scope) ? definition : undefined),
    getAll: (scope) => (admitsScope(scope) ? [definition] : []),
  }
  if (typeof tools.include === 'function') {
    const handle = tools.include(source)
    return () => { try { handle?.() } catch {} }
  }
  if (typeof tools.register === 'function') {
    const handle = tools.register(definition, {
      when: (context) => {
        const provider = context?.modelSelection?.provider || context?.model?.current?.()?.provider
        return !allowedProviders || !provider || allowedProviders.has(provider)
      },
    })
    return () => { try { handle?.() } catch {} }
  }
  return undefined
}

export function registerToolCompat(ctx, definition) {
  const tools = ctx?.get?.('tools') || ctx?.tools
  if (!tools || typeof tools.register !== 'function') return undefined
  const handle = tools.register(definition)
  return () => { try { handle?.() } catch {} }
}

/**
 * Produce a lightweight compatibility report shown in Omnia Settings so
 * after any DSH update you can immediately see which host hooks matched.
 */
export function detectHostCompat(ctx) {
  const version = getHostVersion(ctx)
  const series = getHostSeries(version)
  const tools = (() => { try { return ctx?.get?.('tools') || ctx?.tools } catch { return null } })()
  const llm = (() => { try { return ctx?.llm || ctx?.get?.('llm') } catch { return null } })()
  const workingDir = (() => { try { return ctx?.workingDirectory || ctx?.get?.('workingDirectory') } catch { return null } })()
  const subagents = (() => { try { return ctx?.subagents || ctx?.get?.('subagents') } catch { return null } })()
  const webServer = (() => { try { return ctx?.webServer || ctx?.get?.('webServer') } catch { return null } })()
  const modelController = (() => { try { return ctx?.modelController || ctx?.get?.('modelController') } catch { return null } })()
  const sessionController = (() => { try { return ctx?.sessionController || ctx?.get?.('sessionController') } catch { return null } })()

  const capabilities = {
    llmRegisterAdapter: typeof llm?.registerAdapter === 'function',
    toolsInclude: typeof tools?.include === 'function',
    toolsRegister: typeof tools?.register === 'function',
    workingDirectory: typeof workingDir?.get === 'function',
    modelController: typeof modelController?.catalog === 'function',
    sessionController: typeof sessionController?.selectModel === 'function',
    subagentsActivation: typeof subagents?.startActivation === 'function',
    webServerRegister: typeof webServer?.register === 'function',
  }

  const degraded = []
  if (!capabilities.toolsInclude && capabilities.toolsRegister) {
    degraded.push('tools.include 不可用，已回退 tools.register（DSH 0.3.x 模式）')
  }
  if (!capabilities.toolsInclude && !capabilities.toolsRegister) {
    degraded.push('tools 服务缺失：外部工具卡片与团队工具将不可用')
  }
  if (!capabilities.workingDirectory) {
    degraded.push('workingDirectory 服务缺失，将回退 session.header.cwd / process.cwd()')
  }
  if (!capabilities.subagentsActivation) {
    degraded.push('subagents 服务缺失：DSH 领队/子代理功能不可用')
  }

  const status = !capabilities.llmRegisterAdapter || !capabilities.webServerRegister
    ? 'error'
    : degraded.length
      ? 'degraded'
      : 'ok'

  return { version, series, status, capabilities, degraded }
}
