/**
 * 七牛分片直传 ETag 回归（纯 Node，无需服务/真实凭据）。
 *
 * 背景：七牛 v2 分片上传的 PUT /uploads/<id>/<n> 响应体是
 *   {"etag":"FqvtxHpe3j-rEzkImMUWDsmvu27D","md5":"..."}
 * 没有 ETag 响应头。旧代码只读 getResponseHeader('etag')，于是：
 *   1) 浏览器控制台报 "Refused to get unsafe header "etag""；
 *   2) ETag 为空，最后 completeMultipartUpload 失败。
 *
 * 本脚本验证：
 *   - 响应体里的 etag 能被读到，且完全不碰 getResponseHeader（杜绝控制台噪音）；
 *   - OSS / COS 那种「响应头暴露 ETag」的写法仍兼容；
 *   - 头未暴露时安全返回空串，不抛异常；
 *   - 完整 uploadFile 流程：七牛式分片响应 → complete 请求带上正确 etag。
 */
import assert from 'node:assert/strict'

let pass = 0, fail = 0
function ok(name, cond, extra = '') {
  cond ? pass++ : fail++
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`)
}

const unsafeCalls = []
const fakeXhr = ({ body = '', exposed = '', header = '', throwOnHeader = false } = {}) => ({
  responseText: body,
  getAllResponseHeaders: () => exposed,
  getResponseHeader(name) {
    unsafeCalls.push(name)
    if (throwOnHeader) throw new Error(`unsafe header: ${name}`)
    return header
  }
})

const { responseETag } = await import('../web/src/api/client.js')

console.log('\n[响应体优先：七牛 v2 分片]')
const qiniu = fakeXhr({
  body: '{"etag":"FqvtxHpe3j-rEzkImMUWDsmvu27D","md5":"4f4acc5d8c71f5fbf04dace00b5360c8"}',
  throwOnHeader: true
})
const before = unsafeCalls.length
ok('从 JSON 响应体读到 etag', responseETag(qiniu) === 'FqvtxHpe3j-rEzkImMUWDsmvu27D')
ok('没有调用 getResponseHeader（不会打印 unsafe header 警告）', unsafeCalls.length === before)

console.log('\n[响应头兜底：OSS / COS 暴露 ETag]')
const oss = fakeXhr({
  exposed: 'content-type: application/octet-stream\r\netag: "abc123"\r\nx-req-id: 1',
  header: '"abc123"'
})
ok('从已暴露的响应头读到 ETag', responseETag(oss) === '"abc123"')
const upper = fakeXhr({ exposed: 'ETag: upper-case', header: 'upper-case' })
ok('响应头名大小写不敏感', responseETag(upper) === 'upper-case')

console.log('\n[未暴露的响应头：安全跳过]')
const hidden = fakeXhr({ exposed: 'content-type: text/plain', throwOnHeader: true })
const beforeHidden = unsafeCalls.length
ok('返回空串而不抛异常', responseETag(hidden) === '')
ok('未暴露时不读取响应头', unsafeCalls.length === beforeHidden)
const nonJson = fakeXhr({ body: 'ok', exposed: 'etag: "from-header"', header: '"from-header"' })
ok('非 JSON 响应体继续读响应头', responseETag(nonJson) === '"from-header"')

console.log('\n[端到端：分片直传后 complete 收到七牛式 ETag]')
let completeBody = null
let directCalls = 0
let cancelCalls = 0
const jsonRes = data => ({
  ok: true, status: 200, headers: { get: () => 'application/json' }, clone() { return this },
  json: async () => data
})
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url)
  if (opts.method === 'DELETE' && /^\/api\/upload\/[^/]+$/.test(u)) { cancelCalls++; return jsonRes({ ok: true }) }
  if (u.includes('/api/upload/ticket/complete')) {
    completeBody = JSON.parse(opts.body)
    return jsonRes({ path: '/movie.bin' })
  }
  if (u.includes('/api/upload/ticket')) {
    return jsonRes({
      mode: 'multipart', method: 'PUT', ticketId: 'qiniu-ticket', path: '/movie.bin', size: 2,
      partSize: 1, uploadId: 'UPLOADID',
      parts: [0, 1].map(i => ({
        index: i, url: `http://up.qiniup.com/part/${i}`,
        headers: { Authorization: 'UpToken xxx', 'Content-Type': 'application/octet-stream' }, size: 1
      }))
    })
  }
  throw new Error(`未预期的 fetch: ${u} ${opts.method || 'GET'}`)
}
class MockXHR {
  constructor() { this.upload = {}; this.headers = {}; this.status = 200 }
  open(method, url) { this.method = method; this.url = url }
  setRequestHeader(k, v) { this.headers[k] = v }
  getAllResponseHeaders() { return 'content-type: application/json' }  // 七牛未暴露 ETag
  getResponseHeader() { throw new Error('Refused to get unsafe header "etag"') }
  send() {
    directCalls++
    const n = String(this.url).slice(-1)
    this.responseText = JSON.stringify({ etag: `qiniu-etag-${n}`, md5: 'x' })
    queueMicrotask(() => this.onload?.())
  }
  abort() { this.onabort?.() }
  addEventListener() {}
}
globalThis.XMLHttpRequest = MockXHR

const { uploadFile } = await import('../web/src/api/index.js')
const file = { size: 2, type: 'application/octet-stream', name: 'movie.bin', slice: (s, e) => Buffer.from([1, 2]).subarray(s, e) }
const result = await uploadFile({ file, path: '/', name: 'movie.bin', conflict: 'overwrite' })

ok('各分片都直传到对象存储', directCalls === 2)
ok('complete 请求已发出', !!completeBody)
ok('complete 带上两片 ETag（按前端分片顺序）',
  completeBody?.parts?.map(p => p.etag).join(',') === 'qiniu-etag-0,qiniu-etag-1',
  JSON.stringify(completeBody?.parts))
ok('未触发票据取消', cancelCalls === 0)
ok('上传返回服务器上报的路径', result?.path === '/movie.bin')

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
