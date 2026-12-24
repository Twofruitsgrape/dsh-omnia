import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

export function omniaRoot() {
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'omnia')
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJsonAtomic(file, value) {
  ensureDir(path.dirname(file))
  const temp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), 'utf8')
  let lastError
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.renameSync(temp, file)
      return
    } catch (error) {
      lastError = error
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) break
      // Windows can transiently refuse replacing a file another local reader has open.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1))
    }
  }
  try {
    fs.copyFileSync(temp, file)
    try { fs.unlinkSync(temp) } catch {}
  } catch (error) {
    try { fs.unlinkSync(temp) } catch {}
    throw lastError || error
  }
}

export function newId(prefix, bytes = 5) {
  return `${prefix}-${crypto.randomBytes(bytes).toString('hex')}`
}

export function nowIso() {
  return new Date().toISOString()
}

export function clip(text, max = 24000) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, max)}\n…[truncated ${value.length - max} chars]` : value
}

export function uniqueStrings(values) {
  return [...new Set(values.filter((v) => typeof v === 'string' && v.length > 0))]
}

export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export class JsonStore {
  constructor(file, defaults) {
    this.file = file
    this.defaults = defaults
    this.data = { ...structuredClone(defaults), ...readJson(file, {}) }
    this.timer = null
  }

  saveNow() {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    writeJsonAtomic(this.file, this.data)
  }

  save() {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      try {
        writeJsonAtomic(this.file, this.data)
      } catch {
        // A later explicit save or the next mutation retries persistence.
      }
    }, 120)
    this.timer.unref?.()
  }
}
