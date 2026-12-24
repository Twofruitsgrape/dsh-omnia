import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  PaseoMonitor,
  paseoActivityItems,
  readPaseoAgents,
} from '../lib/paseo.mjs'

const RUNNING_ID = '11111111-1111-4111-8111-111111111111'
const IDLE_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ID = '33333333-3333-4333-8333-333333333333'
const ARCHIVED_ID = '44444444-4444-4444-8444-444444444444'

function writeAgent(home, id, patch = {}) {
  const dir = path.join(home, 'agents', 'E-workspace-team-demo')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    id,
    provider: 'codex',
    title: `agent-${id.slice(0, 4)}`,
    lastStatus: 'running',
    config: { model: 'gpt-5.6-luna' },
    cwd: 'E:\\workspace\\team-demo',
    createdAt: '2026-12-24T08:31:34.002Z',
    updatedAt: '2026-12-24T08:31:35.002Z',
    archivedAt: null,
    ...patch,
  }))
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'omnia-paseo-test-'))
}

test('Paseo disk records expose active workers without spawning a CLI and preserve native activity shape', () => {
  const dir = tempDir()
  try {
    writeAgent(dir, RUNNING_ID, { title: 'part-claude', provider: 'claude', config: { model: 'claude-opus-5-5' }, lastStatus: 'running' })
    writeAgent(dir, IDLE_ID, { title: 'finished-worker', lastStatus: 'idle' })
    writeAgent(dir, ARCHIVED_ID, { title: 'archived-worker', lastStatus: 'running', archivedAt: '2026-12-24T09:00:00.000Z' })
    const agents = readPaseoAgents(dir)
    assert.equal(agents.length, 2)
    assert.deepEqual(agents.map((agent) => agent.title).sort(), ['finished-worker', 'part-claude'])
    const items = paseoActivityItems(agents)
    assert.equal(items.length, 1)
    assert.equal(items[0].id, `paseo-agent-${RUNNING_ID}`)
    assert.equal(items[0].status, 'running')
    assert.match(items[0].text, /part-claude · 执行中/)
    assert.deepEqual(items[0].details.description, ['claude · claude-opus-5-5', `Paseo · ${RUNNING_ID.slice(0, 8)}`])
    assert.equal(items[0].time, Date.parse('2026-12-24T08:31:34.002Z'))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('PaseoMonitor attributes workers to a session through its Claude native log and updates incrementally', () => {
  const dir = tempDir()
  try {
    const paseoHome = path.join(dir, 'paseo')
    const claudeHome = path.join(dir, 'claude')
    writeAgent(paseoHome, RUNNING_ID, { title: 'part-claude' })
    writeAgent(paseoHome, IDLE_ID, { title: 'part-codex' })
    const projectDir = path.join(claudeHome, 'projects', 'E--workspace')
    fs.mkdirSync(projectDir, { recursive: true })
    const log = path.join(projectDir, 'native-1.jsonl')
    fs.writeFileSync(log, `${JSON.stringify({ output: `{"agentId":"${RUNNING_ID}","status":"running"}` })}\n`)
    let saves = 0
    const store = { data: { paseoBindings: {} }, save() { saves += 1 } }
    const monitor = new PaseoMonitor({ store, home: paseoHome, claudeConfigDir: claudeHome })
    const mappings = [{ engine: 'claude', nativeSessionId: 'native-1', dshSessionId: 'session-a' }]
    assert.deepEqual(monitor.activeForSession('session-a', mappings).map((agent) => agent.id), [RUNNING_ID])
    assert.deepEqual(monitor.activeForSession('session-b', mappings), [])

    // New tool output appends another agent ID, and the incremental reader sees it.
    writeAgent(paseoHome, IDLE_ID, { title: 'part-codex', lastStatus: 'running' })
    fs.appendFileSync(log, `${JSON.stringify({ output: `permission ${IDLE_ID}` })}\n`)
    assert.deepEqual(monitor.activeForSession('session-a', mappings).map((agent) => agent.id).sort(), [RUNNING_ID, IDLE_ID].sort())
    writeAgent(paseoHome, RUNNING_ID, { title: 'part-claude', lastStatus: 'idle' })
    assert.deepEqual(monitor.activeForSession('session-a', mappings).map((agent) => agent.id), [IDLE_ID])
    assert.equal(saves, 0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('PaseoMonitor learns bindings from tool activity for any engine and ignores unrelated UUID output', () => {
  const dir = tempDir()
  try {
    const paseoHome = path.join(dir, 'paseo')
    writeAgent(paseoHome, OTHER_ID, { title: 'codex-worker', provider: 'codex' })
    let saves = 0
    const store = { data: { paseoBindings: {} }, save() { saves += 1 } }
    const monitor = new PaseoMonitor({ store, home: paseoHome, claudeConfigDir: path.join(dir, 'claude') })
    monitor.observeActivity('session-codex', {
      kind: 'tool', name: 'Bash', input: { command: 'paseo.cmd run --provider codex --json task' },
      output: `Tip: ...\n{"agentId":"${OTHER_ID}","status":"running"}`,
    })
    assert.deepEqual(store.data.paseoBindings['session-codex'], [OTHER_ID])
    assert.deepEqual(monitor.activeForSession('session-codex', []).map((agent) => agent.id), [OTHER_ID])
    assert.equal(saves, 1)

    monitor.observeActivity('session-other', {
      kind: 'tool', name: 'Read', input: { path: 'notes.txt' },
      output: `unrelated ${OTHER_ID}`,
    })
    assert.equal(store.data.paseoBindings['session-other'], undefined)
    assert.deepEqual(monitor.activeForSession('session-other', []), [])
    monitor.observeActivity('session-codex', { kind: 'reasoning', text: 'paseo' })
    assert.equal(saves, 1)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
