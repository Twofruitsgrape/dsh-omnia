#!/usr/bin/env node
// Local operator/test client. Uses the per-user capability file written by the host plugin.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const action = process.argv[2] || 'bootstrap'
let args = {}
if (process.argv[3]) {
  const raw = fs.readFileSync(path.resolve(process.argv[3]), 'utf8')
  args = JSON.parse(raw)
}
const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const token = fs.readFileSync(path.join(dshHome, 'omnia', 'control-token'), 'utf8').trim()
const origin = process.env.OMNIA_ORIGIN || 'http://127.0.0.1:61063'
const response = await fetch(`${origin}/api/omnia-internal/rpc`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-omnia-token': token },
  body: JSON.stringify({ action, args }),
})
const payload = await response.json()
if (!response.ok || !payload.ok) {
  console.error(JSON.stringify(payload, null, 2))
  process.exit(1)
}
process.stdout.write(`${JSON.stringify(payload.result, null, 2)}\n`)
