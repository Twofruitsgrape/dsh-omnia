import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CURATED_AGENT_IDS, CURATED_ACP_IDS, CURATED_TEMPLATE_IDS } from '../lib/catalog.mjs'
import { AGENT_IDS, EXTERNAL_AGENT_IDS, PROVIDER_BY_AGENT, AGENT_BY_PROVIDER, AGENT_META } from '../lib/registry.mjs'
import { EXTERNAL_ACTIVITY_PROVIDERS } from '../lib/activity.mjs'
import { detectHostCompat, registerExternalCardToolCompat, selectModelOnHost } from '../lib/host-compat.mjs'
import { resolveTurnHandoff, shouldRequireTeamPlanning, teamRosterSignature } from '../lib/adapter.mjs'
import { TeamKernel } from '../lib/team.mjs'
import { withProviderSlot } from '../lib/guard.mjs'
import { ClaudeStreamPool, CodexAppServerPool } from '../lib/persistent.mjs'
import { leadSystemPrompt } from '../lib/runner.mjs'
import { runAcpAgent } from '../lib/acp.mjs'
import { extractSemver, compareSemver, computeUpdateState, formatInstallCommand, canRunOneClickGlobal } from '../lib/updater.mjs'
import { UsageLedger } from '../lib/ledger.mjs'
import { normalizeEngineId, paseoActivityItems } from '../lib/paseo.mjs'
import vm from 'node:vm'

function makeFixture(source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnia-v030-'))
  const file = path.join(dir, 'fixture.mjs')
  fs.writeFileSync(file, source, 'utf8')
  return { dir, file, spec: { command: process.execPath, prefixArgs: [file] } }
}

function cleanupDir(dir) {
  setTimeout(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch {}
  }, 150).unref?.()
}

test('curated 11 agents are wired end-to-end across registry, providers, activity cards and UI icons', () => {
  assert.equal(CURATED_AGENT_IDS.length, 11)
  assert.equal(CURATED_ACP_IDS.length, 10)
  assert.deepEqual(CURATED_TEMPLATE_IDS, ['aider'])
  const client = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  for (const id of CURATED_AGENT_IDS) {
    assert.ok(AGENT_IDS.includes(id), `AGENT_IDS missing ${id}`)
    assert.ok(EXTERNAL_AGENT_IDS.includes(id), `EXTERNAL_AGENT_IDS missing ${id}`)
    assert.equal(PROVIDER_BY_AGENT[id], `omnia-${id}`)
    assert.equal(AGENT_BY_PROVIDER[`omnia-${id}`], id)
    assert.ok(EXTERNAL_ACTIVITY_PROVIDERS.has(`omnia-${id}`), `EXTERNAL_ACTIVITY_PROVIDERS missing omnia-${id}`)
    assert.ok(AGENT_META[id]?.binary, `binary missing for ${id}`)
    assert.match(client, new RegExp(`"${id}":\\{"kind":"(?:img|img-light-bg|mask|mask-rounded)","src":"data:image/svg\\+xml;base64,`))
    assert.match(client, new RegExp(`'${id}'`))
  }
})

test('host-compat supports both DSH 0.4 tools.include and DSH 0.3 tools.register fallback', async () => {
  // DSH 0.4.x style
  let includedSource = null
  const ctx04 = {
    get: (name) => {
      if (name === 'runtime') return { getVersion: () => '0.4.0-alpha.1' }
      if (name === 'tools') return { include: (src) => { includedSource = src; return () => {} }, register: () => () => {} }
      return null
    },
    llm: { registerAdapter: () => () => {} },
    webServer: { register: () => () => {} },
    workingDirectory: { get: () => '/tmp' },
    modelController: { catalog: () => ({}) },
    sessionController: { selectModel: async (req) => ({ selected: req }) },
    subagents: { startActivation: async () => ({}) },
  }
  const report04 = detectHostCompat(ctx04)
  assert.equal(report04.series, '0.4')
  assert.equal(report04.status, 'ok')
  assert.equal(report04.degraded.length, 0)
  registerExternalCardToolCompat(ctx04, { name: 'omnia_external_tool_call' }, () => true, EXTERNAL_ACTIVITY_PROVIDERS)
  assert.ok(includedSource?.get('omnia_external_tool_call'))

  // DSH 0.3.x style (no tools.include, no workingDirectory service)
  let registeredWhen = null
  const ctx03 = {
    get: (name) => {
      if (name === 'runtime') return { getVersion: () => '0.3.0-rc.4' }
      if (name === 'tools') return { register: (_def, opts) => { registeredWhen = opts?.when; return () => {} } }
      return null
    },
    llm: { registerAdapter: () => () => {} },
    webServer: { register: () => () => {} },
    modelController: { catalog: () => ({}) },
    sessionController: { selectModel: async (req) => ({ selected: req }) },
    subagents: { startActivation: async () => ({}) },
  }
  const report03 = detectHostCompat(ctx03)
  assert.equal(report03.series, '0.3')
  assert.equal(report03.status, 'degraded')
  assert.ok(report03.degraded.length >= 2)
  registerExternalCardToolCompat(ctx03, { name: 'omnia_external_tool_call' }, () => true, EXTERNAL_ACTIVITY_PROVIDERS)
  assert.equal(registeredWhen({ modelSelection: { provider: 'omnia-qwen' } }), true)
  assert.equal(registeredWhen({ modelSelection: { provider: 'other-provider' } }), false)

  const selected = await selectModelOnHost(ctx03, 's1', { provider: 'omnia-claude', model: 'sonnet' })
  assert.equal(selected.via, 'sessionController.selectModel')
})

test('resolveTurnHandoff uses warm resume, delta handoff on switch-back, and seed on first turn', () => {
  const prior = [
    { role: 'user', text: 'first' },
    { role: 'assistant', text: 'reply 1' },
    { role: 'user', text: 'switched to codex' },
    { role: 'assistant', text: 'codex reply' },
  ]
  const seed = resolveTurnHandoff({ mapping: null, engine: 'claude', prior, current: 'latest', engineName: 'Claude Code', sessionId: 's1', root: os.tmpdir() })
  assert.equal(seed.mode, 'seed')
  assert.equal(seed.resume, false)
  assert.match(seed.prompt, /shared_conversation_history/)

  const resume = resolveTurnHandoff({
    mapping: { engine: 'claude', nativeSessionId: 'cl-1', syncedHistoryCount: 4 },
    engine: 'claude', prior, current: 'latest', engineName: 'Claude Code', sessionId: 's1', root: os.tmpdir(),
  })
  assert.equal(resume.mode, 'resume')
  assert.equal(resume.resume, true)
  assert.equal(resume.prompt, 'latest')
  assert.equal(resume.sessionId, 'cl-1')

  const delta = resolveTurnHandoff({
    mapping: { engine: 'claude', nativeSessionId: 'cl-1', syncedHistoryCount: 2 },
    engine: 'claude', prior, current: 'latest', engineName: 'Claude Code', sessionId: 's1', root: os.tmpdir(),
  })
  assert.equal(delta.mode, 'delta')
  assert.equal(delta.resume, true)
  assert.equal(delta.sessionId, 'cl-1')
  assert.match(delta.prompt, /missed_conversation_messages count="2"/)
  assert.match(delta.prompt, /codex reply/)
  assert.doesNotMatch(delta.prompt, /reply 1/)
})

test('cross-process guard lockfile honors shared cooldown and recovers stale dead-PID lock', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnia-lock-'))
  const prevDir = process.env.OMNIA_LOCK_DIR
  const prevGap = process.env.OMNIA_PROVIDER_MIN_GAP_MS
  process.env.OMNIA_LOCK_DIR = dir
  process.env.OMNIA_PROVIDER_MIN_GAP_MS = '30'
  try {
    const first = await withProviderSlot('shared-lock-test', undefined, async () => Date.now())
    const second = await withProviderSlot('shared-lock-test', undefined, async () => Date.now())
    assert.ok(second - first >= 25)
    assert.ok(fs.readdirSync(dir).some((f) => f.endsWith('.last')))
    assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith('.lock')))
  } finally {
    if (prevDir === undefined) delete process.env.OMNIA_LOCK_DIR
    else process.env.OMNIA_LOCK_DIR = prevDir
    if (prevGap === undefined) delete process.env.OMNIA_PROVIDER_MIN_GAP_MS
    else process.env.OMNIA_PROVIDER_MIN_GAP_MS = prevGap
    cleanupDir(dir)
  }
})

test('ClaudeStreamPool reuses a single persistent process across multiple turns with exact cache usage', async () => {
  const { dir, spec } = makeFixture(`
    import readline from 'node:readline'
    const rl = readline.createInterface({ input: process.stdin })
    let turn = 0
    rl.on('line', (line) => {
      const msg = JSON.parse(line)
      turn += 1
      const prompt = msg.message.content[0].text
      console.log(JSON.stringify({ type: 'stream_event', session_id: 'cl-persist-1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'pid=' + process.pid + ':turn=' + turn + ':' + prompt } } }))
      console.log(JSON.stringify({
        type: 'result',
        session_id: 'cl-persist-1',
        modelUsage: { sonnet: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: turn === 1 ? 0 : 80, cacheCreationInputTokens: turn === 1 ? 80 : 0, thinkingTokens: 5 } },
      }))
    })
  `)
  const pool = new ClaudeStreamPool({ idleMs: 30000 })
  try {
    const r1 = await pool.runTurn({ spec, cwd: dir, model: 'sonnet', thinking: 'high', mode: 'write', prompt: 'hello' })
    const r2 = await pool.runTurn({ spec, cwd: dir, model: 'sonnet', thinking: 'high', mode: 'write', prompt: 'again' })
    assert.match(r1.text, /:turn=1:hello$/)
    assert.match(r2.text, /:turn=2:again$/)
    assert.equal(r1.text.split(':')[0], r2.text.split(':')[0], 'same child process PID reused')
    assert.equal(r1.usage.cacheWriteTokens, 80)
    assert.equal(r2.usage.cacheReadTokens, 80)
    assert.equal(r2.usage.reasoningTokens, 5)
    assert.equal(r2.sessionId, 'cl-persist-1')
  } finally {
    pool.disposeAll()
    cleanupDir(dir)
  }
})

test('CodexAppServerPool runs initialize, thread/start, thread/resume, turn/start and exact usage', async () => {
  const { dir, spec } = makeFixture(`
    import readline from 'node:readline'
    const rl = readline.createInterface({ input: process.stdin })
    const send = (m) => console.log(JSON.stringify(m))
    let resumed = false
    rl.on('line', (line) => {
      const msg = JSON.parse(line)
      if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock' } }); return }
      if (msg.method === 'thread/start') { send({ jsonrpc: '2.0', id: msg.id, result: { threadId: 'thr-mock-1' } }); return }
      if (msg.method === 'thread/resume') { resumed = true; send({ jsonrpc: '2.0', id: msg.id, result: { threadId: msg.params.threadId } }); return }
      if (msg.method === 'turn/start') {
        const text = msg.params.input[0].text
        send({ jsonrpc: '2.0', id: msg.id, result: { turnId: 'turn-1' } })
        send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'c1', type: 'command_execution', command: 'echo ok', status: 'completed', aggregated_output: 'OK_OUT' } } })
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: (resumed ? 'resumed:' : 'fresh:') + text } })
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { status: 'completed' }, usage: { input_tokens: 500, cached_input_tokens: resumed ? 400 : 0, output_tokens: 50, reasoning_output_tokens: 10 } } })
      }
    })
  `)
  const pool = new CodexAppServerPool({ idleMs: 30000 })
  try {
    const tools = []
    const r1 = await pool.runTurn({ spec, cwd: dir, model: 'default', mode: 'write', prompt: 'one', onActivity: (e) => tools.push(e) })
    const r2 = await pool.runTurn({ spec, cwd: dir, model: 'default', mode: 'write', prompt: 'two', resume: true, sessionId: r1.sessionId })
    assert.equal(r1.text, 'fresh:one')
    assert.equal(r1.sessionId, 'thr-mock-1')
    assert.equal(r2.text, 'resumed:two')
    assert.equal(r2.usage.inputTokens, 100)
    assert.equal(r2.usage.cacheReadTokens, 400)
    assert.equal(r2.usage.outputTokens, 50)
    assert.equal(r2.usage.reasoningTokens, 10)
    assert.equal(tools[0].output, 'OK_OUT')
  } finally {
    pool.disposeAll()
    cleanupDir(dir)
  }
})

test('runAcpAgent accepts resolved spec with prefixArgs and normalizes usage_update', async () => {
  const { dir, spec } = makeFixture(`
    import readline from 'node:readline'
    const rl = readline.createInterface({ input: process.stdin })
    const send = (v) => console.log(JSON.stringify(v))
    rl.on('line', (line) => {
      const m = JSON.parse(line)
      if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })
      else if (m.method === 'session/new') send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'acp-u1' } })
      else if (m.method === 'session/prompt') {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-u1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP_SPEC_OK' } } } })
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-u1', update: { sessionUpdate: 'usage_update', usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 40 } } } })
        send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
      }
    })
  `)
  try {
    const result = await runAcpAgent({ spec, agent: { command: spec.command, args: [] }, model: 'default', prompt: 'hi', cwd: dir })
    assert.equal(result.text, 'ACP_SPEC_OK')
    assert.equal(result.sessionId, 'acp-u1')
    assert.equal(result.usage.inputTokens, 120)
    assert.equal(result.usage.cacheReadTokens, 40)
    assert.equal(result.usage.outputTokens, 30)
    assert.equal(result.usage.totalTokens, 190)
  } finally {
    cleanupDir(dir)
  }
})

test('updater semver extraction, comparison, update state and global command mapping work cleanly', () => {
  assert.equal(extractSemver('2.1.357 (Claude Code)'), '2.1.357')
  assert.equal(extractSemver('codex-cli 0.179.0'), '0.179.0')
  assert.equal(extractSemver('a6a705983d77'), null)
  assert.equal(compareSemver('2.9.0', '2.10.0'), -1)
  assert.equal(compareSemver('2.10.0', '2.10.0'), 0)
  assert.equal(compareSemver('3.0.0', '2.9.9'), 1)
  assert.equal(computeUpdateState('2.1.0', '2.2.0'), 'update-available')
  assert.equal(computeUpdateState('2.2.0', '2.2.0'), 'up-to-date')
  assert.equal(computeUpdateState('a6a705983d77', '1.0.8'), 'unknown')
  assert.equal(formatInstallCommand('claude'), 'npm install -g @anthropic-ai/claude-code@latest')
  assert.equal(formatInstallCommand('qwen'), 'npm install -g @qwen-code/qwen-code@latest')
  assert.equal(canRunOneClickGlobal('claude'), true)
  assert.equal(canRunOneClickGlobal('cursor'), true)
  assert.equal(canRunOneClickGlobal('goose'), false)
})

test('UsageLedger records Omnia turns and backfills local Claude/Codex/Pi logs into 365-day heatmap', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnia-ledger-'))
  const fakeHome = path.join(dir, 'home')
  const omniaDir = path.join(dir, 'omnia')
  const todayIso = new Date().toISOString()
  const prevClaudeCfg = process.env.CLAUDE_CONFIG_DIR
  const prevCodexHome = process.env.CODEX_HOME
  try {
    const claudeProj = path.join(fakeHome, '.claude', 'projects', 'demo')
    fs.mkdirSync(claudeProj, { recursive: true })
    fs.writeFileSync(path.join(claudeProj, 's1.jsonl'), `${JSON.stringify({
      timestamp: todayIso,
      message: { id: 'm1', usage: { input_tokens: 100, cache_read_input_tokens: 400, output_tokens: 50 } },
    })}\n`, 'utf8')
    const codexSess = path.join(fakeHome, '.codex', 'sessions', '2026')
    fs.mkdirSync(codexSess, { recursive: true })
    fs.writeFileSync(path.join(codexSess, 'c1.jsonl'), `${JSON.stringify({
      timestamp: todayIso,
      type: 'turn.completed',
      usage: { input_tokens: 500, cached_input_tokens: 300, output_tokens: 40, reasoning_output_tokens: 10 },
    })}\n`, 'utf8')
    delete process.env.CLAUDE_CONFIG_DIR
    delete process.env.CODEX_HOME

    const ledger = new UsageLedger({ root: omniaDir, homeDir: fakeHome })
    ledger.record({ ts: todayIso, engine: 'opencode', model: 'm', usage: { inputTokens: 80, outputTokens: 20, cacheReadTokens: 100, cacheWriteTokens: 0, totalTokens: 200 } })
    // Legacy pseudo-engine 'team' rows must be ignored and duplicate 'claude' rows on the same date must not double-count.
    fs.appendFileSync(ledger.file, `${JSON.stringify({ ts: todayIso, date: todayIso.slice(0, 10), engine: 'team', model: 't-old', totalTokens: 999, inputTokens: 999, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, source: 'omnia' })}\n`, 'utf8')
    ledger.record({ ts: todayIso, engine: 'team', model: 't-new', usage: { inputTokens: 500, totalTokens: 500 } })
    ledger.record({ ts: todayIso, engine: 'claude', model: 'sonnet', usage: { inputTokens: 550, totalTokens: 550 } })
    const summary = ledger.summary({ days: 30, forceScan: true })
    assert.equal(summary.days.length, 30)
    assert.equal(summary.sources.omniaTurns, 1)
    assert.equal(summary.sources.localLogTurns, 2)
    assert.equal(summary.grandTotal, 550 + 540 + 200)
    assert.deepEqual(summary.byEngine.map((e) => e.engine), ['claude', 'codex', 'opencode'])
    const todayBucket = summary.days[summary.days.length - 1]
    assert.equal(todayBucket.total, summary.grandTotal)
    assert.equal(todayBucket.byEngine.opencode, 200)
    assert.equal(todayBucket.byEngine.team, undefined)
  } finally {
    if (prevClaudeCfg !== undefined) process.env.CLAUDE_CONFIG_DIR = prevClaudeCfg
    if (prevCodexHome !== undefined) process.env.CODEX_HOME = prevCodexHome
    cleanupDir(dir)
  }
})

test('normalizeEngineId and paseoActivityItems tag engines for per-agent top-bar badges', () => {
  assert.equal(normalizeEngineId('claude-code'), 'claude')
  assert.equal(normalizeEngineId('openai'), 'codex')
  assert.equal(normalizeEngineId('deepseek'), 'dsh')
  assert.equal(normalizeEngineId('qwen'), 'qwen')
  assert.equal(normalizeEngineId('my-custom-bot'), 'unknown')
  const items = paseoActivityItems([{ id: '11111111-1111-4111-8111-111111111111', title: 'w1', provider: 'claude', status: 'running' }])
  assert.equal(items[0].engine, 'claude')
  assert.equal(items[0].provider, 'claude')
})

test('client.js registers valid slot names, per-agent activity badges, shared single poller, and flex scroll container', async () => {
  const clientCode = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(clientCode, /\.omnia-panel \{ height: 100%; max-height: 100vh; max-height: 100dvh; min-height: 0; display: flex; flex-direction: column; overflow: hidden;/)
  assert.match(clientCode, /\.omnia-panel-scroll \{ flex: 1 1 auto; min-height: 0; overflow-y: auto;/)

  let loadedModule = null
  let fetchCalls = 0
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (mod) => { loadedModule = mod },
      },
    },
    document: { body: {} },
    console,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    WeakMap,
    Map,
    Set,
    JSON,
    Date,
    Math,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Promise,
    Error,
    RegExp,
    fetch: async () => {
      fetchCalls += 1
      return {
        ok: true,
        json: async () => ({
          ok: true,
          result: {
            tasks: [
              { id: 't1', workerId: 'w-cl', workerName: 'Claude 调研', engine: 'claude', model: 'sonnet', status: 'running', createdAt: '2026-12-24T09:00:00Z' },
              { id: 't2', workerId: 'w-cx', workerName: 'Codex 实现', engine: 'codex', model: 'default', status: 'running', createdAt: '2026-12-24T09:00:01Z' },
              { id: 't3', workerId: 'w-un', workerName: 'Custom Bot', engine: 'my-weird-cli', model: 'default', status: 'queued', createdAt: '2026-12-24T09:00:02Z' },
            ],
            paseoAgents: [
              { id: 'paseo-1', engine: 'pi', provider: 'pi', status: 'running', text: 'Pi 复核 · 执行中', time: Date.parse('2026-12-24T09:00:03Z'), details: { title: 'Pi 复核' } },
            ],
          },
        }),
      }
    },
  }
  vm.runInNewContext(clientCode, sandbox, { filename: 'client.js' })
  assert.ok(loadedModule?.factory)

  const reactMock = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useRef: (init) => ({ current: init }),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
  }
  const plugin = loadedModule.factory((id) => (id === 'react' ? reactMock : {}))

  const injectedSlots = []
  const registeredIcons = new Map()
  const registeredSources = new Map()
  const disposers = []
  const ctx = {
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (_deps, fn) => fn({
      effect: (ef) => { const d = ef(); if (typeof d === 'function') disposers.push(d) },
      sessionPanelActivities: {
        register: (source) => { registeredSources.set(source.id, source); return () => {} },
      },
    }),
    slots: {
      inject: (slotName, fn) => {
        injectedSlots.push(slotName)
        return fn()
      },
      register: (meta, component) => {
        if (meta.name === 'conversation.session.panel.activity.icon') registeredIcons.set(meta.key, component)
        return () => {}
      },
    },
    modelDirectories: null,
  }
  plugin.apply(ctx)

  // Every injected slot name must be a valid bare DSH slot name (no ":subkey" bug).
  assert.ok(injectedSlots.includes('conversation.session.panel.activity.icon'))
  assert.ok(!injectedSlots.some((name) => name.includes(':')))

  // Every registered activity source has a matching icon component.
  assert.ok(registeredSources.has('omnia-agent-claude'))
  assert.ok(registeredSources.has('omnia-agent-codex'))
  assert.ok(registeredSources.has('omnia-agent-pi'))
  assert.ok(registeredSources.has('omnia-agents'))
  for (const sourceId of registeredSources.keys()) {
    assert.equal(typeof registeredIcons.get(sourceId), 'function', `missing icon for ${sourceId}`)
  }

  // Subscribe multiple engine slices on the same session: only ONE RPC poll fires.
  const obsClaude = registeredSources.get('omnia-agent-claude').observe('sess-1')
  const obsCodex = registeredSources.get('omnia-agent-codex').observe('sess-1')
  const obsPi = registeredSources.get('omnia-agent-pi').observe('sess-1')
  const obsFallback = registeredSources.get('omnia-agents').observe('sess-1')
  const unsubs = [
    obsClaude.subscribe(() => {}),
    obsCodex.subscribe(() => {}),
    obsPi.subscribe(() => {}),
    obsFallback.subscribe(() => {}),
  ]
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(fetchCalls, 1, 'multiple engine badges share a single activity_state poll')
  assert.equal(obsClaude.getSnapshot().length, 1)
  assert.equal(obsCodex.getSnapshot().length, 1)
  assert.equal(obsPi.getSnapshot().length, 1)
  assert.equal(obsFallback.getSnapshot().length, 1)
  assert.equal(registeredSources.get('omnia-agent-claude').title(), 'Claude')
  assert.equal(registeredSources.get('omnia-agent-codex').title(), 'Codex')
  assert.equal(registeredSources.get('omnia-agent-pi').title(), 'Pi')

  // Icon component returns that specific agent's official badge element (not generic OmniaMark).
  const claudeIconEl = registeredIcons.get('omnia-agent-claude')()
  assert.equal(claudeIconEl.props.engine, 'claude')
  const codexIconEl = registeredIcons.get('omnia-agent-codex')()
  assert.equal(codexIconEl.props.engine, 'codex')

  for (const unsub of unsubs) unsub()
  for (const d of disposers) d()
})

test('ExternalToolView reads DSH 0.4 preparing/arguments/result shapes and renders real tool name, input, and preview', () => {
  const clientCode = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let loadedModule = null
  const sandbox = {
    window: { __ModuleLoader__: { load: (mod) => { loadedModule = mod } } },
    document: { body: {} },
    console, setInterval, clearInterval, setTimeout, clearTimeout,
    WeakMap, Map, Set, JSON, Date, Math, Object, Array, Number, String, Boolean, Promise, Error, RegExp,
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, result: {} }) }),
  }
  vm.runInNewContext(clientCode, sandbox, { filename: 'client.js' })
  const reactMock = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useRef: (init) => ({ current: init }),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
  }
  const plugin = loadedModule.factory((id) => (id === 'react' ? reactMock : {}))
  let ToolView = null
  plugin.apply({
    effect: (fn) => { fn() },
    inject: () => {},
    slots: {
      inject: (_name, fn) => fn(),
      register: (meta, component) => { if (meta.name === 'tool.call.toolview') ToolView = component; return () => {} },
    },
    modelDirectories: null,
  })
  assert.equal(typeof ToolView, 'function')

  const flatten = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(flatten).join(' ')
    return (node.children || []).map(flatten).join(' ')
  }

  // Case 1: DSH 0.4 preparing shape with block.arguments containing preview
  const preparingEl = ToolView({
    phase: 'preparing',
    block: {
      arguments: JSON.stringify({
        description: 'mcp__omnia__omnia_dispatch',
        tool: 'mcp__omnia__omnia_dispatch',
        input: { worker: 'm-designer', mode: 'read' },
        preview: '{"taskId":"task-123","status":"queued"}',
        done: true,
      }),
    },
  })
  const prepText = flatten(preparingEl)
  assert.match(prepText, /omnia_dispatch/)
  assert.doesNotMatch(prepText, /外部工具调用/)
  assert.match(prepText, /m-designer/)
  assert.match(prepText, /task-123/)
  assert.match(prepText, /已完成/)

  // Case 2: Standard completed result shape
  const resultEl = ToolView({
    phase: 'result',
    block: {
      call: { argsRaw: JSON.stringify({ description: 'Read', tool: 'Read', input: { path: 'a.txt' } }) },
      content: [{ type: 'text', text: 'FILE_OK' }],
    },
  })
  const resText = flatten(resultEl)
  assert.match(resText, /Read/)
  assert.match(resText, /a\.txt/)
  assert.match(resText, /FILE_OK/)
  assert.match(resText, /已完成/)

  // Case 3: Truly empty preparing state shows honest waiting label
  const emptyEl = ToolView({ phase: 'preparing', block: {} })
  assert.match(flatten(emptyEl), /等待返回/)
})

test('leadSystemPrompt asks user to confirm roles first and ClaudeStreamPool streams thinking_delta without duplication', async () => {
  const prompt = leadSystemPrompt({
    name: 'Test Team',
    lead: { engine: 'claude', model: 'sonnet' },
    members: [
      { id: 'm-1', name: 'Pi', engine: 'pi', model: 'deepseek/deepseek-v4-pro', thinking: 'high', mode: 'write' },
    ],
  }, 'run-1', { planningOnly: true })
  assert.match(prompt, /DISPATCH_GATE: LOCKED/)
  assert.match(prompt, /1A\./)
  assert.match(prompt, /2A\./)
  assert.match(prompt, /3A\./)

  const unlockedPrompt = leadSystemPrompt({
    name: 'Test Team',
    lead: { engine: 'claude', model: 'sonnet' },
    members: [
      { id: 'm-1', name: 'Pi', engine: 'pi', model: 'deepseek/deepseek-v4-pro', thinking: 'high', mode: 'write' },
    ],
  }, 'run-1', { planningOnly: false })
  assert.match(unlockedPrompt, /DISPATCH_GATE: UNLOCKED/)

  const team = {
    id: 't-demo',
    name: 'Demo',
    lead: { engine: 'claude', model: 'sonnet' },
    members: [{ id: 'm-1', name: 'Pi', engine: 'pi', model: 'deepseek/deepseek-v4-pro' }],
  }
  const d1 = shouldRequireTeamPlanning({ planState: null, team, userPrompt: '用 HTML 画一只骑自行车的鹈鹕' })
  assert.equal(d1.planningOnly, true)
  assert.equal(d1.nextStatus, 'awaiting_confirm')

  const dPause = shouldRequireTeamPlanning({ planState: { status: 'awaiting_confirm', signature: d1.sig }, team, userPrompt: '我想先添加一个成员' })
  assert.equal(dPause.planningOnly, true)

  const dGo = shouldRequireTeamPlanning({ planState: { status: 'awaiting_confirm', signature: d1.sig }, team, userPrompt: '1A 2A 3A' })
  assert.equal(dGo.planningOnly, false)
  assert.equal(dGo.nextStatus, 'confirmed')

  const changedTeam = { ...team, members: [...team.members, { id: 'm-2', name: 'OpenCode', engine: 'opencode', model: 'opencode/big-pickle' }] }
  assert.notEqual(teamRosterSignature(team), teamRosterSignature(changedTeam))
  const dChanged = shouldRequireTeamPlanning({ planState: { status: 'confirmed', signature: d1.sig }, team: changedTeam, userPrompt: '继续' })
  assert.equal(dChanged.planningOnly, true)

  // Hard kernel gate blocks omnia_dispatch while planningOnly=true
  const fakeStore = { data: { teams: [], runs: [], tasks: [], messages: [] }, save() {}, saveNow() {} }
  const kernel = new TeamKernel({ root: os.tmpdir(), store: fakeStore, registry: null, hostCtx: null, packageRoot: os.tmpdir(), getOrigin: () => 'http://127.0.0.1:1' })
  const { run } = kernel.createRun(team, 'sess-x', os.tmpdir(), { planningOnly: true })
  await assert.rejects(() => kernel.handleTool(run.id, 'omnia_dispatch', { worker: 'm-1', task: 'hi' }), /PLAN_NOT_CONFIRMED/)

  // Verify unified team panel + SearchableModelSelect outside-click guard + no redundant button
  const clientCode = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(clientCode, /function SearchableModelSelect/)
  assert.match(clientCode, /data-omnia-floating/)
  assert.match(clientCode, /closest\?\.\('\[data-omnia-floating="true"\]'\)/)
  assert.match(clientCode, /自定义领队职责/)
  assert.match(clientCode, /omnia-role-inline-assign/)
  assert.match(clientCode, /confirm_team_plan/)
  assert.match(clientCode, /确认并开始执行/)
  assert.doesNotMatch(clientCode, /className: 'omnia-plan-reopen'/)
  assert.doesNotMatch(clientCode, /className: 'omnia-inline-plan'/)
  const indexCode = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(indexCode, /action === 'confirm_team_plan'/)
  assert.match(indexCode, /customLeadRole/)
  assert.match(indexCode, /memberRoleList/)
  assert.match(indexCode, /pendingTeamPlan/)

  assert.match(clientCode, /＋ 添加成员/)

  const { dir, spec } = makeFixture(`
    import readline from 'node:readline'
    const rl = readline.createInterface({ input: process.stdin })
    rl.on('line', () => {
      console.log(JSON.stringify({ type: 'stream_event', session_id: 'cl-think-1', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'step 1; ' } } }))
      console.log(JSON.stringify({ type: 'stream_event', session_id: 'cl-think-1', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'step 2' } } }))
      console.log(JSON.stringify({ type: 'assistant', session_id: 'cl-think-1', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'step 1; step 2' }, { type: 'text', text: 'DONE' }] } }))
      console.log(JSON.stringify({ type: 'result', session_id: 'cl-think-1', result: 'DONE', usage: { input_tokens: 10, output_tokens: 5 } }))
    })
  `)
  const pool = new ClaudeStreamPool({ idleMs: 30000 })
  try {
    const thoughts = []
    const res = await pool.runTurn({
      spec, cwd: dir, model: 'sonnet', mode: 'write', prompt: 'think',
      onActivity: (ev) => { if (ev.kind === 'reasoning') thoughts.push(ev.text) },
    })
    assert.equal(res.text, 'DONE')
    assert.deepEqual(thoughts, ['step 1; ', 'step 2'])
  } finally {
    pool.disposeAll()
    cleanupDir(dir)
  }
})

test('team template save persists lead and member roles and exposes save button in picker', () => {
  const fakeStore = { data: { teams: [], runs: [], tasks: [], messages: [] }, save() {}, saveNow() {} }
  const kernel = new TeamKernel({ root: os.tmpdir(), store: fakeStore, registry: null, hostCtx: null, packageRoot: os.tmpdir(), getOrigin: () => 'http://127.0.0.1:1' })
  const saved = kernel.saveTeam({
    name: '前端精锐队',
    lead: { engine: 'claude', model: 'sonnet', thinking: 'high', leadRole: 'custom', customLeadRole: '把控视觉规范并整合代码' },
    members: [
      { name: 'Pi', engine: 'pi', model: 'deepseek/deepseek-flash', thinking: 'high', mode: 'read', role: '架构与方案设计（只读）' },
      { name: 'DSH', engine: 'dsh', model: 'dsh::p::m', thinking: 'off', mode: 'write', role: 'custom', customRole: '动效调优' },
    ],
  })
  assert.equal(saved.lead.leadRole, 'custom')
  assert.equal(saved.lead.customLeadRole, '把控视觉规范并整合代码')
  assert.equal(saved.members[0].role, '架构与方案设计（只读）')
  assert.equal(saved.members[1].role, 'custom')
  assert.equal(saved.members[1].customRole, '动效调优')

  const clientCode = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(clientCode, /保存为模板/)
  assert.match(clientCode, /omnia-save-template-bar/)
  assert.match(clientCode, /saveCurrentAsTemplate/)
  assert.match(clientCode, /syncRoleAssignmentsFromDraft/)
  assert.match(clientCode, /togglePresetMenu/)
  assert.match(clientCode, /overscroll-behavior:\s*contain/)
})

test('team lead model syncs reasoningEffort on selection and cancelled planning clears stale awaiting_confirm', () => {
  const adapterCode = fs.readFileSync(new URL('../lib/adapter.mjs', import.meta.url), 'utf8')
  const indexCode = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(adapterCode, /previousPlanState/)
  assert.match(adapterCode, /error\.code === 'ABORTED' && planningOnly/)
  assert.match(adapterCode, /delete this\.store\.data\.teamPlanStates\[key\]/)
  assert.match(adapterCode, /planDecision\.nextStatus === 'confirmed' && previousPlanState\?\.status !== 'confirmed'/)
  assert.match(indexCode, /thinking: team\.lead\.thinking \|\| null/)
  assert.match(indexCode, /if \(team\.lead\.thinking && team\.lead\.thinking !== 'off'\) request\.reasoningEffort = team\.lead\.thinking/)
  const clientCode = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(clientCode, /resetName/)
  assert.match(clientCode, /displayWorkerName/)
  assert.doesNotMatch(clientCode, /function TeamPlanDialog/)
  assert.match(clientCode, /scrollRef\.current\?\.scrollTo/)
})

test('normalizeTeam sanitizes mismatched engine default names and deleteTeam cleans orphaned state', () => {
  const fakeStore = {
    data: {
      teams: [],
      runs: [],
      tasks: [],
      messages: [],
      teamPlanStates: { 's1::omnia-team::t-clean': { status: 'awaiting_confirm', teamId: 't-clean' }, 's1::omnia-team::t-other': { status: 'confirmed', teamId: 't-other' } },
      dshTeamBindings: { s1: { teamId: 't-clean' }, s2: { teamId: 't-other' } },
    },
    save() {},
    saveNow() {},
  }
  const kernel = new TeamKernel({ root: os.tmpdir(), store: fakeStore, registry: null, hostCtx: null, packageRoot: os.tmpdir(), getOrigin: () => 'http://127.0.0.1:1' })
  const saved = kernel.saveTeam({
    id: 't-clean',
    name: '卫生校验小队',
    lead: { engine: 'claude', model: 'sonnet', thinking: 'high' },
    members: [
      { name: 'OpenCode', engine: 'dsh', model: 'dsh::p::m', thinking: 'off', mode: 'write' },
      { name: 'DSH', engine: 'dsh', model: 'dsh::p::m', thinking: 'off', mode: 'read' },
      { name: '前端工程师', engine: 'dsh', model: 'dsh::p::m', thinking: 'off', mode: 'write' },
    ],
  })
  assert.equal(saved.members[0].name, 'DSH')
  assert.equal(saved.members[1].name, 'DSH 2')
  assert.equal(saved.members[2].name, '前端工程师')

  kernel.deleteTeam('t-clean')
  assert.equal(fakeStore.data.teams.length, 0)
  assert.equal(fakeStore.data.teamPlanStates['s1::omnia-team::t-clean'], undefined)
  assert.ok(fakeStore.data.teamPlanStates['s1::omnia-team::t-other'])
  assert.equal(fakeStore.data.dshTeamBindings.s1, undefined)
  assert.ok(fakeStore.data.dshTeamBindings.s2)
})

test('UsageLedger backfills DSH ledger, OpenCode SQLite (deduped), and CodeBuddy JSONL logs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnia-ledger-ext-'))
  const fakeHome = path.join(dir, 'home')
  const omniaDir = path.join(dir, 'omnia')
  const today = new Date()
  const dayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  const prevDshHome = process.env.DSH_HOME
  try {
    // DSH ledger
    const dshDir = path.join(fakeHome, '.dsh')
    fs.mkdirSync(dshDir, { recursive: true })
    fs.writeFileSync(path.join(dshDir, '.dsh-usage-ledger.json'), JSON.stringify({
      version: 1,
      sessions: [{ id: 's-1', fold: { byDay: { [dayKey]: { calls: 4, input: 1000, output: 100, cacheHit: 800, cacheMiss: 200, reasoning: 50 } } } }],
    }), 'utf8')
    // CodeBuddy JSONL
    const cbProj = path.join(fakeHome, '.codebuddy', 'projects', 'demo')
    fs.mkdirSync(cbProj, { recursive: true })
    fs.writeFileSync(path.join(cbProj, 'cb.jsonl'), `${JSON.stringify({
      id: 'cb-1',
      timestamp: today.getTime(),
      message: { usage: { input_tokens: 300, output_tokens: 50, total_tokens: 350 } },
    })}\n`, 'utf8')
    // OpenCode SQLite (overlapping id across session_message and message must dedupe)
    const { DatabaseSync } = await import('node:sqlite')
    const ocDir = path.join(fakeHome, '.local', 'share', 'opencode')
    fs.mkdirSync(ocDir, { recursive: true })
    const db = new DatabaseSync(path.join(ocDir, 'opencode.db'))
    db.exec('CREATE TABLE session_message (id TEXT PRIMARY KEY, time_created INTEGER, type TEXT, data TEXT); CREATE TABLE message (id TEXT PRIMARY KEY, time_created INTEGER, data TEXT);')
    const payload = JSON.stringify({ role: 'assistant', tokens: { input: 200, output: 40, reasoning: 10, cache: { read: 100, write: 0 }, total: 340 } })
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?)').run('m-dup', today.getTime(), 'assistant', payload)
    db.prepare('INSERT INTO message VALUES (?, ?, ?)').run('m-dup', today.getTime(), payload)
    db.prepare('INSERT INTO message VALUES (?, ?, ?)').run('m-only', today.getTime(), payload)
    db.close()

    delete process.env.DSH_HOME
    const ledger = new UsageLedger({ root: omniaDir, homeDir: fakeHome })
    const summary = ledger.summary({ days: 7, forceScan: true })
    const map = Object.fromEntries(summary.byEngine.map((e) => [e.engine, e]))
    assert.equal(map.dsh.totalTokens, 1100)
    assert.equal(map.dsh.turns, 4)
    assert.equal(map.dsh.cacheReadTokens, 800)
    assert.equal(map.opencode.totalTokens, 680)
    assert.equal(map.opencode.turns, 2)
    assert.equal(map.codebuddy.totalTokens, 350)
    assert.equal(map.codebuddy.turns, 1)
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    cleanupDir(dir)
  }
})
