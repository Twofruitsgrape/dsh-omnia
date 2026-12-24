import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runExtendedAgent, argsFor } from '../lib/extended.mjs'
import { runAcpAgent } from '../lib/acp.mjs'

function fixture(source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnia-extended-'))
  const file = path.join(dir, 'fixture.mjs')
  fs.writeFileSync(file, source)
  return { dir, spec: { command: process.execPath, prefixArgs: [file] } }
}

test('Codex JSON adapter projects reasoning, real tool output, text, session and exact usage', async () => {
  const { dir, spec } = fixture(`
    const records = [
      { type: 'thread.started', thread_id: 'thread-123' },
      { type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: 'inspect the file' } },
      { type: 'item.completed', item: { id: 't1', type: 'command_execution', command: 'cat x', status: 'completed', aggregated_output: 'FILE_DATA' } },
      { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Codex answer' } },
      { type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 80, reasoning_output_tokens: 20 } },
    ]
    for (const item of records) console.log(JSON.stringify(item))
  `)
  try {
    let text = ''
    const reasons = []
    const tools = []
    const result = await runExtendedAgent({
      engine: 'codex', spec, prompt: 'question', model: 'default', cwd: dir, mode: 'write',
      onDelta: (value) => { text += value }, onActivity: (event) => event.kind === 'reasoning' ? reasons.push(event.text) : tools.push(event),
    })
    assert.equal(result.text, 'Codex answer')
    assert.equal(result.sessionId, 'thread-123')
    assert.deepEqual(reasons, ['inspect the file'])
    assert.equal(tools[0].output, 'FILE_DATA')
    assert.equal(tools[0].name, 'command_execution')
    assert.deepEqual(result.usage, { inputTokens: 600, outputTokens: 80, cacheReadTokens: 400, cacheWriteTokens: 0, totalTokens: 1080, reasoningTokens: 20 })
    assert.equal(result.usage.totalTokens - result.usage.outputTokens, result.usage.inputTokens + result.usage.cacheReadTokens + result.usage.cacheWriteTokens)
  } finally {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 150))
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch {}
  }
})

test('Gemini stream-json adapter emits deltas, reasoning, a paired tool card and cache usage', async () => {
  const { dir, spec } = fixture(`
    const records = [
      { type: 'init', session_id: 'gem-session-1' },
      { type: 'message', role: 'assistant', delta: true, content: 'Hel' },
      { type: 'message', role: 'assistant', delta: true, content: 'lo' },
      { type: 'reasoning', id: 'r1', text: 'check context' },
      { type: 'tool_use', tool_id: 'tool-1', tool_name: 'read_file', parameters: { path: 'x.txt' } },
      { type: 'tool_result', tool_id: 'tool-1', output: 'FILE_OK' },
      { type: 'result', status: 'success', stats: { input_tokens: 100, cached: 40, output_tokens: 10 } },
    ]
    for (const item of records) console.log(JSON.stringify(item))
  `)
  try {
    let text = ''
    const activities = []
    const result = await runExtendedAgent({
      engine: 'gemini', spec, prompt: 'question', model: 'default', cwd: dir, mode: 'read',
      onDelta: (value) => { text += value }, onActivity: (event) => activities.push(event),
    })
    assert.equal(text, 'Hello')
    assert.equal(result.sessionId, 'gem-session-1')
    assert.deepEqual(activities.map((item) => item.kind), ['reasoning', 'tool'])
    assert.equal(activities[1].name, 'read_file')
    assert.deepEqual(activities[1].input, { path: 'x.txt' })
    assert.equal(activities[1].output, 'FILE_OK')
    assert.equal(result.usage.inputTokens, 60)
    assert.equal(result.usage.cacheReadTokens, 40)
    assert.equal(result.usage.totalTokens, 110)
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) }
})

test('generic ACP transport handles initialize, session/new, streamed reasoning, permission and real tool output', async () => {
  const { dir, spec } = fixture(`
    import readline from 'node:readline'
    const rl = readline.createInterface({ input: process.stdin })
    let pendingPrompt = null
    const send = (value) => console.log(JSON.stringify(value))
    rl.on('line', (line) => {
      const message = JSON.parse(line)
      if (message.id === 900) {
        const id = pendingPrompt
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP Hello' } } } })
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-session-1', update: { sessionUpdate: 'tool_call', toolCallId: 'acp-t1', title: 'Read file', kind: 'read', status: 'in_progress', rawInput: { path: 'a.txt' } } } })
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-session-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'acp-t1', status: 'completed', content: [{ type: 'text', text: 'ACP_OUTPUT' }] } } })
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        return
      }
      if (message.method === 'initialize') send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } })
      else if (message.method === 'session/new') send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'acp-session-1' } })
      else if (message.method === 'session/load') send({ jsonrpc: '2.0', id: message.id, result: {} })
      else if (message.method === 'session/prompt') {
        pendingPrompt = message.id
        send({ jsonrpc: '2.0', id: 900, method: 'session/request_permission', params: { sessionId: 'acp-session-1', options: [{ kind: 'allow_once', optionId: 'allow' }] } })
      }
    })
  `)
  try {
    let text = ''
    const activities = []
    const result = await runAcpAgent({
      agent: { command: spec.command, args: spec.prefixArgs[0] }, model: 'default', prompt: 'hello', cwd: dir,
      onDelta: (value) => { text += value }, onActivity: (event) => activities.push(event),
    })
    assert.equal(text, 'ACP Hello')
    assert.equal(result.sessionId, 'acp-session-1')
    assert.deepEqual(activities.map((item) => item.kind), ['tool'])
    assert.equal(activities[0].title, 'Read file')
    assert.equal(activities[0].output, 'ACP_OUTPUT')
  } finally {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 150))
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch {}
  }
})

test('Antigravity event protocol maps response, reasoning subset, usage and conversation resume', async () => {
  const { dir, spec } = fixture(`
    const records = [
      { event: 'init', conversation_id: 'agy-conversation-1', init: { tools: [] } },
      { event: 'step_update', step_update: { conversation_id: 'agy-conversation-1', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'AGY_OK\\n', usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 8, cache_read_tokens: 40, total_tokens: 160 } } },
      { event: 'result', result: { conversation_id: 'agy-conversation-1', status: 'SUCCESS', response: 'AGY_OK\\n', usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 8, cache_read_tokens: 40, total_tokens: 160 } } },
    ]
    for (const item of records) console.log(JSON.stringify(item))
  `)
  try {
    const result = await runExtendedAgent({ engine: 'antigravity', spec, prompt: 'question', model: 'default', cwd: dir, mode: 'read', onDelta: () => {} })
    assert.equal(result.text, 'AGY_OK')
    assert.equal(result.sessionId, 'agy-conversation-1')
    assert.equal(result.usage.inputTokens, 100)
    assert.equal(result.usage.cacheReadTokens, 40)
    assert.equal(result.usage.outputTokens, 20)
    assert.equal(result.usage.reasoningTokens, 8)
    assert.equal(result.usage.totalTokens, 160)
    const resumed = argsFor('antigravity', { prompt: 'next', cwd: dir, mode: 'read', resume: true, sessionId: 'agy-conversation-1' }, 'unused')
    assert.deepEqual(resumed.slice(-2), ['--conversation', 'agy-conversation-1'])
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
