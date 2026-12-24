import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { AGENT_BY_PROVIDER, AGENT_IDS, AGENT_META } from './registry.mjs'
import { runEngine, leadSystemPrompt } from './runner.mjs'
import { ensureDir, newId, nowIso, clip, writeJsonAtomic, isObject } from './store.mjs'

const execFileAsync = promisify(execFile)
const TERMINAL = new Set(['done', 'error', 'cancelled'])
const MAX_MEMBERS = 8

function inferEngineFromLabel(raw) {
  const value = String(raw || '').trim().toLowerCase().replace(/\s+\d+$/, '')
  if (!value) return null
  if (value === 'dsh' || value === 'deepseek' || value === 'deepseek harness') return 'dsh'
  if (value === 'claude' || value === 'claude code') return 'claude'
  for (const id of AGENT_IDS) {
    const meta = AGENT_META[id]
    const name = String(meta?.name || '').trim().toLowerCase()
    if (value === id || (name && value === name)) return id
  }
  return null
}

export function sanitizeWorkerName(rawName, engine, fallback = '成员') {
  const trimmed = String(rawName || '').trim().slice(0, 40)
  const label = AGENT_META[engine]?.name || (engine === 'claude' ? 'Claude' : engine === 'dsh' ? 'DSH' : engine) || fallback
  if (!trimmed) return label
  const inferred = inferEngineFromLabel(trimmed)
  if (inferred && inferred !== engine) return label
  return trimmed
}

function textOut(data) {
  return typeof data === 'string' ? data : JSON.stringify(data, null, 2)
}

function safeName(name, fallback = 'worker') {
  const value = String(name || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28)
  return /^[a-z]/.test(value) ? value : fallback
}

async function git(args, cwd) {
  const { stdout, stderr } = await execFileAsync('git', args, { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
  return { stdout: stdout.trim(), stderr: stderr.trim() }
}

export function parseDshModelId(value) {
  let raw = String(value || '')
  if (raw.startsWith('dsh::')) raw = raw.slice(5)
  const index = raw.indexOf('::')
  if (index < 0) return { provider: raw, model: raw }
  return { provider: raw.slice(0, index), model: raw.slice(index + 2) }
}

export class TeamKernel {
  constructor({ root, store, registry, hostCtx, packageRoot, getOrigin }) {
    this.root = root
    this.store = store
    this.registry = registry
    this.ctx = hostCtx
    this.packageRoot = packageRoot
    this.getOrigin = getOrigin
    this.capabilities = new Map()
    this.runByAgentId = new Map()
    this.controllers = new Map()
    this.activations = new Map()
    this.waiters = new Map()
    this.draining = false
  }

  get data() { return this.store.data }

  normalizeTeam(input) {
    if (!isObject(input)) throw new Error('团队配置格式错误')
    const name = String(input.name || '').trim()
    if (!name) throw new Error('团队需要名称')
    const lead = input.lead || {}
    if (!AGENT_IDS.includes(lead.engine)) throw new Error('领队引擎无效')
    if (!String(lead.model || '').trim()) throw new Error('请为领队选择模型')
    const rawMembers = Array.isArray(input.members) ? input.members : []
    if (rawMembers.length > MAX_MEMBERS) throw new Error(`团队成员最多 ${MAX_MEMBERS} 个`)
    const usedNames = new Set()
    const members = rawMembers.map((m, index) => {
      if (!AGENT_IDS.includes(m.engine)) throw new Error(`成员 ${index + 1} 的引擎无效`)
      if (!String(m.model || '').trim()) throw new Error(`请为成员 ${index + 1} 选择模型`)
      const mode = m.mode === 'write' ? 'write' : 'read'
      const role = typeof m.role === 'string' && m.role.trim() ? m.role.trim().slice(0, 80) : ''
      const customRole = typeof m.customRole === 'string' && m.customRole.trim() ? m.customRole.trim().slice(0, 200) : ''
      const rawName = String(m.name || `成员 ${index + 1}`).trim().slice(0, 40) || `成员 ${index + 1}`
      const inferred = inferEngineFromLabel(rawName)
      const sanitized = Boolean(inferred && inferred !== m.engine)
      let memberName = sanitized ? sanitizeWorkerName(rawName, m.engine, `成员 ${index + 1}`) : rawName
      // Auto-deduplicate when sanitization produces or hits an engine-name collision.
      if ((sanitized || inferred === m.engine) && usedNames.has(memberName.toLowerCase())) {
        let suffix = 2
        while (usedNames.has(`${memberName} ${suffix}`.toLowerCase())) suffix += 1
        memberName = `${memberName} ${suffix}`
      }
      usedNames.add(memberName.toLowerCase())
      return {
        id: typeof m.id === 'string' && m.id.startsWith('m-') ? m.id : newId('m'),
        name: memberName,
        engine: m.engine,
        model: String(m.model).trim(),
        thinking: String(m.thinking || 'off'),
        mode,
        prompt: String(m.prompt || '').trim().slice(0, 4000),
        ...(role ? { role } : {}),
        ...(customRole ? { customRole } : {}),
      }
    })
    const names = new Set()
    for (const m of members) {
      if (names.has(m.name.toLowerCase())) throw new Error(`成员名称重复：${m.name}`)
      names.add(m.name.toLowerCase())
    }
    const leadRole = typeof lead.leadRole === 'string' && lead.leadRole.trim() ? lead.leadRole.trim().slice(0, 80) : ''
    const customLeadRole = typeof lead.customLeadRole === 'string' && lead.customLeadRole.trim() ? lead.customLeadRole.trim().slice(0, 200) : ''
    return {
      id: typeof input.id === 'string' && input.id.startsWith('t-') ? input.id : newId('t'),
      name: name.slice(0, 60),
      lead: {
        engine: lead.engine,
        model: String(lead.model).trim(),
        thinking: String(lead.thinking || 'off'),
        prompt: String(lead.prompt || '').trim().slice(0, 4000),
        ...(leadRole ? { leadRole } : {}),
        ...(customLeadRole ? { customLeadRole } : {}),
      },
      members,
      maxParallel: Math.max(1, Math.min(8, Number(input.maxParallel) || 4)),
      createdAt: input.createdAt || nowIso(),
      updatedAt: nowIso(),
    }
  }

  saveTeam(input) {
    const team = this.normalizeTeam(input)
    const index = this.data.teams.findIndex((t) => t.id === team.id)
    if (index >= 0) {
      team.createdAt = this.data.teams[index].createdAt
      this.data.teams[index] = team
    } else {
      this.data.teams.push(team)
    }
    this.store.saveNow()
    return team
  }

  deleteTeam(id) {
    this.data.teams = this.data.teams.filter((t) => t.id !== id)
    if (this.data.teamPlanStates && typeof this.data.teamPlanStates === 'object') {
      const suffix = `::omnia-team::${id}`
      for (const key of Object.keys(this.data.teamPlanStates)) {
        if (key.endsWith(suffix) || this.data.teamPlanStates[key]?.teamId === id) {
          delete this.data.teamPlanStates[key]
        }
      }
    }
    if (this.data.dshTeamBindings && typeof this.data.dshTeamBindings === 'object') {
      for (const [sid, binding] of Object.entries(this.data.dshTeamBindings)) {
        if (binding?.teamId === id) delete this.data.dshTeamBindings[sid]
      }
    }
    this.store.saveNow()
  }

  createRun(team, dshSessionId, cwd, { planningOnly = false } = {}) {
    const runId = newId('run')
    const token = crypto.randomBytes(24).toString('hex')
    const run = {
      id: runId,
      teamId: team.id,
      teamName: team.name,
      team: structuredClone(team),
      dshSessionId,
      cwd,
      planningOnly: Boolean(planningOnly),
      status: 'running',
      createdAt: nowIso(),
      endedAt: null,
      error: null,
      leadOutput: '',
    }
    this.data.runs.unshift(run)
    this.data.runs = this.data.runs.slice(0, 80)
    this.capabilities.set(runId, { token, cwd, teamId: team.id })
    this.store.saveNow()
    return { run, token }
  }

  tokenValid(token) {
    if (!token) return null
    for (const [runId, cap] of this.capabilities) {
      if (cap.token === token && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(cap.token))) return runId
    }
    return null
  }

  bridgeEnv(runId) {
    const cap = this.capabilities.get(runId)
    const origin = this.getOrigin()
    return {
      OMNIA_INTERNAL_URL: `${origin}/api/omnia-internal`,
      OMNIA_INTERNAL_TOKEN: cap?.token || '',
      OMNIA_RUN_ID: runId,
    }
  }

  mcpServerPath() {
    return path.join(this.packageRoot, 'mcp', 'omnia-server.mjs')
  }

  piExtensionPath() {
    return path.join(this.packageRoot, 'assets', 'pi-omnia-extension.ts')
  }

  createClaudeMcpConfig(runId) {
    const dir = ensureDir(path.join(this.root, 'runs', runId))
    const file = path.join(dir, 'claude-mcp.json')
    writeJsonAtomic(file, {
      mcpServers: {
        omnia: {
          command: process.execPath,
          args: [this.mcpServerPath()],
          env: this.bridgeEnv(runId),
        },
      },
    })
    return file
  }

  findRun(runId) {
    return this.data.runs.find((r) => r.id === runId)
  }

  findTask(taskId) {
    return this.data.tasks.find((t) => t.id === taskId)
  }

  runTasks(runId) {
    return this.data.tasks.filter((t) => t.runId === runId)
  }

  summaryTask(task) {
    return {
      taskId: task.id,
      worker: task.workerName,
      engine: task.engine,
      model: task.model,
      mode: task.mode,
      status: task.status,
      result: clip(task.result || '', 6000),
      error: task.error || null,
      changedFiles: task.changedFiles || [],
      mergeStatus: task.mergeStatus || 'none',
    }
  }

  toolTeamList(runId) {
    const run = this.findRun(runId)
    if (!run) throw new Error('团队运行不存在')
    const data = {
      runId,
      team: run.teamName,
      lead: { engine: run.team.lead.engine, model: run.team.lead.model },
      workers: run.team.members.map((m) => ({ id: m.id, name: m.name, engine: m.engine, model: m.model, mode: m.mode, role: m.prompt || undefined })),
      note: 'Use worker id or name with omnia_dispatch. Read workers share cwd; write workers run in isolated Git worktrees.',
    }
    return { data, text: textOut(data) }
  }

  dispatch(runId, { worker, task, mode }) {
    const run = this.findRun(runId)
    if (!run) throw new Error('团队运行不存在')
    const brief = String(task || '').trim()
    if (!brief) throw new Error('任务说明为空')
    const query = String(worker || '').trim().toLowerCase()
    const member = run.team.members.find((m) => m.id.toLowerCase() === query || m.name.toLowerCase() === query)
    if (!member) throw new Error(`找不到成员：${worker}。可用成员：${run.team.members.map((m) => `${m.id}/${m.name}`).join('、') || '无'}`)
    const wantedMode = mode === 'write' ? 'write' : mode === 'read' ? 'read' : member.mode
    if (wantedMode === 'write' && member.mode !== 'write') throw new Error(`成员 ${member.name} 被配置为只读，不能执行写任务`)
    const item = {
      id: newId('task'),
      runId,
      dshSessionId: run.dshSessionId,
      cwd: run.cwd,
      workerId: member.id,
      workerName: member.name,
      engine: member.engine,
      model: member.model,
      thinking: member.thinking,
      mode: wantedMode,
      brief: clip(brief, 60000),
      prompt: member.prompt || '',
      status: 'queued',
      createdAt: nowIso(),
      startedAt: null,
      endedAt: null,
      result: '',
      error: null,
      nativeSessionId: null,
      worktree: null,
      branch: null,
      baseCommit: null,
      repoRoot: null,
      commit: null,
      diff: '',
      changedFiles: [],
      mergeStatus: 'none',
      mergedAt: null,
      pendingMessages: [],
      turns: 0,
    }
    this.data.tasks.push(item)
    this.data.messages.push({ id: newId('msg'), runId, from: 'lead', to: member.name, text: clip(brief, 4000), time: nowIso(), kind: 'dispatch' })
    this.store.saveNow()
    this.drain()
    return { taskId: item.id, worker: member.name, mode: wantedMode, status: item.status }
  }

  async waitTasks(runId, taskIds, timeoutMs = 300000) {
    const deadline = Date.now() + Math.max(1000, Math.min(timeoutMs, 1800000))
    while (Date.now() < deadline) {
      const tasks = this.runTasks(runId).filter((t) => !taskIds?.length || taskIds.includes(t.id))
      if (tasks.length && tasks.every((t) => TERMINAL.has(t.status))) return tasks
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    return this.runTasks(runId).filter((t) => !taskIds?.length || taskIds.includes(t.id))
  }

  async toolStatus(runId, args = {}) {
    const waitMs = Math.max(1000, Math.min(1800000, Number(args.timeoutSeconds || 300) * 1000))
    let tasks = this.runTasks(runId)
    if (args.taskId) tasks = tasks.filter((t) => t.id === args.taskId)
    if (args.wait) tasks = await this.waitTasks(runId, tasks.map((t) => t.id), waitMs)
    const data = { tasks: tasks.map((t) => this.summaryTask(t)) }
    return { data, text: textOut(data) }
  }

  async toolWait(runId, args = {}) {
    const waitMs = Math.max(1000, Math.min(1800000, Number(args.timeoutSeconds || 300) * 1000))
    const tasks = await this.waitTasks(runId, null, waitMs)
    const pending = tasks.filter((t) => !TERMINAL.has(t.status)).map((t) => t.id)
    const data = { pending, tasks: tasks.map((t) => this.summaryTask(t)) }
    return { data, text: textOut(data) }
  }

  toolMessage(runId, args = {}) {
    const task = this.findTask(args.taskId)
    if (!task || task.runId !== runId) throw new Error('任务不存在')
    const message = String(args.message || '').trim()
    if (!message) throw new Error('补充指令为空')
    this.data.messages.push({ id: newId('msg'), runId, from: 'lead', to: task.workerName, text: clip(message, 4000), time: nowIso(), kind: 'followup', taskId: task.id })
    if (TERMINAL.has(task.status)) {
      if (task.mergeStatus === 'merged' || task.mergeStatus === 'discarded') throw new Error('该写任务已经定案，新建任务继续修改更安全')
      task.pendingMessages.push(message)
      task.status = 'queued'
      task.error = null
      this.store.saveNow()
      this.drain()
    } else {
      task.pendingMessages.push(message)
      this.store.saveNow()
    }
    return { data: { taskId: task.id, queued: true }, text: `已为该成员排入后续指令（${task.id}）。若正在执行，会在本轮原生回复结束后继续。` }
  }

  cancelTask(taskId) {
    const task = this.findTask(taskId)
    if (!task) throw new Error('任务不存在')
    if (TERMINAL.has(task.status)) return task
    task.cancelRequested = true
    try { this.controllers.get(taskId)?.abort() } catch {}
    const activation = this.activations.get(taskId)
    if (activation) void activation.dispose().catch(() => {})
    if (task.status === 'queued') {
      task.status = 'cancelled'
      task.endedAt = nowIso()
      this.store.saveNow()
    }
    return task
  }

  toolCancel(runId, args = {}) {
    const task = this.findTask(args.taskId)
    if (!task || task.runId !== runId) throw new Error('任务不存在')
    const value = this.cancelTask(task.id)
    return { data: { taskId: task.id, status: value.status }, text: `已取消 ${task.id}` }
  }

  async handleTool(runId, tool, args) {
    if (tool === 'omnia_dispatch') {
      const run = this.findRun(runId)
      if (run?.planningOnly) {
        throw new Error('PLAN_NOT_CONFIRMED: The user has not yet confirmed the team division of labor. Do NOT call omnia_dispatch in this turn. Ask the user the 3 setup questions (1. lead role, 2. confirm/add/remove sub-agents, 3. each sub-agent role or let you decide) and wait for their reply.')
      }
      const data = this.dispatch(runId, args || {})
      return { data, text: textOut(data) }
    }
    if (tool === 'omnia_task_status') return this.toolStatus(runId, args || {})
    if (tool === 'omnia_wait') return this.toolWait(runId, args || {})
    if (tool === 'omnia_team_list') return this.toolTeamList(runId)
    if (tool === 'omnia_message') return this.toolMessage(runId, args || {})
    if (tool === 'omnia_cancel') return this.toolCancel(runId, args || {})
    throw new Error(`未知 Omnia 工具：${tool}`)
  }

  toolMessageNative(runId, args) { return this.toolMessage(runId, args) }

  runByAgent(agent) {
    if (!agent?.id) return null
    const existing = this.runByAgentId.get(agent.id)
    if (existing) return existing
    const direct = this.capabilities.get(agent.id)
    if (direct) return agent.id
    const binding = this.data.dshTeamBindings?.[agent.id]
    if (!binding?.teamId) return null
    const team = this.data.teams.find((t) => t.id === binding.teamId)
    if (!team) return null
    let run = this.data.runs.find((r) => r.dshSessionId === agent.id && r.teamId === team.id && r.status === 'running')
    if (!run) {
      run = this.createRun(team, agent.id, binding.cwd || process.cwd()).run
    }
    this.runByAgentId.set(agent.id, run.id)
    return run.id
  }

  drain() {
    if (this.draining) return
    this.draining = true
    queueMicrotask(async () => {
      try {
        while (true) {
          const queued = this.data.tasks.filter((t) => t.status === 'queued').sort((a, b) => a.createdAt.localeCompare(b.createdAt))
          let started = false
          for (const task of queued) {
            if (task.cancelRequested) {
              task.status = 'cancelled'; task.endedAt = nowIso(); this.store.saveNow(); continue
            }
            const run = this.findRun(task.runId)
            if (!run) { task.status = 'error'; task.error = '团队运行不存在'; continue }
            const active = this.data.tasks.filter((t) => t.runId === run.id && t.status === 'running').length
            if (active >= (run.team.maxParallel || 4)) continue
            task.status = 'running'
            task.startedAt = task.startedAt || nowIso()
            task.endedAt = null
            this.store.saveNow()
            started = true
            void this.executeTask(task).catch((error) => {
              task.status = task.cancelRequested ? 'cancelled' : 'error'
              task.error = clip(error.message || String(error), 8000)
              task.endedAt = nowIso()
              this.store.saveNow()
            })
          }
          if (!started) break
        }
      } finally {
        this.draining = false
        while (true) {
          const hasCapacity = this.data.tasks.some((t) => {
            if (t.status !== 'queued') return false
            const run = this.findRun(t.runId)
            return run && this.data.tasks.filter((x) => x.runId === run.id && x.status === 'running').length < (run.team.maxParallel || 4)
          })
          if (!hasCapacity) break
          this.drain()
          break
        }
      }
    })
  }

  async captureBaseline(task) {
    const repo = await git(['rev-parse', '--show-toplevel'], task.cwd).catch(() => {
      throw new Error('写任务需要 Git 仓库。请先初始化仓库并至少创建一次提交。')
    })
    const repoRoot = repo.stdout
    let baseCommit = ''
    try { baseCommit = (await git(['rev-parse', 'HEAD'], repoRoot)).stdout }
    catch { throw new Error('写任务需要仓库至少有一次提交（HEAD）。') }
    const status = (await git(['status', '--porcelain', '--untracked-files=no'], repoRoot)).stdout
    let baselineCaptured = false
    if (status) {
      try {
        const stash = (await git(['stash', 'create', 'omnia baseline'], repoRoot)).stdout
        if (stash) { baseCommit = stash; baselineCaptured = true }
      } catch {}
    }
    const wtRoot = ensureDir(path.join(this.root, 'worktrees'))
    const worktree = path.join(wtRoot, task.id)
    const branch = `omnia/${task.id}`
    await git(['worktree', 'add', '-b', branch, worktree, baseCommit], repoRoot)
    task.repoRoot = repoRoot
    task.baseCommit = baseCommit
    task.worktree = worktree
    task.branch = branch
    task.baselineCaptured = baselineCaptured
    this.store.saveNow()
  }

  async finalizeWorktree(task) {
    if (!task.worktree) return
    await git(['add', '-A'], task.worktree)
    const changed = (await git(['status', '--porcelain'], task.worktree)).stdout
    if (changed) {
      await git(['-c', 'user.name=Omnia', '-c', 'user.email=omnia@local', 'commit', '--no-verify', '-m', `omnia: ${task.workerName} — ${task.brief.slice(0, 72).replace(/\s+/g, ' ')}`], task.worktree)
    }
    task.changedFiles = (await git(['diff', '--name-only', task.baseCommit, 'HEAD'], task.worktree)).stdout.split(/\r?\n/).filter(Boolean)
    task.diff = clip((await git(['diff', task.baseCommit, 'HEAD'], task.worktree)).stdout, 200000)
    task.commit = (await git(['rev-parse', 'HEAD'], task.worktree)).stdout
  }

  appendLog(taskId, text) {
    try {
      const file = path.join(ensureDir(path.join(this.root, 'logs')), `${taskId}.log`)
      fs.appendFileSync(file, text, 'utf8')
    } catch {}
  }

  async runDshWorker(task, prompt, resume) {
    const parent = this.ctx.agents?.get?.(task.dshSessionId)
    if (!parent) throw new Error('DSH 工人需要所属 DSH 会话仍处于活动状态')
    const parsed = parseDshModelId(task.model)
    const controller = new AbortController()
    this.controllers.set(task.id, controller)
    const activation = await this.ctx.subagents.startActivation({
      provider: 'spawn',
      label: `omnia-${safeName(task.workerName)}`,
      prompt: [{ type: 'text', text: prompt }],
      parent,
      cwd: task.cwd,
      signal: controller.signal,
      delivery: 'caller',
      agentOptions: {
        provider: parsed.provider,
        model: parsed.model,
        ...(task.thinking && task.thinking !== 'off' ? { reasoningEffort: task.thinking } : {}),
      },
    })
    this.activations.set(task.id, activation)
    task.nativeSessionId = activation.childId
    try {
      const result = await activation.result
      const text = (result.output || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
      if (result.stopReason !== 'completed') throw new Error(result.diagnostic || `DSH 工人结束：${result.stopReason}`)
      return { text, sessionId: activation.childId, usage: null }
    } finally {
      this.activations.delete(task.id)
      try { await activation.dispose() } catch {}
    }
  }

  async executeTask(task) {
    const controller = new AbortController()
    task.cancelRequested = false
    this.controllers.set(task.id, controller)
    try {
      if (task.mode === 'write') {
        if (!task.worktree) await this.captureBaseline(task)
        task.cwdRun = task.worktree
      } else {
        task.cwdRun = task.cwd
      }
      while (true) {
        const followup = task.pendingMessages.shift() || null
        const resume = Boolean(task.nativeSessionId) || task.turns > 0
        const brief = task.turns === 0 ? task.brief : (followup || 'Continue and report any remaining work succinctly.')
        const workerInstructions = [
          `You are ${task.workerName}, a worker agent in an Omnia team.`,
          task.prompt ? `Role: ${task.prompt}` : '',
          `Work only inside this ${task.mode === 'write' ? 'isolated Git worktree' : 'shared read-only project directory'}: ${task.cwdRun}`,
          task.mode === 'write' ? 'Implement the task fully, run relevant checks, and report exactly what changed. Your changes remain unmerged for review.' : 'This is a read-only task. Inspect and report; do not edit files or run commands that modify the workspace.',
          task.turns > 0 ? `Follow-up instruction from the lead/user:\n${brief}` : `Task from the lead:\n${brief}`,
          'Finish with a concise factual report: findings/result, checks run, changed files if any, and limitations.',
        ].filter(Boolean).join('\n')
        this.appendLog(task.id, `\n=== ${nowIso()} ${resume ? 'follow-up' : 'dispatch'} ===\n${workerInstructions}\n`)
        let result
        if (task.engine === 'dsh') {
          result = await this.runDshWorker(task, workerInstructions, resume)
          this.appendLog(task.id, `${result.text}\n`)
        } else {
          const spec = this.registry.descriptorFor(task.engine)
          if (!spec || !spec.command) throw new Error(`${task.engine} 当前不可用`)
          result = await runEngine({
            engine: task.engine,
            spec,
            prompt: workerInstructions,
            model: task.model,
            thinking: task.thinking,
            cwd: task.cwdRun,
            sessionDir: path.join(ensureDir(path.join(this.root, 'native', task.engine)), 'sessions'),
            sessionId: resume ? task.nativeSessionId : null,
            resume,
            mode: task.mode,
            signal: controller.signal,
            onDelta: (delta) => {
              task.result = clip((task.result || '') + delta, 100000)
              this.store.save()
            },
          })
          task.result = clip(result.text, 100000)
          task.nativeSessionId = result.sessionId
          task.usage = result.usage
          this.appendLog(task.id, `${result.text}\n`)
        }
        task.turns += 1
        task.result = clip(result.text, 100000)
        if (!task.pendingMessages.length) break
      }
      if (task.mode === 'write') await this.finalizeWorktree(task)
      task.status = 'done'
      task.endedAt = nowIso()
      this.store.saveNow()
    } catch (error) {
      task.error = clip(error.message || String(error), 8000)
      task.status = task.cancelRequested || error.code === 'ABORTED' ? 'cancelled' : 'error'
      task.endedAt = nowIso()
      this.appendLog(task.id, `\n!!! ${task.error}\n`)
      this.store.saveNow()
    } finally {
      this.controllers.delete(task.id)
      this.activations.delete(task.id)
      this.drain()
    }
  }

  async mergeTask(taskId) {
    const task = this.findTask(taskId)
    if (!task) throw new Error('任务不存在')
    if (task.mode !== 'write' || !task.worktree || !task.commit) throw new Error('该任务没有可合入的工作树提交')
    if (task.status !== 'done') throw new Error('只有已完成的写任务可以合入')
    if (task.mergeStatus === 'merged') return task
    if (task.mergeStatus === 'discarded') throw new Error('该任务已被丢弃')
    const clean = (await git(['status', '--porcelain', '--untracked-files=no'], task.repoRoot)).stdout
    if (clean) throw new Error('主工作区有未提交改动；请先提交或整理后再合入，Omnia 会保留任务分支。')
    if (task.commit === task.baseCommit) {
      task.mergeStatus = 'empty'
      this.store.saveNow()
      return task
    }
    try {
      await git(['merge', '--no-ff', '--no-edit', '-m', `omnia: merge ${task.id} (${task.workerName})`, task.branch], task.repoRoot)
      task.mergeStatus = 'merged'
      task.mergedAt = nowIso()
    } catch (error) {
      try { await git(['merge', '--abort'], task.repoRoot) } catch {}
      task.mergeStatus = 'conflict'
      task.mergeError = clip(error.message || String(error), 4000)
    }
    this.store.saveNow()
    return task
  }

  async discardTask(taskId) {
    const task = this.findTask(taskId)
    if (!task) throw new Error('任务不存在')
    if (task.mergeStatus === 'merged') throw new Error('已经合入的任务不能丢弃')
    if (task.status === 'running' || task.status === 'queued') this.cancelTask(taskId)
    if (task.worktree) {
      try { await git(['worktree', 'remove', '--force', task.worktree], task.repoRoot) } catch {}
    }
    if (task.branch && task.repoRoot) {
      try { await git(['branch', '-D', task.branch], task.repoRoot) } catch {}
    }
    task.mergeStatus = 'discarded'
    task.endedAt = task.endedAt || nowIso()
    this.store.saveNow()
    return task
  }

  async dispatchManual(args) {
    let run = args.runId ? this.findRun(args.runId) : this.data.runs.find((r) => r.status === 'running')
    if (!run) throw new Error('当前没有可追加任务的团队运行')
    return this.dispatch(run.id, args)
  }
}
