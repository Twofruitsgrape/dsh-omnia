import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { ensureDir } from './store.mjs'

const require = createRequire(import.meta.url)
let DatabaseSyncClass = null
try {
  const mod = require('node:sqlite')
  if (typeof mod?.DatabaseSync === 'function') DatabaseSyncClass = mod.DatabaseSync
} catch {}

function num(v) {
  const n = Number(v ?? 0)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

export function dateKeyFromIso(ts) {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return null
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function walkJsonl(dir, maxDepth = 4, limit = 400, out = []) {
  if (maxDepth < 0 || out.length >= limit) return out
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    if (out.length >= limit) break
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkJsonl(full, maxDepth - 1, limit, out)
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full)
  }
  return out
}

function parseClaudeUsageLog(file, seen) {
  const rows = []
  let content
  try {
    const stat = fs.statSync(file)
    if (stat.size > 32 * 1024 * 1024) return rows
    content = fs.readFileSync(file, 'utf8')
  } catch { return rows }
  for (const line of content.split(/\r?\n/)) {
    if (!line || !line.includes('"usage"')) continue
    let rec
    try { rec = JSON.parse(line) } catch { continue }
    const u = rec?.message?.usage
    if (!u || typeof u !== 'object') continue
    const id = rec.message?.id || rec.uuid
    if (id) {
      if (seen.has(`claude:${id}`)) continue
      seen.add(`claude:${id}`)
    }
    const inputTokens = num(u.input_tokens ?? u.inputTokens)
    const cacheReadTokens = num(u.cache_read_input_tokens ?? u.cacheReadInputTokens)
    const cacheWriteTokens = num(u.cache_creation_input_tokens ?? u.cacheCreationInputTokens)
    const outputTokens = num(u.output_tokens ?? u.outputTokens)
    const reasoningTokens = num(u.thinking_tokens ?? u.output_tokens_details?.thinking_tokens)
    const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens
    const date = dateKeyFromIso(rec.timestamp || rec.createdAt)
    if (!date || totalTokens <= 0) continue
    rows.push({ date, engine: 'claude', inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens, source: 'local-log' })
  }
  return rows
}

function parseCodexUsageLog(file, seen) {
  const rows = []
  let content
  try {
    const stat = fs.statSync(file)
    if (stat.size > 32 * 1024 * 1024) return rows
    content = fs.readFileSync(file, 'utf8')
  } catch { return rows }
  for (const line of content.split(/\r?\n/)) {
    if (!line || (!line.includes('token_count') && !line.includes('turn.completed'))) continue
    let rec
    try { rec = JSON.parse(line) } catch { continue }
    const u = rec?.payload?.info?.last_token_usage || rec?.usage
    if (!u || typeof u !== 'object') continue
    const fp = `${rec.timestamp || ''}:${u.total_tokens || u.input_tokens || 0}:${u.output_tokens || 0}`
    if (seen.has(`codex:${fp}`)) continue
    seen.add(`codex:${fp}`)
    const cached = num(u.cached_input_tokens ?? u.cached_tokens)
    const rawInput = num(u.input_tokens)
    const inputTokens = Math.max(0, rawInput - cached)
    const outputTokens = num(u.output_tokens)
    const reasoningTokens = num(u.reasoning_output_tokens)
    const totalTokens = inputTokens + cached + outputTokens
    const date = dateKeyFromIso(rec.timestamp)
    if (!date || totalTokens <= 0) continue
    rows.push({ date, engine: 'codex', inputTokens, outputTokens, cacheReadTokens: cached, cacheWriteTokens: 0, reasoningTokens, totalTokens, source: 'local-log' })
  }
  return rows
}

function parsePiUsageLog(file, seen) {
  const rows = []
  let content
  try {
    const stat = fs.statSync(file)
    if (stat.size > 32 * 1024 * 1024) return rows
    content = fs.readFileSync(file, 'utf8')
  } catch { return rows }
  for (const line of content.split(/\r?\n/)) {
    if (!line || !line.includes('"usage"')) continue
    let rec
    try { rec = JSON.parse(line) } catch { continue }
    const msg = rec?.message || rec
    const u = msg?.usage
    if (!u || typeof u !== 'object' || msg?.role !== 'assistant') continue
    const id = rec.id || `${rec.timestamp || ''}:${u.input || 0}:${u.output || 0}:${u.cacheRead || 0}`
    if (seen.has(`pi:${id}`)) continue
    seen.add(`pi:${id}`)
    const inputTokens = num(u.input)
    const cacheReadTokens = num(u.cacheRead)
    const cacheWriteTokens = num(u.cacheWrite)
    const outputTokens = num(u.output)
    const reasoningTokens = num(u.reasoning)
    const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens
    const date = dateKeyFromIso(rec.timestamp || msg.timestamp)
    if (!date || totalTokens <= 0) continue
    rows.push({ date, engine: 'pi', inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens, source: 'local-log' })
  }
  return rows
}

function parseCodeBuddyUsageLog(file, seen) {
  const rows = []
  let content
  try {
    const stat = fs.statSync(file)
    if (stat.size > 32 * 1024 * 1024) return rows
    content = fs.readFileSync(file, 'utf8')
  } catch { return rows }
  for (const line of content.split(/\r?\n/)) {
    if (!line || !line.includes('"usage"')) continue
    let rec
    try { rec = JSON.parse(line) } catch { continue }
    const u = rec?.message?.usage || rec?.usage
    if (!u || typeof u !== 'object') continue
    const id = rec.message?.id || rec.id || rec.uuid
    if (id) {
      if (seen.has(`codebuddy:${id}`)) continue
      seen.add(`codebuddy:${id}`)
    }
    const inputTokens = num(u.input_tokens ?? u.inputTokens)
    const cacheReadTokens = num(u.cache_read_input_tokens ?? u.cacheReadInputTokens ?? u.cache_read_tokens)
    const cacheWriteTokens = num(u.cache_creation_input_tokens ?? u.cacheCreationInputTokens ?? u.cache_write_tokens)
    const outputTokens = num(u.output_tokens ?? u.outputTokens)
    const reasoningTokens = num(u.thinking_tokens ?? u.reasoning_tokens ?? u.output_tokens_details?.thinking_tokens)
    const totalTokens = num(u.total_tokens ?? u.totalTokens) || (inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens)
    const date = dateKeyFromIso(rec.timestamp || rec.createdAt)
    if (!date || totalTokens <= 0) continue
    rows.push({ date, engine: 'codebuddy', inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens, source: 'local-log' })
  }
  return rows
}

function parseDshUsageLedgerFile(file, seen) {
  const rows = []
  let parsed
  try {
    const stat = fs.statSync(file)
    if (stat.size > 32 * 1024 * 1024) return rows
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch { return rows }
  const sessions = Array.isArray(parsed?.sessions) ? parsed.sessions : []
  for (const sess of sessions) {
    const sid = String(sess?.id || '')
    const byDay = sess?.fold?.byDay
    if (!byDay || typeof byDay !== 'object') continue
    for (const [date, v] of Object.entries(byDay)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !v || typeof v !== 'object') continue
      const key = `dsh:${sid}:${date}`
      if (sid) {
        if (seen.has(key)) continue
        seen.add(key)
      }
      const cacheReadTokens = num(v.cacheHit)
      const rawInput = num(v.input)
      const cacheMiss = v.cacheMiss !== undefined ? num(v.cacheMiss) : Math.max(0, rawInput - cacheReadTokens)
      const inputTokens = cacheMiss
      const outputTokens = num(v.output)
      const reasoningTokens = num(v.reasoning)
      const totalTokens = inputTokens + cacheReadTokens + outputTokens
      if (totalTokens <= 0) continue
      const count = Math.max(1, num(v.calls))
      rows.push({ date, engine: 'dsh', inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens: 0, reasoningTokens, totalTokens, count, source: 'local-log' })
    }
  }
  return rows
}

function parseOpenCodeDb(dbPath, seen) {
  const rows = []
  if (!DatabaseSyncClass || !fs.existsSync(dbPath)) return rows
  let db
  try {
    db = new DatabaseSyncClass(dbPath, { readOnly: true })
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name))
    const handleRow = (id, timeCreated, rawData) => {
      if (!rawData || !rawData.includes('tokens')) return
      if (id && seen.has(`opencode:${id}`)) return
      let d
      try { d = JSON.parse(rawData) } catch { return }
      const role = d?.role || d?.type
      if (role && role !== 'assistant') return
      const t = d?.tokens
      if (!t || typeof t !== 'object') return
      const inputTokens = num(t.input)
      const outputTokens = num(t.output)
      const reasoningTokens = num(t.reasoning)
      const cacheReadTokens = num(t.cache?.read)
      const cacheWriteTokens = num(t.cache?.write)
      const totalTokens = num(t.total) || (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens)
      const ts = timeCreated || d?.time?.created
      const date = dateKeyFromIso(ts)
      if (!date || totalTokens <= 0) return
      if (id) seen.add(`opencode:${id}`)
      rows.push({ date, engine: 'opencode', inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens, source: 'local-log' })
    }
    if (tables.has('session_message')) {
      for (const r of db.prepare('SELECT id, time_created, type, data FROM session_message').all()) {
        if (r.type && r.type !== 'assistant') continue
        handleRow(r.id, r.time_created, r.data)
      }
    }
    if (tables.has('message')) {
      for (const r of db.prepare('SELECT id, time_created, data FROM message').all()) {
        handleRow(r.id, r.time_created, r.data)
      }
    }
  } catch {
  } finally {
    try { db?.close() } catch {}
  }
  return rows
}

/**
 * Append-only local token ledger + read-only backfill from existing CLI logs.
 * Zero network activity: everything stays strictly on local disk.
 */
export class UsageLedger {
  constructor({ root, homeDir = os.homedir(), scanTtlMs = 60 * 1000 } = {}) {
    this.root = root
    this.homeDir = homeDir
    this.file = path.join(ensureDir(root), 'usage-ledger.jsonl')
    this.scanTtlMs = scanTtlMs
    this._cachedBackfill = []
    this._lastScan = 0
  }

  record(entry) {
    if (!entry || !entry.usage) return
    const engine = String(entry.engine || 'unknown')
    if (!engine || engine === 'team') return
    const u = entry.usage
    const inputTokens = num(u.inputTokens)
    const outputTokens = num(u.outputTokens)
    const cacheReadTokens = num(u.cacheReadTokens)
    const cacheWriteTokens = num(u.cacheWriteTokens)
    const reasoningTokens = num(u.reasoningTokens)
    const totalTokens = num(u.totalTokens) || (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens)
    if (totalTokens <= 0) return
    const ts = entry.ts || new Date().toISOString()
    const date = dateKeyFromIso(ts)
    if (!date) return
    const row = {
      ts,
      date,
      engine,
      model: String(entry.model || ''),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      totalTokens,
      source: 'omnia',
    }
    try {
      fs.appendFileSync(this.file, `${JSON.stringify(row)}\n`, 'utf8')
    } catch {}
  }

  _readLedger() {
    const rows = []
    let content
    try { content = fs.readFileSync(this.file, 'utf8') } catch { return rows }
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const rec = JSON.parse(line)
        if (rec?.date && rec?.engine && num(rec.totalTokens) > 0) rows.push(rec)
      } catch {}
    }
    return rows
  }

  _scanBackfill(force = false) {
    if (!force && this._lastScan && Date.now() - this._lastScan < this.scanTtlMs) {
      return this._cachedBackfill
    }
    const seen = new Set()
    const rows = []
    const claudeDir = process.env.CLAUDE_CONFIG_DIR
      ? path.join(process.env.CLAUDE_CONFIG_DIR, 'projects')
      : path.join(this.homeDir, '.claude', 'projects')
    for (const file of walkJsonl(claudeDir, 3, 250)) rows.push(...parseClaudeUsageLog(file, seen))

    const codexDir = process.env.CODEX_HOME
      ? path.join(process.env.CODEX_HOME, 'sessions')
      : path.join(this.homeDir, '.codex', 'sessions')
    for (const file of walkJsonl(codexDir, 5, 250)) rows.push(...parseCodexUsageLog(file, seen))

    const piDirs = [
      path.join(this.root, 'native', 'pi', 'sessions'),
      path.join(this.homeDir, '.pi', 'agent', 'sessions'),
    ]
    for (const dir of piDirs) {
      for (const file of walkJsonl(dir, 4, 200)) rows.push(...parsePiUsageLog(file, seen))
    }

    const dshLedgerPath = process.env.DSH_HOME
      ? path.join(process.env.DSH_HOME, '.dsh-usage-ledger.json')
      : path.join(this.homeDir, '.dsh', '.dsh-usage-ledger.json')
    rows.push(...parseDshUsageLedgerFile(dshLedgerPath, seen))

    const openCodeDbPath = path.join(this.homeDir, '.local', 'share', 'opencode', 'opencode.db')
    rows.push(...parseOpenCodeDb(openCodeDbPath, seen))

    const codeBuddyDir = path.join(this.homeDir, '.codebuddy', 'projects')
    for (const file of walkJsonl(codeBuddyDir, 4, 200)) rows.push(...parseCodeBuddyUsageLog(file, seen))

    this._cachedBackfill = rows
    this._lastScan = Date.now()
    return rows
  }

  summary({ days = 365, forceScan = false } = {}) {
    const ledgerRows = this._readLedger()
    const backfillRows = this._scanBackfill(forceScan)
    const backfilledEngineDates = new Set(backfillRows.map((r) => `${r.engine}:${r.date}`))
    // Exclude legacy pseudo-engine 'team' rows (they were actually lead-engine turns)
    // and avoid double-counting engines/dates already covered by native local CLI logs.
    const effectiveLedgerRows = ledgerRows.filter((r) => r.engine !== 'team' && !backfilledEngineDates.has(`${r.engine}:${r.date}`))
    const allRows = [...backfillRows, ...effectiveLedgerRows]

    const today = new Date()
    today.setHours(0, 0, 0, 0)
    const start = new Date(today)
    start.setDate(start.getDate() - (days - 1))

    const dayMap = new Map()
    const cursor = new Date(start)
    while (cursor <= today) {
      const key = dateKeyFromIso(cursor.toISOString())
      dayMap.set(key, { date: key, total: 0, turns: 0, byEngine: {} })
      cursor.setDate(cursor.getDate() + 1)
    }

    const engineMap = new Map()
    let grandTotal = 0
    let totalCacheRead = 0
    let totalInputPool = 0
    let totalTurns = 0

    for (const row of allRows) {
      const t = num(row.totalTokens)
      if (t <= 0) continue
      const eng = row.engine || 'unknown'
      const calls = Math.max(1, num(row.count))
      const bucket = dayMap.get(row.date)
      if (bucket) {
        bucket.total += t
        bucket.turns += calls
        bucket.byEngine[eng] = (bucket.byEngine[eng] || 0) + t
        grandTotal += t
        totalTurns += calls
        totalCacheRead += num(row.cacheReadTokens)
        totalInputPool += num(row.inputTokens) + num(row.cacheReadTokens) + num(row.cacheWriteTokens)

        const e = engineMap.get(eng) || {
          engine: eng,
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          turns: 0,
        }
        e.totalTokens += t
        e.inputTokens += num(row.inputTokens)
        e.outputTokens += num(row.outputTokens)
        e.cacheReadTokens += num(row.cacheReadTokens)
        e.cacheWriteTokens += num(row.cacheWriteTokens)
        e.reasoningTokens += num(row.reasoningTokens)
        e.turns += calls
        engineMap.set(eng, e)
      }
    }

    const byEngine = [...engineMap.values()]
      .map((item) => {
        const inputPool = item.inputTokens + item.cacheReadTokens + item.cacheWriteTokens
        return {
          ...item,
          share: grandTotal > 0 ? item.totalTokens / grandTotal : 0,
          cacheHitRate: inputPool > 0 ? item.cacheReadTokens / inputPool : 0,
        }
      })
      .sort((a, b) => b.totalTokens - a.totalTokens)

    return {
      rangeDays: days,
      grandTotal,
      totalTurns,
      cacheHitRate: totalInputPool > 0 ? totalCacheRead / totalInputPool : 0,
      sources: { omniaTurns: effectiveLedgerRows.length, localLogTurns: backfillRows.length },
      days: [...dayMap.values()],
      byEngine,
      generatedAt: new Date().toISOString(),
    }
  }
}
