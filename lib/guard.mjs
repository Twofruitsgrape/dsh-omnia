import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { ensureDir, omniaRoot } from './store.mjs'

/**
 * Conservative account-safety guard. Omnia never reads, copies, refreshes or
 * rotates native credentials and never retries provider failures. It serializes
 * calls for one provider both inside this host process AND across multiple DSH
 * windows/processes via a lightweight local lockfile + shared cooldown stamp,
 * so a team or several DSH sessions cannot burst one subscription account.
 */
const tails = new Map()
const lastEndedAt = new Map()

const STALE_LOCK_MS = 5 * 60 * 1000
const LOCK_POLL_MS = 60

function minimumGapMs() {
  const configured = Number(process.env.OMNIA_PROVIDER_MIN_GAP_MS)
  return Number.isFinite(configured) && configured >= 0 ? configured : 1500
}

function lockDir() {
  const custom = process.env.OMNIA_LOCK_DIR
  return ensureDir(custom || path.join(omniaRoot(), 'locks'))
}

function lockPaths(key) {
  const digest = crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 20)
  const dir = lockDir()
  return {
    lockFile: path.join(dir, `${digest}.lock`),
    lastFile: path.join(dir, `${digest}.last`),
  }
}

function abortError() {
  return Object.assign(new Error('cancelled'), { code: 'ABORTED' })
}

function delay(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return }
    const onAbort = () => { clearTimeout(timer); reject(abortError()) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function readLastTimestamp(lastFile, key) {
  const inMemory = lastEndedAt.get(key) || 0
  let onDisk = 0
  try {
    const raw = fs.readFileSync(lastFile, 'utf8').trim()
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed > 0) onDisk = parsed
  } catch {}
  return Math.max(inMemory, onDisk)
}

function writeLastTimestamp(lastFile, key, value) {
  lastEndedAt.set(key, value)
  try {
    const tmp = `${lastFile}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, String(value), 'utf8')
    try { fs.renameSync(tmp, lastFile) } catch {
      fs.writeFileSync(lastFile, String(value), 'utf8')
      try { fs.unlinkSync(tmp) } catch {}
    }
  } catch {}
}

function tryAcquireFileLock(lockFile) {
  try {
    const fd = fs.openSync(lockFile, 'wx')
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8')
    fs.closeSync(fd)
    return true
  } catch (error) {
    if (error?.code !== 'EEXIST') return false
    try {
      const raw = fs.readFileSync(lockFile, 'utf8')
      const info = JSON.parse(raw)
      const age = Date.now() - Number(info?.at || 0)
      if (!isPidAlive(Number(info?.pid)) || age > STALE_LOCK_MS) {
        try { fs.unlinkSync(lockFile) } catch {}
      }
    } catch {
      try {
        const stat = fs.statSync(lockFile)
        if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) fs.unlinkSync(lockFile)
      } catch {}
    }
    return false
  }
}

async function acquireFileLock(lockFile, signal) {
  while (true) {
    if (signal?.aborted) throw abortError()
    if (tryAcquireFileLock(lockFile)) return
    await delay(LOCK_POLL_MS, signal)
  }
}

function releaseFileLock(lockFile) {
  try {
    const raw = fs.readFileSync(lockFile, 'utf8')
    const info = JSON.parse(raw)
    if (Number(info?.pid) === process.pid) fs.unlinkSync(lockFile)
  } catch {}
}

export async function withProviderSlot(key, signal, task) {
  const previous = tails.get(key) || Promise.resolve()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const queued = previous.then(() => gate)
  tails.set(key, queued)
  await previous
  let fileLocked = false
  let paths = null
  try {
    if (process.env.OMNIA_DISABLE_FILE_LOCK !== '1') {
      try {
        paths = lockPaths(key)
        await acquireFileLock(paths.lockFile, signal)
        fileLocked = true
      } catch (error) {
        if (error?.code === 'ABORTED') throw error
        // If lock dir is unwritable, fall back to in-process serialization only.
        fileLocked = false
      }
    }
    const last = paths ? readLastTimestamp(paths.lastFile, key) : (lastEndedAt.get(key) || 0)
    const elapsed = Date.now() - last
    await delay(Math.max(0, minimumGapMs() - elapsed), signal)
    if (signal?.aborted) throw abortError()
    return await task()
  } finally {
    const now = Date.now()
    if (paths) writeLastTimestamp(paths.lastFile, key, now)
    else lastEndedAt.set(key, now)
    if (fileLocked && paths) releaseFileLock(paths.lockFile)
    release()
    if (tails.get(key) === queued) tails.delete(key)
  }
}

/**
 * Normalize vendor failures for DSH. Rate-limit, authentication, exhausted
 * quota and network failures get explicit non-retryable codes; Omnia itself
 * never schedules another attempt. The native CLI's own internal retry policy
 * remains outside Omnia's control.
 */
export function classifyProviderError(error) {
  if (error?.code === 'ABORTED') return error
  const raw = String(error?.message || error || 'Unknown provider error')
  const lower = raw.toLowerCase()
  const code = /(^|\D)429(\D|$)|too many requests|rate.?limit|请求过于频繁|限流/.test(lower) ? 'PROVIDER_RATE_LIMITED'
    : /quota|billing|credit|insufficient|usage limit|plan limit|余额|额度|超出.*限额/.test(lower) ? 'PROVIDER_QUOTA_EXHAUSTED'
      : /not logged in|please sign in|please login|must specify the .*_api_key|api key|unauthori[sz]ed|authentication|login required|not authenticated|invalid credentials|401|403/.test(lower) ? 'PROVIDER_AUTH_REQUIRED'
        : /timed out|timeout|econnrefused|enotfound|network|fetch failed|socket|connection reset/.test(lower) ? 'PROVIDER_NETWORK'
          : error?.code || 'OMNIA_RUNTIME_ERROR'
  const prefix = {
    PROVIDER_RATE_LIMITED: '账号或模型触发限流，Omnia 不会自动重试；请稍后再试。',
    PROVIDER_QUOTA_EXHAUSTED: '账号额度或订阅额度已用尽，Omnia 不会自动重试或切换账号；请检查原生账号状态。',
    PROVIDER_AUTH_REQUIRED: '原生 CLI 登录或凭据不可用；请在该 Agent 自己的终端完成官方登录。',
    PROVIDER_NETWORK: '原生 CLI 网络请求失败；Omnia 不会循环重试。',
  }[code]
  return Object.assign(new Error(prefix ? `${prefix}\n${raw.slice(0, 1800)}` : raw), { code, cause: error })
}
