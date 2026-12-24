/**
 * 直传失败的回归测试（纯 Node，不需要真实服务）。
 *
 * 约定：云存储直传失败【不回落到服务器中转】——回落会占用服务器带宽，违背直传初衷。
 * 桶没配 CORS 时浏览器 PUT 预检被拒（XHR onerror、status 0），必须：
 *   - 抛出 CORS_NOT_CONFIGURED，提示用户去配跨域，而不是笼统的「网络错误」
 *   - 取消票据（不在云端留下未完成的分片）
 *   - 绝不向服务器发送文件体
 *   - 用户主动取消时仍抛 ABORTED
 */
import assert from 'node:assert/strict'

const calls = { ticket: 0, direct: 0, relay: 0, cancel: 0, complete: 0 }
let relayBytes = 0
const jsonRes = data => ({
  ok: true, status: 200, headers: { get: () => 'application/json' }, clone() { return this },
  json: async () => data
})

globalThis.fetch = async (url, opts = {}) => {
  const u = String(url)
  // 先判 DELETE：取消票据的路径 /api/upload/ticket-1 也包含 /api/upload/ticket
  if (opts.method === 'DELETE' && /^\/api\/upload\/[^/]+$/.test(u)) {
    calls.cancel++
    return jsonRes({ ok: true })
  }
  if (u.includes('/api/upload/ticket/complete')) {
    calls.complete++
    return jsonRes({ path: '/a.bin' })
  }
  if (u.includes('/api/upload/ticket')) {
    calls.ticket++
    return jsonRes({
      mode: 'single', method: 'PUT', url: 'http://mock-object-storage.invalid/cors-fail',
      headers: { 'Content-Type': 'application/octet-stream' },
      ticketId: 'ticket-1', path: '/a.bin', size: 2048
    })
  }
  throw new Error(`未预期的 fetch: ${u} ${opts.method || 'GET'}`)
}

class MockXHR {
  constructor() { this.upload = {}; this.headers = {}; this.status = 0; this.responseText = '{}' }
  open(method, url) { this.method = method; this.url = url }
  setRequestHeader(k, v) { this.headers[k] = v }
  getResponseHeader() { return '' }
  send(body) {
    if (String(this.url).includes('cors-fail')) {
      calls.direct++
      queueMicrotask(() => this.onerror?.())
      return
    }
    // 任何发往本站的请求都算「回落中转」，此路径下不应出现
    calls.relay++
    relayBytes += body.size ?? body.length ?? 0
    this.status = 200
    this.responseText = '{}'
    queueMicrotask(() => this.onload?.())
  }
  abort() { this.onabort?.() }
  addEventListener() {}
}
globalThis.XMLHttpRequest = MockXHR

const { uploadFile } = await import('../web/src/api/index.js')
const { ApiError } = await import('../web/src/api/client.js')
const origWarn = console.warn
console.warn = () => {}

const payload = Buffer.alloc(2048, 0x5a)
const makeFile = () => ({
  size: payload.length, type: 'application/octet-stream', name: 'a.bin',
  slice: (s = 0, e = payload.length) => payload.subarray(s, e)
})

function ok(name, cond) {
  console.log(`  ${cond ? '✓' : '✗'} ${name}`)
  if (!cond) process.exitCode = 1
}

console.log('\n[直传遇 CORS 失败]')
let corsErr = null
try {
  await uploadFile({ file: makeFile(), path: '/', name: 'a.bin', conflict: 'overwrite' })
} catch (e) { corsErr = e }
ok('签发了直传票据', calls.ticket === 1)
ok('直传请求确实发出', calls.direct === 1)
ok('抛出 CORS_NOT_CONFIGURED', corsErr instanceof ApiError && corsErr.code === 'CORS_NOT_CONFIGURED')
ok('提示语明确说跨域未配置', /跨域|CORS/.test(corsErr?.message || ''))
ok('失败票据被取消（不残留云端分片）', calls.cancel === 1)
ok('绝不回落到服务器中转（零字节文件体）', calls.relay === 0 && relayBytes === 0)
ok('未误调直传完成确认', calls.complete === 0)

console.log('\n[用户取消不回落]')
Object.assign(calls, { ticket: 0, direct: 0, relay: 0, cancel: 0, complete: 0 })
const prevSend = MockXHR.prototype.send
MockXHR.prototype.send = function (body) {
  if (String(this.url).includes('cors-fail')) {
    calls.direct++
    queueMicrotask(() => this.onabort?.())
    return
  }
  return prevSend.call(this, body)
}
let canceled = false
try {
  await uploadFile({ file: makeFile(), path: '/', name: 'a.bin', conflict: 'overwrite', signal: new AbortController().signal })
} catch (e) {
  canceled = e instanceof ApiError && e.code === 'ABORTED'
}
ok('取消后抛出 ABORTED', canceled)
ok('取消后没有走中继', calls.relay === 0)
ok('取消后票据仍被清理', calls.cancel === 1)

console.warn = origWarn
console.log(`\n结果：${process.exitCode ? '有失败项' : '全部通过'}`)
