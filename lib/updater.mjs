import { spawn, execFileSync } from 'node:child_process'
import { clip, nowIso } from './store.mjs'

/**
 * Verified global install/update specs targeting the user's system-wide CLI
 * installation so updating an agent inside Omnia also updates it outside DSH.
 */
export const GLOBAL_INSTALL_SPECS = {
  claude: { kind: 'npm', pkg: '@anthropic-ai/claude-code', homepage: 'https://docs.anthropic.com/en/docs/claude-code' },
  pi: { kind: 'npm', pkg: '@earendil-works/pi-coding-agent', homepage: 'https://pi.dev' },
  opencode: { kind: 'npm', pkg: '@opencode/cli', homepage: 'https://opencode.ai' },
  codex: { kind: 'npm', pkg: '@openai/codex', homepage: 'https://github.com/openai/codex' },
  gemini: { kind: 'npm', pkg: '@google/gemini-cli', homepage: 'https://geminicli.com' },
  qwen: { kind: 'npm', pkg: '@qwen-code/qwen-code', homepage: 'https://github.com/QwenLM/qwen-code' },
  codebuddy: { kind: 'npm', pkg: '@tencent-ai/codebuddy-code', homepage: 'https://www.codebuddy.ai' },
  copilot: { kind: 'npm', pkg: '@github/copilot', homepage: 'https://github.com/github/copilot-cli' },
  kimi: { kind: 'npm', pkg: '@moonshot-ai/kimi-code', homepage: 'https://github.com/MoonshotAI/kimi-cli' },
  qoder: { kind: 'npm', pkg: '@qoder-ai/qodercli', homepage: 'https://qoder.com' },
  cline: { kind: 'npm', pkg: 'cline', homepage: 'https://cline.bot' },
  openclaw: { kind: 'npm', pkg: 'openclaw', homepage: 'https://openclaw.ai' },
  junie: { kind: 'npm', pkg: '@jetbrains/junie', fallbackPs1: 'https://junie.jetbrains.com/install.ps1', homepage: 'https://www.jetbrains.com/junie/' },
  droid: { kind: 'ps1', url: 'https://app.factory.ai/cli/windows', npmFallback: 'droid', homepage: 'https://factory.ai' },
  antigravity: { kind: 'ps1', url: 'https://antigravity.google/cli/install.ps1', homepage: 'https://antigravity.google' },
  cursor: { kind: 'ps1', url: 'https://cursor.com/install', homepage: 'https://cursor.com' },
  kiro: { kind: 'ps1', url: 'https://cli.kiro.dev/install.ps1', homepage: 'https://kiro.dev' },
  aider: { kind: 'pypi', pkg: 'aider-chat', fallbackPs1: 'https://aider.chat/install.ps1', homepage: 'https://aider.chat' },
  goose: { kind: 'github', repo: 'block/goose', homepage: 'https://goose-docs.ai' },
  hermes: { kind: 'github', repo: 'NousResearch/hermes-agent', homepage: 'https://github.com/NousResearch/hermes-agent' },
}

const UPDATE_CACHE_TTL_MS = 6 * 60 * 60 * 1000

export function extractSemver(raw) {
  const match = String(raw || '').match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/)
  return match ? match[1] : null
}

export function compareSemver(a, b) {
  const sa = extractSemver(a)
  const sb = extractSemver(b)
  if (!sa || !sb) return null
  const [coreA, preA = ''] = sa.split('+')[0].split('-')
  const [coreB, preB = ''] = sb.split('+')[0].split('-')
  const pa = coreA.split('.').map(Number)
  const pb = coreB.split('.').map(Number)
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1
  }
  if (!preA && preB) return 1
  if (preA && !preB) return -1
  if (preA === preB) return 0
  return preA < preB ? -1 : 1
}

export function formatInstallCommand(engine) {
  const spec = GLOBAL_INSTALL_SPECS[engine]
  if (!spec) return null
  if (spec.kind === 'npm') return `npm install -g ${spec.pkg}@latest`
  if (spec.kind === 'pypi') return `uv tool install --force ${spec.pkg}@latest`
  if (spec.kind === 'ps1') return `irm '${spec.url}' | iex`
  if (spec.kind === 'github') return spec.homepage
  return null
}

export function canRunOneClickGlobal(engine) {
  const spec = GLOBAL_INSTALL_SPECS[engine]
  if (!spec) return false
  return ['npm', 'pypi', 'ps1'].includes(spec.kind)
}

async function fetchNpmLatest(pkg) {
  const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkg)}/latest`, {
    signal: AbortSignal.timeout(8000),
    headers: { accept: 'application/json' },
  })
  if (!res.ok) throw new Error(`npm HTTP ${res.status}`)
  const json = await res.json()
  return typeof json?.version === 'string' ? json.version : null
}

async function fetchPypiLatest(pkg) {
  const res = await fetch(`https://pypi.org/pypi/${encodeURIComponent(pkg)}/json`, {
    signal: AbortSignal.timeout(8000),
    headers: { accept: 'application/json' },
  })
  if (!res.ok) throw new Error(`PyPI HTTP ${res.status}`)
  const json = await res.json()
  return typeof json?.info?.version === 'string' ? json.info.version : null
}

async function fetchGithubLatest(repo) {
  const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
    signal: AbortSignal.timeout(8000),
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-omnia' },
  })
  if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`)
  const json = await res.json()
  return extractSemver(json?.tag_name) || (typeof json?.tag_name === 'string' ? json.tag_name.replace(/^v/, '') : null)
}

export async function checkLatestVersion(engine, { cache, force = false } = {}) {
  const spec = GLOBAL_INSTALL_SPECS[engine]
  if (!spec) return { latestVersion: null, source: null, checkedAt: null, error: null }
  const cached = cache?.[engine]
  if (!force && cached?.checkedAt && Date.now() - Date.parse(cached.checkedAt) < UPDATE_CACHE_TTL_MS && cached.latestVersion !== undefined) {
    return cached
  }
  const checkedAt = nowIso()
  try {
    let latestVersion = null
    if (spec.kind === 'npm') latestVersion = await fetchNpmLatest(spec.pkg)
    else if (spec.kind === 'pypi') latestVersion = await fetchPypiLatest(spec.pkg)
    else if (spec.kind === 'github') latestVersion = await fetchGithubLatest(spec.repo)
    else if (spec.npmFallback) latestVersion = await fetchNpmLatest(spec.npmFallback).catch(() => null)
    const entry = { latestVersion, checkedAt, source: spec.kind, error: null }
    if (cache) cache[engine] = entry
    return entry
  } catch (error) {
    const entry = { latestVersion: cached?.latestVersion || null, checkedAt, source: spec.kind, error: clip(error.message || String(error), 200) }
    if (cache) cache[engine] = entry
    return entry
  }
}

export function computeUpdateState(currentVersion, latestVersion) {
  if (!latestVersion) return 'unknown'
  const cmp = compareSemver(currentVersion, latestVersion)
  if (cmp === null) return 'unknown'
  return cmp < 0 ? 'update-available' : 'up-to-date'
}

function hasCommand(cmd) {
  try {
    const tool = process.platform === 'win32' ? 'where.exe' : 'which'
    execFileSync(tool, [cmd], { stdio: 'ignore', windowsHide: true })
    return true
  } catch { return false }
}

function spawnCollected(command, args, { shell = false, timeoutMs = 8 * 60 * 1000, onOutput } = {}) {
  return new Promise((resolve, reject) => {
    let output = ''
    let settled = false
    const child = spawn(command, args, {
      windowsHide: true,
      shell,
      env: { ...process.env, npm_config_yes: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch {}
      reject(new Error(`安装/更新超时（>${Math.round(timeoutMs / 1000)}s）`))
    }, timeoutMs)
    const append = (chunk) => {
      output = clip(output + chunk.toString('utf8'), 12000)
      onOutput?.(output)
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0) resolve(output)
      else reject(new Error(`exit ${code}\n${output}`))
    })
  })
}

/**
 * Installs or updates an agent globally on the host OS so terminal usage
 * outside DSH immediately picks up the new version.
 */
export async function runGlobalInstallOrUpdate(engine, { isUpdate = false, onProgress } = {}) {
  const spec = GLOBAL_INSTALL_SPECS[engine]
  if (!spec) throw new Error(`${engine} 暂不支持一键安装/更新`)
  if (spec.kind === 'npm') {
    const cmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    const args = ['install', '-g', '--no-audit', '--no-fund', '--loglevel=error', `${spec.pkg}@latest`]
    onProgress?.(`正在执行：npm install -g ${spec.pkg}@latest`)
    return spawnCollected(cmd, args, { shell: process.platform === 'win32' })
  }
  if (spec.kind === 'pypi') {
    if (hasCommand('uv')) {
      const args = isUpdate ? ['tool', 'upgrade', spec.pkg] : ['tool', 'install', '--force', `${spec.pkg}@latest`]
      onProgress?.(`正在执行：uv ${args.join(' ')}`)
      return spawnCollected('uv', args)
    }
    if (hasCommand('pipx')) {
      const args = isUpdate ? ['upgrade', spec.pkg] : ['install', spec.pkg]
      onProgress?.(`正在执行：pipx ${args.join(' ')}`)
      return spawnCollected('pipx', args)
    }
    if (process.platform === 'win32' && spec.fallbackPs1) {
      onProgress?.(`正在执行官方安装脚本：${spec.fallbackPs1}`)
      return spawnCollected('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `irm '${spec.fallbackPs1}' | iex`])
    }
    throw new Error(`未检测到 uv / pipx，请手动执行：pip install -U ${spec.pkg}`)
  }
  if (spec.kind === 'ps1') {
    if (process.platform !== 'win32') throw new Error(`当前非 Windows 环境，请按官方说明更新：${spec.homepage}`)
    onProgress?.(`正在执行官方安装/更新脚本：${spec.url}`)
    return spawnCollected('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `irm '${spec.url}' | iex`])
  }
  throw new Error(`该 Agent 使用独立发行包，请前往官方页面安装/更新：${spec.homepage}`)
}
