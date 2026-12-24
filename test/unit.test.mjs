import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseDshModelId } from '../lib/team.mjs'
import { discoverClaudeModels } from '../lib/registry.mjs'
import { createUsageAccumulator, normalizeReportedUsage } from '../lib/usage.mjs'
import { conversationForPrompt, inheritedPrompt, promptForEngine } from '../lib/adapter.mjs'
import { parseTemplateArgs } from '../lib/runner.mjs'

test('DSH catalog model ids decode into a native provider and model', () => {
  assert.deepEqual(parseDshModelId('dsh::magpie::open-design/deepseek-v4.1-flash-1214'), {
    provider: 'magpie',
    model: 'open-design/deepseek-v4.1-flash-1214',
  })
  assert.deepEqual(parseDshModelId('magpie::open-design/deepseek-v4.1-flash-1214'), {
    provider: 'magpie',
    model: 'open-design/deepseek-v4.1-flash-1214',
  })
  assert.deepEqual(parseDshModelId('single'), { provider: 'single', model: 'single' })
})

test('Claude model catalog mirrors configured modelPicker and project settings', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'omnia-claude-models-'))
  const configDir = path.join(base, 'config')
  const project = path.join(base, 'project')
  fs.mkdirSync(configDir, { recursive: true })
  fs.mkdirSync(path.join(project, '.claude'), { recursive: true })
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = configDir
  try {
    fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify({
      model: 'proxy/big[1m]', effort: 'high',
      env: { CLAUDE_CODE_MODEL_CAPABILITIES: 'proxy/big=effort,xhigh_effort,max_effort;proxy/small=effort' },
      modelPicker: { options: [
        { label: 'Other', model: 'proxy/other', description: 'via proxy' },
        { label: 'Big', model: 'proxy/big[1m]', description: 'via proxy' },
      ] },
    }))
    fs.writeFileSync(path.join(project, '.claude', 'settings.local.json'), JSON.stringify({
      modelPicker: { options: [{ label: 'Project Small', model: 'proxy/small', description: 'project' }] },
    }))
    const models = discoverClaudeModels(project)
    assert.deepEqual(models.map((model) => model.id), ['proxy/big[1m]', 'proxy/other', 'proxy/small'])
    assert.equal(models[0].name, 'Big')
    assert.equal(models[0].defaultThinking, 'high')
    assert.deepEqual(models[0].thinking, ['low', 'medium', 'high', 'xhigh', 'max'])
    assert.equal(models[2].name, 'Project Small')
    assert.deepEqual(models[2].thinking, ['low', 'medium', 'high'])
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test('Pi multi-step usage preserves cache read/write and aggregates all native calls', () => {
  const usage = createUsageAccumulator()
  usage.add({ inputTokens: 17577, outputTokens: 89, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 81 })
  usage.add({ inputTokens: 2158, outputTokens: 8, cacheReadTokens: 17664, cacheWriteTokens: 0 })
  const reported = normalizeReportedUsage(usage.snapshot())
  assert.deepEqual(reported, {
    inputTokens: 19735,
    outputTokens: 97,
    cacheReadTokens: 17664,
    cacheWriteTokens: 0,
    totalTokens: 37496,
    reasoningTokens: 81,
  })
  // DSH cache-hit denominator is totalTokens - outputTokens = all prompt buckets.
  assert.equal(reported.totalTokens - reported.outputTokens, reported.inputTokens + reported.cacheReadTokens + reported.cacheWriteTokens)
  assert.ok(reported.cacheReadTokens / (reported.totalTokens - reported.outputTokens) > 0.47)
})

test('Claude cache buckets map from modelUsage and carry reasoning as an output subset', () => {
  const usage = createUsageAccumulator()
  const item = { inputTokens: 1000, outputTokens: 100, cacheReadInputTokens: 5000, cacheCreationInputTokens: 200, thinkingTokens: 30 }
  usage.add({
    inputTokens: item.inputTokens, outputTokens: item.outputTokens,
    cacheReadTokens: item.cacheReadInputTokens, cacheWriteTokens: item.cacheCreationInputTokens,
    reasoningTokens: item.thinkingTokens,
  })
  const reported = normalizeReportedUsage(usage.snapshot())
  assert.equal(reported.cacheReadTokens, 5000)
  assert.equal(reported.cacheWriteTokens, 200)
  assert.equal(reported.totalTokens, 6300)
  assert.equal(reported.reasoningTokens, 30)
})

test('OpenCode reasoning is included in outputTokens and invalid reasoning subsets are dropped', () => {
  const usage = createUsageAccumulator()
  const reasoning = 397
  usage.add({ inputTokens: 15829, outputTokens: 9 + reasoning, cacheReadTokens: 1280, cacheWriteTokens: 0, reasoningTokens: reasoning })
  const reported = normalizeReportedUsage(usage.snapshot())
  assert.equal(reported.outputTokens, 406)
  assert.equal(reported.reasoningTokens, 397)
  assert.equal(reported.totalTokens, 17515)
  assert.equal(reported.totalTokens - reported.outputTokens, 15829 + 1280)
  assert.equal(normalizeReportedUsage({ inputTokens: 10, outputTokens: 2, reasoningTokens: 5 }).reasoningTokens, undefined)
})

test('cross-agent handoff carries visible dialogue across engines and excludes synthetic reminders', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'internal system prompt' }] },
    { role: 'user', content: [{ type: 'text', text: 'Remember the codeword ORCHID-731.' }], source: { kind: 'user' } },
    { role: 'assistant', content: [{ type: 'text', text: 'Noted ORCHID-731 and FERN-204.' }] },
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>runtime reminder</system-reminder>' }] },
    { role: 'user', content: [{ type: 'text', text: 'Repeat both codewords.' }], source: { kind: 'user' } },
  ]
  const conversation = conversationForPrompt(messages)
  assert.equal(conversation.current, 'Repeat both codewords.')
  assert.equal(conversation.prior.length, 2)
  assert.deepEqual(conversation.prior.map((item) => item.role), ['user', 'assistant'])
  const handoff = inheritedPrompt(conversation.prior, conversation.current, 'Claude Code')
  assert.match(handoff, /taking over an ongoing conversation/)
  assert.match(handoff, /ORCHID-731 and FERN-204/)
  assert.match(handoff, /USER'S LATEST REQUEST:\nRepeat both codewords/)
  assert.doesNotMatch(handoff, /runtime reminder|internal system prompt/)
})

test('long Pi handoff is written to a handoff file to stay below Windows command-line limits', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnia-handoff-'))
  try {
    const prior = [{ role: 'assistant', text: 'x'.repeat(18000) }, { role: 'user', text: 'keep this context' }]
    const prompt = promptForEngine({ engine: 'pi', sessionId: 'session/test', root, prior, current: 'answer now', engineName: 'Pi' })
    assert.match(prompt, /handoff-.*\.md/)
    assert.ok(prompt.length < 1000)
    const file = path.join(root, 'native', 'handoffs', 'handoff-session_test.md')
    const saved = fs.readFileSync(file, 'utf8')
    assert.match(saved, /keep this context/)
    assert.match(saved, /USER'S LATEST REQUEST:\nanswer now/)
    const inline = promptForEngine({ engine: 'claude', sessionId: 'session/test', root, prior, current: 'answer now', engineName: 'Claude Code' })
    assert.ok(inline.length > 18000)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('custom CLI argument templates preserve quoted arguments and placeholders', () => {
  assert.deepEqual(
    parseTemplateArgs('exec --skip-git-repo-check -C {cwd} -m {model} "two words" \'single quoted\' {prompt}'),
    ['exec', '--skip-git-repo-check', '-C', '{cwd}', '-m', '{model}', 'two words', 'single quoted', '{prompt}'],
  )
})
