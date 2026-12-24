import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ACTIVE_STATUSES = new Set([
  'running', 'initializing', 'starting', 'busy', 'permission', 'waiting_permission',
])
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi

function text(value, fallback = '') {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

export function defaultPaseoHome() {
  return process.env.PASEO_HOME || path.join(os.homedir(), '.paseo')
}

export function defaultClaudeHome() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
}

export function extractPaseoAgentIds(value) {
  const ids = new Set()
  if (typeof value !== 'string' || !value) return ids
  for (const match of value.matchAll(UUID_PATTERN)) ids.add(match[0].toLowerCase())
  return ids
}

/**
 * Paseo keeps its live Agent records as plain JSON files, one per workspace
 * directory. Reading them directly avoids spawning `paseo ls` from the UI's
 * 1.1s activity poll (which would create a new console window every tick).
 */
export function readPaseoAgents(home = defaultPaseoHome()) {
  const agents = []
  const root = path.join(home, 'agents')
  let scopes = []
  try { scopes = fs.readdirSync(root, { withFileTypes: true }) } catch { return agents }
  for (const scope of scopes) {
    if (!scope.isDirectory()) continue
    const dir = path.join(root, scope.name)
    let files = []
    try { files = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue
      let record
      try { record = JSON.parse(fs.readFileSync(path.join(dir, file.name), 'utf8')) } catch { continue }
      if (!record || typeof record !== 'object' || typeof record.id !== 'string') continue
      if (record.archivedAt || record.internal === true) continue
      const config = record.config && typeof record.config === 'object' ? record.config : {}
      const runtime = record.runtimeInfo && typeof record.runtimeInfo === 'object' ? record.runtimeInfo : {}
      const status = text(record.lastStatus, text(record.status, 'idle')).toLowerCase()
      agents.push({
        id: record.id,
        title: text(record.title, text(record.name, text(record.shortId, record.id.slice(0, 8)))),
        provider: text(record.provider, text(runtime.provider, 'agent')),
        model: text(config.model, text(runtime.model, '')),
        status,
        cwd: text(record.cwd, ''),
        createdAt: text(record.createdAt, ''),
        updatedAt: text(record.updatedAt, text(record.lastActivityAt, '')),
      })
    }
  }
  return agents
}

export function isPaseoAgentActive(agent) {
  return ACTIVE_STATUSES.has(String(agent?.status || '').toLowerCase())
}

export function normalizeEngineId(raw) {
  const value = String(raw || '').trim().toLowerCase()
  if (!value) return 'unknown'
  if (value === 'deepseek' || value === 'dsh' || value.startsWith('deepseek-')) return 'dsh'
  if (value.includes('claude') || value === 'anthropic') return 'claude'
  if (value.includes('codex') || value === 'openai') return 'codex'
  if (value === 'pi' || value.startsWith('pi-') || value.includes('pi-coding')) return 'pi'
  if (value.includes('opencode')) return 'opencode'
  if (value.includes('antigravity') || value === 'agy') return 'antigravity'
  if (value.includes('gemini')) return 'gemini'
  if (value.includes('hermes')) return 'hermes'
  if (value.includes('kimi') || value.includes('moonshot')) return 'kimi'
  if (value.includes('qoder')) return 'qoder'
  if (value.includes('qwen')) return 'qwen'
  if (value.includes('codebuddy')) return 'codebuddy'
  if (value.includes('copilot')) return 'copilot'
  if (value.includes('cursor')) return 'cursor'
  if (value.includes('kiro')) return 'kiro'
  if (value.includes('goose')) return 'goose'
  if (value.includes('cline')) return 'cline'
  if (value.includes('droid') || value.includes('factory')) return 'droid'
  if (value.includes('junie')) return 'junie'
  if (value.includes('openclaw')) return 'openclaw'
  if (value.includes('aider')) return 'aider'
  return 'unknown'
}

export function paseoActivityItems(agents = []) {
  return agents.filter(isPaseoAgentActive).map((agent) => {
    const provider = agent.provider || 'agent'
    const engine = normalizeEngineId(provider)
    const waiting = ['permission', 'waiting_permission'].includes(agent.status)
    const stamp = Date.parse(agent.createdAt || agent.updatedAt || '')
    return {
      id: `paseo-agent-${agent.id}`,
      engine,
      provider,
      status: 'running',
      text: `${agent.title || 'Agent'} · ${waiting ? '等待权限' : '执行中'}`,
      time: Number.isFinite(stamp) ? stamp : 0,
      weight: 1,
      details: {
        title: agent.title || 'Agent',
        statusText: waiting ? '等待权限' : '正在执行',
        description: [
          agent.model ? `${provider} · ${agent.model}` : provider,
          `Paseo · ${agent.id.slice(0, 8)}`,
        ],
      },
    }
  })
}

export class PaseoMonitor {
  constructor({ store = null, home, claudeConfigDir, omniaRoot = null } = {}) {
    this.store = store
    this.home = home || defaultPaseoHome()
    this.claudeConfigDir = claudeConfigDir || defaultClaudeHome()
    this.omniaRoot = omniaRoot
    this.logCaches = new Map()
    this.resolvedLogs = new Map()
  }

  bindings(sessionId) {
    return this.store?.data?.paseoBindings?.[sessionId] || []
  }

  bind(sessionId, ids) {
    if (!sessionId || !ids?.length || !this.store) return
    this.store.data.paseoBindings ||= {}
    const current = new Set((this.store.data.paseoBindings[sessionId] || []).map((id) => String(id).toLowerCase()))
    let changed = false
    for (const raw of ids) {
      const id = String(raw || '').toLowerCase()
      if (!id || current.has(id)) continue
      current.add(id)
      changed = true
    }
    if (!changed) return
    this.store.data.paseoBindings[sessionId] = [...current]
    this.store.save()
  }

  /**
   * Learn a session's Paseo workers from its own tool calls. This is engine
   * agnostic (Claude/Pi/OpenCode/Codex/etc.) because Paseo is normally driven
   * through a CLI command; its JSON result contains the new agentId.
   */
  observeActivity(sessionId, activity) {
    if (!sessionId || !activity || activity.kind !== 'tool') return
    let input = ''
    try { input = JSON.stringify(activity.input ?? {}) } catch {}
    const haystack = `${activity.name || ''} ${activity.title || ''} ${input} ${String(activity.output ?? '').slice(0, 100000)}`
    if (!/paseo/i.test(haystack)) return
    const found = extractPaseoAgentIds(haystack)
    if (!found.size) return
    const known = new Set(readPaseoAgents(this.home).map((agent) => agent.id.toLowerCase()))
    this.bind(sessionId, [...found].filter((id) => known.has(id)))
  }

  resolveNativeLogs(sessionId, mappings = []) {
    const files = []
    for (const mapping of mappings) {
      if (!mapping) continue
      if (mapping.dshSessionId && mapping.dshSessionId !== sessionId) continue
      const nativeId = text(mapping.nativeSessionId)
      if (!nativeId) continue
      const cacheKey = `${mapping.engine || 'native'}:${nativeId}:${this.claudeConfigDir}:${this.omniaRoot || ''}`
      let found = this.resolvedLogs.get(cacheKey)
      if (found === undefined) {
        found = ''
        if (mapping.engine === 'claude') {
          const projects = path.join(this.claudeConfigDir, 'projects')
          try {
            for (const scope of fs.readdirSync(projects, { withFileTypes: true })) {
              if (!scope.isDirectory()) continue
              const candidate = path.join(projects, scope.name, `${nativeId}.jsonl`)
              try {
                if (fs.statSync(candidate).isFile()) { found = candidate; break }
              } catch {}
            }
          } catch {}
        } else if (mapping.engine === 'pi' && this.omniaRoot) {
          const dir = path.join(this.omniaRoot, 'native', 'pi', 'sessions')
          try {
            const match = fs.readdirSync(dir).find((name) => name.endsWith(`_${nativeId}.jsonl`))
            if (match) found = path.join(dir, match)
          } catch {}
        }
        this.resolvedLogs.set(cacheKey, found)
      }
      if (found) files.push(found)
    }
    return files
  }

  idsFromLog(file) {
    let stat
    try { stat = fs.statSync(file) } catch { return [] }
    let cache = this.logCaches.get(file)
    if (!cache || stat.size < cache.offset) cache = { offset: 0, partial: '', ids: new Set() }
    if (stat.size > cache.offset) {
      let fd
      try {
        fd = fs.openSync(file, 'r')
        const length = stat.size - cache.offset
        const buffer = Buffer.alloc(length)
        const read = fs.readSync(fd, buffer, 0, length, cache.offset)
        cache.offset += read
        const chunk = cache.partial + buffer.subarray(0, read).toString('utf8')
        const lastBreak = chunk.lastIndexOf('\n')
        if (lastBreak >= 0) {
          for (const id of extractPaseoAgentIds(chunk.slice(0, lastBreak))) cache.ids.add(id)
          cache.partial = chunk.slice(lastBreak + 1)
        } else {
          cache.partial = chunk
        }
      } catch {} finally {
        if (fd !== undefined) { try { fs.closeSync(fd) } catch {} }
      }
      this.logCaches.set(file, cache)
    }
    const ids = new Set(cache.ids)
    // A just-written line may not have its trailing newline yet.
    for (const id of extractPaseoAgentIds(cache.partial)) ids.add(id)
    return [...ids]
  }

  activeForSession(sessionId, mappings = []) {
    if (!sessionId) return []
    const active = readPaseoAgents(this.home).filter(isPaseoAgentActive)
    if (!active.length) return []
    const ids = new Set(this.bindings(sessionId).map((id) => String(id).toLowerCase()))
    for (const file of this.resolveNativeLogs(sessionId, mappings)) {
      for (const id of this.idsFromLog(file)) ids.add(id)
    }
    if (!ids.size) return []
    return active.filter((agent) => ids.has(agent.id.toLowerCase()))
  }
}
