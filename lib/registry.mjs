import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn, execFileSync } from 'node:child_process'
import { ensureDir, nowIso, readJson, writeJsonAtomic, clip } from './store.mjs'
import { curatedAgentMetaEntries } from './catalog.mjs'
import {
  GLOBAL_INSTALL_SPECS,
  checkLatestVersion,
  computeUpdateState,
  canRunOneClickGlobal,
  formatInstallCommand,
  runGlobalInstallOrUpdate,
} from './updater.mjs'

export const AGENT_META = {
  dsh: { id: 'dsh', name: 'DSH', label: 'DeepSeek Harness', color: '#4d6bfe', native: true, installable: false },
  claude: {
    id: 'claude', name: 'Claude Code', color: '#d97757', binary: 'claude', installable: true,
    npm: '@anthropic-ai/claude-code', version: '2.1.357', authKind: 'oauth',
  },
  pi: {
    id: 'pi', name: 'Pi', color: '#9b7cff', binary: 'pi', installable: true,
    npm: '@earendil-works/pi-coding-agent', version: '1.11.0', authKind: 'provider',
  },
  opencode: {
    id: 'opencode', name: 'OpenCode', color: '#22c55e', binary: 'opencode', installable: true,
    npm: '@opencode/cli', version: '2.6.7', authKind: 'provider',
  },
  codex: { id: 'codex', name: 'Codex', label: 'OpenAI Codex CLI', color: '#10a37f', binary: 'codex', installable: false, protocol: 'codex-json', loginCommand: 'codex login' },
  antigravity: { id: 'antigravity', name: 'Antigravity', label: 'Google Antigravity CLI', color: '#4285f4', binary: 'agy', installable: false, protocol: 'stream-json', loginCommand: 'agy' },
  gemini: { id: 'gemini', name: 'Gemini CLI', label: 'Google Gemini CLI', color: '#8e7dff', binary: 'gemini', installable: false, protocol: 'gemini-json', loginCommand: 'gemini' },
  hermes: { id: 'hermes', name: 'Hermes Agent', label: 'Nous Research Hermes', color: '#d9a441', binary: 'hermes', installable: false, protocol: 'stream-json', loginCommand: 'hermes setup' },
  kimi: { id: 'kimi', name: 'Kimi CLI', label: 'Moonshot Kimi Code', color: '#5b8def', binary: 'kimi', installable: false, protocol: 'stream-json', loginCommand: 'kimi' },
  qoder: { id: 'qoder', name: 'Qoder CLI', label: 'Qoder Coding Agent', color: '#7c5cff', binary: 'qodercli', installable: false, protocol: 'stream-json', loginCommand: 'qoder login' },
  ...curatedAgentMetaEntries(),
}

export const AGENT_IDS = Object.keys(AGENT_META)
export const EXTERNAL_AGENT_IDS = AGENT_IDS.filter((id) => !AGENT_META[id]?.native)
export const PROVIDER_BY_AGENT = Object.fromEntries([
  ...EXTERNAL_AGENT_IDS.map((id) => [id, `omnia-${id}`]),
  ['team', 'omnia-team'],
])
export const AGENT_BY_PROVIDER = Object.fromEntries([
  ...EXTERNAL_AGENT_IDS.map((id) => [`omnia-${id}`, id]),
  ['omnia-team', 'team'],
])

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const CLAUDE_MODELS = [
  { id: 'sonnet', name: 'Claude Sonnet', description: 'Claude Code 的 Sonnet 别名', thinking: ['low', 'medium', 'high', 'xhigh', 'max'], defaultThinking: 'medium', contextWindow: 200000, maxTokens: 32000 },
  { id: 'opus', name: 'Claude Opus', description: 'Claude Code 的 Opus 别名', thinking: ['low', 'medium', 'high', 'xhigh', 'max'], defaultThinking: 'high', contextWindow: 200000, maxTokens: 32000 },
  { id: 'haiku', name: 'Claude Haiku', description: 'Claude Code 的 Haiku 别名', thinking: ['low', 'medium', 'high'], defaultThinking: 'low', contextWindow: 200000, maxTokens: 32000 },
]

function parseModelTokenCount(text) {
  const match = String(text || '').trim().match(/^([0-9]+(?:\.[0-9]+)?)([KMB])?$/i)
  if (!match) return undefined
  const multiplier = { k: 1e3, m: 1e6, b: 1e9 }[String(match[2] || '').toLowerCase()] || 1
  const value = Math.round(Number(match[1]) * multiplier)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function readSettingsFile(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch { return null }
}

/**
 * Claude Code exposes no `models` command. Its active model and the entries shown
 * by its own model picker live in settings files, including the proxy/custom
 * providers configured there. Merge user settings with project settings for the
 * active workspace so Omnia mirrors exactly what Claude Code is configured to use.
 */
export function discoverClaudeModels(cwd) {
  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
  const files = [path.join(configDir, 'settings.json')]
  if (cwd) {
    const resolved = path.resolve(cwd)
    const projectFiles = [path.join(resolved, '.claude', 'settings.json'), path.join(resolved, '.claude', 'settings.local.json')]
    for (const file of projectFiles) if (path.resolve(file) !== path.resolve(files[0])) files.push(file)
  }
  const byModel = new Map()
  let activeModel = ''
  let defaultEffort = ''
  let contextWindow = 0
  let maxTokens = 0
  const capabilities = {}
  const effortByModel = {}
  for (const file of files) {
    const settings = readSettingsFile(file)
    if (!settings) continue
    if (typeof settings.model === 'string' && settings.model.trim()) activeModel = settings.model.trim()
    if (typeof settings.effort === 'string' && settings.effort.trim()) defaultEffort = settings.effort.trim()
    const env = settings.env && typeof settings.env === 'object' ? settings.env : {}
    const configuredContext = Number(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS)
    if (Number.isSafeInteger(configuredContext) && configuredContext > 0) contextWindow = configuredContext
    const configuredOutput = Number(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS)
    if (Number.isSafeInteger(configuredOutput) && configuredOutput > 0) maxTokens = configuredOutput
    if (typeof env.CLAUDE_CODE_MODEL_CAPABILITIES === 'string') {
      for (const entry of env.CLAUDE_CODE_MODEL_CAPABILITIES.split(';')) {
        const at = entry.indexOf('=')
        if (at <= 0) continue
        capabilities[entry.slice(0, at).trim().replace(/\[1m\]$/i, '')] = entry.slice(at + 1).split(',').map((item) => item.trim())
      }
    }
    const modelSettings = settings.modelSettings && typeof settings.modelSettings === 'object' ? settings.modelSettings : {}
    for (const [model, values] of Object.entries(modelSettings)) {
      if (values && typeof values.effortLevel === 'string') effortByModel[model.replace(/\[1m\]$/i, '')] = values.effortLevel
    }
    const options = Array.isArray(settings.modelPicker?.options) ? settings.modelPicker.options : []
    for (const option of options) {
      if (!option || typeof option.model !== 'string' || !option.model.trim()) continue
      const id = option.model.trim()
      const previous = byModel.get(id) || {}
      byModel.set(id, {
        ...previous,
        id,
        name: typeof option.label === 'string' && option.label.trim() ? option.label.trim() : (previous.name || id),
        description: typeof option.description === 'string' && option.description.trim() ? option.description.trim() : (previous.description || 'Claude Code 已配置模型'),
      })
    }
  }
  if (activeModel && !byModel.has(activeModel)) {
    byModel.set(activeModel, { id: activeModel, name: activeModel, description: 'Claude Code 当前配置模型' })
  }
  const levelsFor = (id) => {
    const key = id.replace(/\[1m\]$/i, '')
    const caps = capabilities[key]
    if (!caps || caps.length === 0) return ['low', 'medium', 'high', 'xhigh', 'max']
    const levels = ['low', 'medium', 'high']
    if (caps.includes('xhigh_effort')) levels.push('xhigh')
    if (caps.includes('max_effort')) levels.push('max')
    return levels
  }
  const configured = [...byModel.values()].map((model) => {
    const levels = levelsFor(model.id)
    const key = model.id.replace(/\[1m\]$/i, '')
    let preferred = model.id === activeModel ? (effortByModel[key] || defaultEffort) : effortByModel[key]
    if (!preferred || !levels.includes(preferred)) preferred = levels.includes('high') ? 'high' : levels[0]
    return {
      ...model, thinking: levels, defaultThinking: preferred,
      contextWindow: contextWindow || 200000,
      maxTokens: maxTokens || 32000,
    }
  })
  if (configured.length === 0) return CLAUDE_MODELS.map((model) => ({ ...model, thinking: [...model.thinking] }))
  if (activeModel) configured.sort((a, b) => (a.id === activeModel ? -1 : 0) - (b.id === activeModel ? -1 : 0))
  return configured
}

/**
 * OpenCode's `models` command prints ids only. Custom providers (for example a
 * local OpenAI-compatible routing gateway) expose exact per-model limits from
 * their own `/models` endpoint, addressed by the provider settings OpenCode
 * itself resolves. Discover those limits in memory; credentials never leave
 * this function and are not stored or logged.
 */
export async function discoverOpenCodeModelLimits(selected, cwd) {
  const limits = new Map()
  try {
    const raw = await runCapture(selected, ['--standalone', 'debug', 'config'], { cwd: cwd || process.cwd(), timeoutMs: 15000 })
    const parsed = JSON.parse(stripAnsi(raw.stdout || raw.stderr || '[]'))
    const documents = Array.isArray(parsed) ? parsed : [parsed]
    const providers = {}
    for (const document of documents) {
      const info = document?.info && typeof document.info === 'object' ? document.info : document
      for (const container of [info?.providers, info?.provider]) {
        if (container && typeof container === 'object') Object.assign(providers, container)
      }
    }
    await Promise.all(Object.entries(providers).map(async ([providerId, provider]) => {
      const settings = provider?.settings
      if (!settings || typeof settings.baseURL !== 'string') return
      try {
        const url = `${settings.baseURL.replace(/\/+$/, '')}/models`
        const headers = { accept: 'application/json' }
        if (settings.headers && typeof settings.headers === 'object') {
          for (const [name, value] of Object.entries(settings.headers)) if (typeof value === 'string' && name.toLowerCase() !== 'host') headers[name] = value
        }
        if (typeof settings.apiKey === 'string' && settings.apiKey) headers.authorization = `Bearer ${settings.apiKey}`
        const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000) })
        if (!response.ok) return
        const payload = await response.json()
        const items = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : []
        for (const item of items) {
          if (!item || typeof item.id !== 'string' || !item.id) continue
          const contextWindow = Number(item.context_window ?? item.context_length ?? item.max_input_tokens)
          const maxTokens = Number(item.max_output_tokens ?? item.max_output_length ?? item.max_tokens)
          const entry = {
            ...(Number.isSafeInteger(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
            ...(Number.isSafeInteger(maxTokens) && maxTokens > 0 ? { maxTokens } : {}),
          }
          if (entry.contextWindow || entry.maxTokens) limits.set(`${providerId}/${item.id}`, entry)
        }
      } catch {}
    }))
  } catch {}
  return limits
}

function stripAnsi(text) {
  return String(text ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
}

function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}

function executableKind(command) {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)
}

export function spawnSpec(spec, args, options = {}) {
  const command = spec.prefixArgs?.length ? spec.command : spec.command
  const finalArgs = [...(spec.prefixArgs || []), ...args]
  const shell = executableKind(command)
  return spawn(command, finalArgs, {
    cwd: options.cwd,
    env: { ...process.env, ...(options.env || {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell,
  })
}

export function runCapture(spec, args, options = {}) {
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let child
    try {
      child = spawnSpec(spec, args, options)
    } catch (error) {
      reject(error)
      return
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch {}
      reject(new Error(`timeout after ${options.timeoutMs || 15000}ms`))
    }, options.timeoutMs || 15000)
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0) resolve({ stdout, stderr, code })
      else reject(new Error(`exit ${code}: ${clip(stripAnsi(stderr || stdout), 2000)}`))
    })
    if (options.stdin !== undefined) child.stdin.end(String(options.stdin))
    else child.stdin.end()
  })
}

function whichAll(binary) {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('where.exe', [binary], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
      return out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    }
    const out = execFileSync('which', ['-a', binary], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    return out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  } catch {
    return []
  }
}

function systemDescriptor(engine) {
  const meta = AGENT_META[engine]
  if (!meta?.binary) return null
  const candidates = whichAll(meta.binary).filter((p) => fs.existsSync(p))
  if (!candidates.length) return null
  let chosen = candidates[0]
  if (process.platform === 'win32') {
    chosen = candidates.find((p) => /\.exe$/i.test(p))
      || candidates.find((p) => /\.cmd$/i.test(p))
      || candidates[0]
    const dir = path.dirname(chosen)
    if (engine === 'pi') {
      const script = path.join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js')
      if (isFile(script)) return { command: process.execPath, prefixArgs: [script], path: chosen, source: 'system' }
    }
    if (engine === 'opencode') {
      const exe = path.join(dir, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe')
      if (isFile(exe)) return { command: exe, prefixArgs: [], path: exe, source: 'system' }
    }
    const nodeShim = meta.nodeShim || {
      codex: ['@openai', 'codex', 'bin', 'codex.js'],
      gemini: ['@google', 'gemini-cli', 'bundle', 'gemini.js'],
      kimi: ['@moonshot-ai', 'kimi-code', 'dist', 'main.mjs'],
      qoder: ['@qoder-ai', 'qodercli', 'bundle', 'qoder-npm-dispatcher.cjs'],
    }[engine]
    if (nodeShim) {
      const script = path.join(dir, 'node_modules', ...nodeShim)
      if (isFile(script)) return { command: process.execPath, prefixArgs: [script], path: chosen, source: 'system' }
    }
  }
  return { command: chosen, prefixArgs: [], path: chosen, source: 'system' }
}

function fallbackDefaultModel(engine) {
  return {
    id: 'default',
    name: `${AGENT_META[engine]?.name || engine} 默认模型`,
    description: '使用该 CLI 自身配置的默认模型与账号',
    thinking: ['off'],
    defaultThinking: 'off',
    contextWindow: 200000,
    maxTokens: 32000,
  }
}

export async function discoverExtendedModels(engine, selected, cwd) {
  if (engine === 'gemini') {
    try {
      const out = await runCapture(selected, ['--list-models'], { cwd, timeoutMs: 30000 })
      const lines = stripAnsi(out.stdout).split(/\r?\n/)
      const models = []
      let current = null
      for (const line of lines) {
        const match = line.match(/^([A-Za-z0-9_.:/-]+)\s+\(([^)]+)\)\s*$/)
        if (match) {
          current = {
            id: match[1], name: match[2], description: 'Gemini CLI 已授权模型',
            thinking: ['off'], defaultThinking: 'off', contextWindow: 1048576, maxTokens: 65536,
          }
          models.push(current)
          continue
        }
        const limit = current && line.match(/Context limit:\s*([\d,]+)\s*input tokens\s*\/\s*([\d,]+)\s*output tokens/i)
        if (limit) {
          current.contextWindow = Number(limit[1].replaceAll(',', '')) || current.contextWindow
          current.maxTokens = Number(limit[2].replaceAll(',', '')) || current.maxTokens
        }
      }
      if (models.length) return models
    } catch {}
  }
  return [fallbackDefaultModel(engine)]
}

export class RuntimeRegistry {
  constructor({ root, store, hostCtx }) {
    this.root = root
    this.store = store
    this.hostCtx = hostCtx
    this.catalogs = {}
    this.health = {}
    this.refreshing = null
    this.lastRefresh = 0
  }

  managedMeta(engine) {
    const file = path.join(this.root, 'runtimes', engine, 'current.json')
    return readJson(file, null)
  }

  managedDescriptor(engine) {
    const meta = this.managedMeta(engine)
    if (!meta?.dir) return null
    if (engine === 'claude') {
      const file = path.join(meta.dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
      if (isFile(file)) return { command: file, prefixArgs: [], path: file, source: 'managed', version: meta.version, dir: meta.dir }
    }
    if (engine === 'pi') {
      const file = path.join(meta.dir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js')
      if (isFile(file)) return { command: process.execPath, prefixArgs: [file], path: file, source: 'managed', version: meta.version, dir: meta.dir }
    }
    if (engine === 'opencode') {
      const file = path.join(meta.dir, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe')
      if (isFile(file)) return { command: file, prefixArgs: [], path: file, source: 'managed', version: meta.version, dir: meta.dir }
    }
    return null
  }

  descriptorFor(engine) {
    if (AGENT_META[engine]?.native) return { command: '', prefixArgs: [], path: 'DSH 宿主内置', source: 'host' }
    // Prefer the system global install so updates made in Omnia match the CLI outside DSH.
    return systemDescriptor(engine) || this.managedDescriptor(engine)
  }

  cachedVersion(engine, selected) {
    try {
      const stat = fs.statSync(selected.path)
      const cached = this.store.data.versionCache?.[engine]
      if (cached?.path === selected.path && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && typeof cached.version === 'string') return cached.version
    } catch {}
    return null
  }

  rememberVersion(engine, selected, version) {
    try {
      const stat = fs.statSync(selected.path)
      this.store.data.versionCache ||= {}
      this.store.data.versionCache[engine] = { path: selected.path, mtimeMs: stat.mtimeMs, size: stat.size, version }
      this.store.save()
    } catch {}
    return version
  }

  async detectExternal(engine, cwd = this.activeCwd || this.root, { forceUpdateCheck = false } = {}) {
    const meta = AGENT_META[engine]
    const managed = this.managedDescriptor(engine)
    const system = systemDescriptor(engine)
    const selected = system || managed
    const globalSpec = GLOBAL_INSTALL_SPECS[engine] || null
    const result = {
      ...meta,
      available: Boolean(selected),
      status: selected ? 'checking' : 'missing',
      source: selected?.source || null,
      path: selected?.path || null,
      managedPath: managed?.path || null,
      systemPath: system?.path || null,
      version: null,
      latestVersion: null,
      updateState: 'unknown',
      updateCheckedAt: null,
      updateError: null,
      canGlobalInstall: canRunOneClickGlobal(engine),
      installCommand: formatInstallCommand(engine),
      homepage: globalSpec?.homepage || null,
      login: selected ? 'unknown' : 'not-installed',
      loginCommand: meta.loginCommand || (engine === 'claude' ? 'claude auth login' : engine === 'opencode' ? 'opencode auth login' : engine),
      models: this.catalogs[engine] || [],
      error: null,
    }
    if (globalSpec) {
      this.store.data.updateCache ||= {}
      const info = await checkLatestVersion(engine, { cache: this.store.data.updateCache, force: forceUpdateCheck })
      result.latestVersion = info.latestVersion || null
      result.updateCheckedAt = info.checkedAt || null
      result.updateError = info.error || null
    }
    if (!selected) return result
    const cachedVersion = this.cachedVersion(engine, selected)
    if (cachedVersion) result.version = cachedVersion
    else {
      try {
        const versionOut = await runCapture(selected, ['--version'], { cwd: this.root, timeoutMs: 12000 })
        const detected = stripAnsi(versionOut.stdout || versionOut.stderr).trim().split(/\r?\n/)[0]?.trim() || null
        result.version = detected ? this.rememberVersion(engine, selected, detected) : null
      } catch (error) {
        result.error = `版本检测失败：${error.message}`
        result.status = 'error'
        return result
      }
    }
    result.updateState = computeUpdateState(result.version, result.latestVersion)
    if (engine === 'claude') {
      try {
        const status = await runCapture(selected, ['auth', 'status'], { cwd: cwd || this.root, timeoutMs: 12000 })
        const parsed = JSON.parse(stripAnsi(status.stdout).trim())
        result.login = parsed.loggedIn ? 'ready' : 'needs-login'
        result.status = parsed.loggedIn ? 'ready' : 'needs-login'
      } catch (error) {
        result.login = 'unknown'
        result.status = 'needs-login'
        result.error = `登录状态检测：${error.message}`
      }
      result.models = discoverClaudeModels(cwd)
      this.catalogs.claude = result.models
      return result
    }
    if (EXTERNAL_AGENT_IDS.includes(engine) && !['pi', 'opencode'].includes(engine)) {
      result.models = await discoverExtendedModels(engine, selected, cwd || this.root)
      this.catalogs[engine] = result.models
      result.login = 'unknown'
      result.status = 'ready'
      return result
    }
    try {
      let models = []
      if (engine === 'pi') {
        const out = await runCapture(selected, ['--list-models'], { cwd: cwd || this.root, timeoutMs: 30000 })
        const seen = new Set()
        for (const raw of stripAnsi(out.stdout).split(/\r?\n/).slice(1)) {
          const cols = raw.trim().split(/\s+/)
          if (cols.length < 3 || !cols[0] || !cols[1]) continue
          const id = `${cols[0]}/${cols[1]}`
          if (seen.has(id)) continue
          seen.add(id)
          const supportThinking = cols[4] === 'yes'
          models.push({
            id,
            name: cols[1],
            provider: cols[0],
            description: `${cols[0]} · ${cols[2] || '?'} context`,
            thinking: supportThinking ? THINKING_LEVELS : ['off'],
            defaultThinking: 'off',
            contextWindow: parseModelTokenCount(cols[2]),
            maxTokens: parseModelTokenCount(cols[3]),
          })
        }
      } else if (engine === 'opencode') {
        const out = await runCapture(selected, ['--standalone', 'models'], { cwd: cwd || this.root, timeoutMs: 30000 })
        const seen = new Set()
        for (const raw of stripAnsi(out.stdout).split(/\r?\n/)) {
          const id = raw.trim()
          if (!id || /\s/.test(id) || !id.includes('/') || seen.has(id)) continue
          seen.add(id)
          models.push({
            id,
            name: id.slice(id.indexOf('/') + 1),
            provider: id.slice(0, id.indexOf('/')),
            description: id.slice(0, id.indexOf('/')),
            thinking: ['off'],
            defaultThinking: 'off',
            contextWindow: 200000,
            maxTokens: 32000,
          })
        }
        const limits = await discoverOpenCodeModelLimits(selected, cwd || this.root)
        for (const model of models) {
          const exact = limits.get(model.id)
          if (!exact) continue
          if (exact.contextWindow) model.contextWindow = exact.contextWindow
          if (exact.maxTokens) model.maxTokens = exact.maxTokens
          if (exact.contextWindow) model.description = `${model.provider} · ${Math.round(exact.contextWindow / 1000)}K context`
        }
      }
      result.models = models
      this.catalogs[engine] = models
      result.status = models.length ? 'ready' : 'needs-login'
      result.login = models.length ? 'ready' : 'needs-login'
    } catch (error) {
      result.status = 'needs-login'
      result.login = 'needs-login'
      result.error = `读取模型目录失败：${error.message}`
    }
    return result
  }

  detectDsh() {
    const meta = AGENT_META.dsh
    return Promise.resolve({
      ...meta,
      available: true,
      status: 'ready',
      source: 'host',
      path: process.env.DSH_INSTALL_DIR || 'DSH 宿主内置',
      version: (() => { try { return this.hostCtx?.get?.('runtime')?.getVersion?.() || process.env.DSH_CLIENT_VERSION || 'unknown' } catch { return 'unknown' } })(),
      login: 'ready',
      loginCommand: null,
      models: [],
      error: null,
    })
  }

  async refresh(cwd = this.activeCwd || this.root, { forceUpdates = false } = {}) {
    if (this.refreshing) return this.refreshing
    this.refreshing = (async () => {
      this.activeCwd = cwd || this.root
      const detected = await Promise.all(AGENT_IDS.map((engine) => engine === 'dsh' ? this.detectDsh() : this.detectExternal(engine, this.activeCwd, { forceUpdateCheck: forceUpdates })))
      this.health = Object.fromEntries(AGENT_IDS.map((engine, index) => [engine, detected[index]]))
      for (const engine of AGENT_IDS) {
        const install = this.store.data.installs?.[engine]
        this.health[engine] = { ...this.health[engine], ...(install ? { install } : {}) }
      }
      this.store.save()
      this.lastRefresh = Date.now()
      return this.health
    })()
    try { return await this.refreshing } finally { this.refreshing = null }
  }

  async snapshot() {
    if (!this.lastRefresh) await this.refresh()
    return this.health
  }

  catalog(engine) {
    return this.catalogs[engine] || []
  }

  async install(engine, { isUpdate = false } = {}) {
    const meta = AGENT_META[engine]
    if (!meta || meta.native) throw new Error(`Agent ${engine} 由宿主提供，无需安装`)
    if (!canRunOneClickGlobal(engine)) {
      throw new Error(`${meta.name} 使用独立发行包，请前往官方页面安装/更新：${GLOBAL_INSTALL_SPECS[engine]?.homepage || ''}`)
    }
    const current = this.store.data.installs?.[engine]
    if (current?.status === 'installing' || current?.status === 'verifying') return current
    this.store.data.installs ||= {}
    this.store.data.installs[engine] = {
      status: 'installing',
      startedAt: nowIso(),
      message: isUpdate ? `正在全局更新 ${meta.name}…` : `正在全局安装 ${meta.name}…`,
    }
    this.store.saveNow()
    this.health[engine] = { ...(this.health[engine] || {}), install: this.store.data.installs[engine] }
    void this.performGlobalInstall(engine, { isUpdate }).catch(() => {})
    return this.store.data.installs[engine]
  }

  async updateAgent(engine) {
    return this.install(engine, { isUpdate: true })
  }

  async performGlobalInstall(engine, { isUpdate = false } = {}) {
    const meta = AGENT_META[engine]
    try {
      await runGlobalInstallOrUpdate(engine, {
        isUpdate,
        onProgress: (message) => {
          this.store.data.installs[engine] = { ...this.store.data.installs[engine], status: 'installing', message }
          this.store.save()
        },
      })
      this.store.data.installs[engine] = {
        ...this.store.data.installs[engine],
        status: 'verifying',
        message: '命令执行完成，正在重新检测系统版本…',
      }
      this.store.saveNow()
      if (this.store.data.versionCache) delete this.store.data.versionCache[engine]
      if (this.store.data.updateCache) delete this.store.data.updateCache[engine]
      this.lastRefresh = 0
      await this.refresh(this.activeCwd || this.root, { forceUpdates: true })
      const updated = this.health[engine]
      if (!updated?.available) {
        throw new Error('安装命令已完成，但在系统 PATH 中未检测到可执行文件（可能需要重启 DSH 刷新 PATH）')
      }
      this.store.data.installs[engine] = {
        status: 'ready',
        version: updated.version,
        finishedAt: nowIso(),
        message: `${isUpdate ? '已全局更新' : '已全局安装'}：${updated.version || '就绪'}（终端同步可用）`,
      }
      this.store.saveNow()
      this.health[engine] = { ...this.health[engine], install: this.store.data.installs[engine] }
    } catch (error) {
      this.store.data.installs[engine] = {
        status: 'error',
        finishedAt: nowIso(),
        message: clip(error.message || String(error), 4000),
      }
      this.store.saveNow()
      await this.refresh(this.activeCwd || this.root).catch(() => {})
    }
  }

  rollback(engine) {
    const current = this.managedMeta(engine)
    if (!current?.previous || !fs.existsSync(current.previous)) throw new Error('没有可回滚的上一版本')
    writeJsonAtomic(path.join(this.root, 'runtimes', engine, 'current.json'), {
      dir: current.previous,
      version: current.version,
      installedAt: nowIso(),
      previous: current.dir,
    })
    this.lastRefresh = 0
    return { rolledBackTo: current.previous }
  }
}
