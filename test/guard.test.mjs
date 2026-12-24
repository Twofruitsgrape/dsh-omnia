import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { withProviderSlot, classifyProviderError } from '../lib/guard.mjs'

test('same-provider calls are serialized with a cooldown and never overlap', async () => {
  const previous = process.env.OMNIA_PROVIDER_MIN_GAP_MS
  process.env.OMNIA_PROVIDER_MIN_GAP_MS = '35'
  const events = []
  let active = 0
  let maxActive = 0
  const job = (name, ms) => withProviderSlot('test-provider-serial', undefined, async () => {
    active += 1
    maxActive = Math.max(maxActive, active)
    events.push(`start:${name}:${Date.now()}`)
    await new Promise((resolve) => setTimeout(resolve, ms))
    events.push(`end:${name}:${Date.now()}`)
    active -= 1
    return name
  })
  try {
    const results = await Promise.all([job('a', 25), job('b', 10), job('c', 5)])
    assert.deepEqual(results, ['a', 'b', 'c'])
    assert.equal(maxActive, 1)
    assert.equal(events.length, 6)
    const endA = Number(events[1].split(':').at(-1))
    const startB = Number(events[2].split(':').at(-1))
    const endB = Number(events[3].split(':').at(-1))
    const startC = Number(events[4].split(':').at(-1))
    assert.ok(startB - endA >= 30)
    assert.ok(startC - endB >= 30)
  } finally {
    if (previous === undefined) delete process.env.OMNIA_PROVIDER_MIN_GAP_MS
    else process.env.OMNIA_PROVIDER_MIN_GAP_MS = previous
  }
})

test('provider errors get explicit non-retryable account/network codes', () => {
  assert.equal(classifyProviderError(new Error('HTTP 429 Too Many Requests')).code, 'PROVIDER_RATE_LIMITED')
  assert.equal(classifyProviderError(new Error('Please log in: invalid API key')).code, 'PROVIDER_AUTH_REQUIRED')
  assert.equal(classifyProviderError(new Error('Usage limit reached; billing credit required')).code, 'PROVIDER_QUOTA_EXHAUSTED')
  assert.equal(classifyProviderError(new Error('request timed out')).code, 'PROVIDER_NETWORK')
  assert.equal(classifyProviderError(new Error('generic failure')).code, 'OMNIA_RUNTIME_ERROR')
})

test('extended Agent UI uses embedded official brand marks rather than letter placeholders', () => {
  const client = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(client, /const EXTENDED_BRAND_ICONS = \{"codex":\{"kind":"svg"/)
  for (const engine of ['antigravity', 'gemini', 'hermes', 'kimi', 'qoder']) assert.match(client, new RegExp(`"${engine}":\\{"kind":"img","src":"data:image/png;base64,`))
  assert.doesNotMatch(client, /codex: \['>_', '#10a37f'\]/)
})
