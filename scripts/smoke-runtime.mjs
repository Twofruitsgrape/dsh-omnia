#!/usr/bin/env node
// Developer smoke test against the running DSH host. Uses the local capability file only.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const opts = { engine: 'pi', model: '', thinking: '', cwd: process.cwd(), prompt: 'Reply with exactly OMNIA_OK. Do not use tools.', wait: 90, existing: '' }
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i].replace(/^--/, '')
  if (key in opts) opts[key] = process.argv[i + 1]
}
const token = fs.readFileSync(path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'omnia', 'control-token'), 'utf8').trim()
async function rpc(action, args) {
  const response = await fetch(`${process.env.OMNIA_ORIGIN || 'http://127.0.0.1:61063'}/api/omnia-internal/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-omnia-token': token }, body: JSON.stringify({ action, args }) })
  const payload = await response.json()
  if (!payload.ok) throw new Error(payload.error)
  return payload.result
}
let sessionId = opts.existing
if (!sessionId) {
  const created = await rpc('session_create', { cwd: opts.cwd })
  sessionId = created.sessionId
  console.log('session', sessionId, 'initial', created.session.provider, created.session.model)
}
if (opts.engine !== 'dsh-current') {
  const selected = await rpc('select_session_model', { sessionId, engine: opts.engine, model: opts.model, thinking: opts.thinking || undefined })
  console.log('selected', JSON.stringify(selected.session))
}
if (opts.prompt) {
  await rpc('session_prompt', { sessionId, text: opts.prompt })
  const deadline = Date.now() + Number(opts.wait) * 1000
  let state
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 900))
    const snap = await rpc('session_state', { sessionId, maxMessages: 50 })
    state = snap.state
    if (!state.running && !state.active) break
    if (!state.running && Date.now() > deadline - Number(opts.wait) * 500) break
  }
  const snap = await rpc('session_state', { sessionId, maxMessages: 50 })
  const assistant = (snap.records || []).map((r) => r.event).filter((e) => e.type === 'assistant/message')
  console.log('session-state', JSON.stringify(snap.state))
  for (const event of assistant) {
    console.log('ASSISTANT', event.data.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').slice(0, 5000))
  }
  const errors = (snap.records || []).map((r) => r.event).filter((e) => /error|attempt/.test(e.type))
  for (const event of errors.slice(-4)) console.log('EVENT', event.type, JSON.stringify(event.data).slice(0, 1200))
}
