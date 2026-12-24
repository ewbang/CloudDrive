/**
 * 结构化日志（JSON Lines 输出到 stdout/stderr）。
 * 设计要点：
 *  • 通过 AsyncLocalStorage 在请求生命周期内透传 requestId，便于串联一次请求的所有日志；
 *  • scrub() 在输出前把 password / token / secret 等敏感字段替换为 [REDACTED]，
 *    避免凭据被写进日志文件造成泄露；
 *  • audit() 用于关键操作（登录、上传、分享、删除）留痕，便于事后审计。
 */
import { AsyncLocalStorage } from 'node:async_hooks'

const store = new AsyncLocalStorage()

export const requestContext = {
  run(requestId, fn) {
    return store.run({ requestId, meta: {} }, fn)
  },
  getRequestId() {
    return store.getStore()?.requestId ?? null
  },
  addMeta(key, value) {
    const ctx = store.getStore()
    if (ctx) ctx.meta[key] = value
  }
}

const SENSITIVE = /^(password|passwd|pwd|token|accessToken|refreshToken|secret|authorization|cookie|accessKeySecret|apiKey)$/i

function scrub(meta) {
  if (!meta || typeof meta !== 'object') return {}
  const out = {}
  for (const [k, v] of Object.entries(meta)) {
    if (SENSITIVE.test(k)) out[k] = '[REDACTED]'
    else if (v instanceof Error) out[k] = { name: v.name, message: v.message }
    else out[k] = v
  }
  return out
}

function emit(level, message, meta = {}) {
  const record = {
    ts: new Date().toISOString(),
    level,
    msg: message,
    requestId: requestContext.getRequestId(),
    ...scrub(meta)
  }
  const line = JSON.stringify(record)
  if (level === 'error') process.stderr.write(line + '\n')
  else process.stdout.write(line + '\n')
}

export const logger = {
  debug: (msg, meta) => { if (process.env.DEBUG === '1') emit('debug', msg, meta) },
  info: (msg, meta) => emit('info', msg, meta),
  warn: (msg, meta) => emit('warn', msg, meta),
  error: (msg, meta) => emit('error', msg, meta),
  audit(event, meta = {}) {
    emit('info', `audit:${event}`, { audit: true, ...meta })
  }
}
