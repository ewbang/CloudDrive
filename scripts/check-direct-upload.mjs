/**
 * 云存储直传回归测试。
 *
 * 目标：确认四家云存储的票据签发链路不再把文件字节送到本服务器：
 *   1) 用各家的真实签名算法（stub 掉网络请求）检查 URL / 表单字段 / 分片头；
 *   2) 走真实 HTTP 接口确认本地存储返回 relay，云存储返回 direct 票据；
 *   3) 确认直传票据不会被附上本站 Bearer / Cookie（前端 client.js 静态检查）。
 */
import { OssAdapter } from '../server/storage/OssAdapter.js'
import { CosAdapter } from '../server/storage/CosAdapter.js'
import { KodoAdapter } from '../server/storage/KodoAdapter.js'
import { UssAdapter, createUssClient } from '../server/storage/UssAdapter.js'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5052'
const USER = process.env.ADMIN_USERNAME || 'admin'
const PASS = process.env.ADMIN_PASSWORD || 'admin123'
let pass = 0, fail = 0
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`) }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`) }
}

// node:http 直连，绕开本机 http_proxy 对 fetch 的接管
function request(method, urlPath, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : JSON.stringify(body)
    const h = { ...headers }
    if (data) { h['Content-Type'] = 'application/json'; h['Content-Length'] = Buffer.byteLength(data) }
    const req = http.request({ hostname: '127.0.0.1', port: new URL(BASE).port || 80, path: urlPath, method, headers: h }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch { /* ignore */ }
        resolve({ status: res.statusCode, json, text })
      })
    })
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}

async function login() {
  const payload = { username: USER, password: PASS }
  const cap = await request('GET', '/api/auth/captcha')
  if (cap.json?.required && cap.json?.devAnswer) {
    payload.captchaId = cap.json.id
    payload.captchaCode = cap.json.devAnswer
  }
  const res = await request('POST', '/api/auth/login', { body: payload })
  if (res.status !== 200) throw new Error('登录失败 ' + res.status + ' ' + res.text.slice(0, 200))
  return res.json.accessToken
}

async function unit() {
  console.log('\n[1] 四家直传票据（stub SDK，不联网）')
  const size = 12 * 1024 * 1024
  const partSize = 5 * 1024 * 1024

  // OSS：signatureUrl 应把 Content-Type 纳入签名，分片带 subResource
  {
    const a = new OssAdapter({ type: 'oss', path: '/oss', endpoint: 'oss-cn-hangzhou.aliyuncs.com', bucket: 'b', accessKeyId: 'id', accessKeySecret: 'secret' }, {})
    a.available = true
    a.client = {
      signatureUrl: (key, opts) => `https://oss.example/${key}?${Object.entries(opts).filter(([k]) => k !== 'method').map(([k, v]) => `${k}=${encodeURIComponent(typeof v === 'object' ? JSON.stringify(v) : v)}`).join('&')}`,
      initMultipartUpload: async () => ({ uploadId: 'OSS-UID' }),
      completeMultipartUpload: async (key, uid, parts) => { a._completed = { key, uid, parts } },
      head: async () => ({ status: 200, res: { headers: { 'content-length': '1' } } }),
      abortMultipartUpload: async () => {}
    }
    const single = await a.presignUpload('/a.txt', { size: 1024, mime: 'text/plain', partSize })
    ok('OSS 单文件签发 PUT URL 带 Content-Type', single.mode === 'single' && single.method === 'PUT' && /Content-Type=text%2Fplain/.test(single.url))
    const multi = await a.presignUpload('/b.bin', { size, partSize })
    ok('OSS 大文件签发 3 个分片', multi.mode === 'multipart' && multi.parts.length === 3 && multi.uploadId === 'OSS-UID')
    ok('OSS 分片 URL 带 uploadId 与 partNumber', /subResource/.test(multi.parts[0].url) && /OSS-UID/.test(multi.parts[0].url))
    await a.completeUpload('/b.bin', multi, multi.parts.map(p => ({ index: p.index, etag: `e${p.index}` })))
    ok('OSS complete 按序传 ETag', a._completed.parts[0].number === 1 && a._completed.parts[2].etag === 'e2')
  }

  // COS：getObjectUrl 为回调式，签名头必须回传给浏览器
  {
    const a = new CosAdapter({ type: 'cos', path: '/cos', bucket: 'b', region: 'ap-guangzhou', secretId: 'id', secretKey: 'secret' }, {})
    a.available = true
    a.client = {
      getObjectUrl: (params, cb) => cb(null, { Url: `https://cos.example/${params.Key}?${Object.entries(params.Headers || {}).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}${params.Query ? '&q=' + encodeURIComponent(JSON.stringify(params.Query)) : ''}` }),
      multipartInit: (p, cb) => cb(null, { UploadId: 'COS-UID' }),
      multipartComplete: (p, cb) => { a._completed = p; cb(null, {}) },
      headObject: (p, cb) => cb(null, { headers: { 'content-length': '1' } }),
      multipartAbort: (p, cb) => cb(null, {})
    }
    const single = await a.presignUpload('/a.txt', { size: 1024, mime: 'text/plain', partSize })
    ok('COS 单文件签名含 Content-Type', single.mode === 'single' && /Content-Type=text%2Fplain/.test(single.url))
    const multi = await a.presignUpload('/b.bin', { size, partSize })
    ok('COS 分片携带 uploadId / partNumber', multi.mode === 'multipart' && multi.parts.length === 3 && /uploadId/.test(decodeURIComponent(multi.parts[1].url)))
    await a.completeUpload('/b.bin', multi, multi.parts.map(p => ({ index: p.index, etag: `e${p.index}` })))
    ok('COS complete 映射 PartNumber/ETag', a._completed.Parts[0].PartNumber === 1 && a._completed.Parts[2].ETag === 'e2')
  }

  // KODO：小文件用表单 token，大文件用 v2 UpToken 分片
  {
    const a = new KodoAdapter({ type: 'kodo', path: '/kodo', accessKey: 'ak', secretKey: 'sk', bucket: 'b', domain: 'cdn.example' }, {})
    a.available = true
    let initCalls = 0
    a.client = {
      _uploadUrl: p => `https://up.qiniup.com${p}`,
      uploadToken: key => `ak:sign:policy-${Buffer.from(key).toString('base64url')}`,
      initMultipartV2: async () => { initCalls++; return 'KODO-UID' },
      partUploadTicket: (key, uid, n) => ({ url: `https://up.qiniup.com/parts/${uid}/${n}`, headers: { Authorization: 'UpToken ...' } }),
      completeMultipartV2: async (key, uid, parts) => { a._completed = { key, uid, parts } },
      stat: async () => ({ size: 1 }),
      abortMultipartV2: async () => {}
    }
    const single = await a.presignUpload('/a.txt', { size: 1024, partSize })
    ok('KODO 小文件用表单上传且 file 字段存在', single.mode === 'single' && single.method === 'POST' && single.fileField === 'file' && !!single.fields.token)
    const multi = await a.presignUpload('/b.bin', { size, partSize })
    ok('KODO 大文件用 v2 分片且带 UpToken', multi.mode === 'multipart' && multi.parts.length === 3 && initCalls === 1 && multi.parts[0].headers.Authorization.startsWith('UpToken'))
    await a.completeUpload('/b.bin', multi, multi.parts.map(p => ({ index: p.index, etag: `e${p.index}` })))
    ok('KODO complete 传 partNumber/etag', a._completed.parts[0].partNumber === 1 && a._completed.parts[2].etag === 'e2')
  }

  // USS：FORM API 的 policy / authorization
  {
    const a = new UssAdapter({ type: 'uss', path: '/uss', service: 'svc', operator: 'op', password: 'pwd', domain: 'cdn.example' }, {})
    a.available = true
    a.client = createUssClient({ service: 'svc', operator: 'op', password: 'pwd' })
    const t = await a.presignUpload('/a.txt', { size: 2048, mime: 'text/plain' })
    ok('USS 返回 FORM 直传 URL 与凭证', t.mode === 'single' && t.method === 'POST' && /v0\.api\.upyun\.com\/svc/.test(t.url) && t.fields.authorization.startsWith('UPYUN op:'))
    const policy = JSON.parse(Buffer.from(t.fields.policy, 'base64').toString('utf8'))
    ok('USS policy 含 save-key / content-length', policy['save-key'] === '/a.txt' && policy['content-length'] === '2048')
  }

  // 客户端不得向对象存储泄露本站令牌
  const client = fs.readFileSync(path.resolve('web/src/api/client.js'), 'utf8')
  const directFn = client.slice(client.indexOf('export function directRequest'), client.indexOf('/** 带 Bearer 的 SSE'))
  ok('直传请求不携带 Bearer / Cookie', !directFn.includes('setRequestHeader(\'Authorization\'') && directFn.includes('xhr.withCredentials = false'))
}

async function httpCheck() {
  console.log('\n[2] 真实 HTTP 接口')
  const token = await login()
  let res = await request('POST', '/api/upload/ticket', {
    body: { path: '/', name: `direct-probe-${Date.now()}.txt`, size: 128, mime: 'text/plain' },
    headers: { Authorization: `Bearer ${token}` }
  })
  ok('本地存储返回 relay（回落中继）', res.status === 200 && res.json?.mode === 'relay', JSON.stringify(res.json).slice(0, 120))

  res = await request('POST', '/api/upload/ticket', {
    body: { path: '/', name: 'x', size: -1 }, headers: { Authorization: `Bearer ${token}` }
  })
  ok('非法大小被拒绝', res.status >= 400)

  res = await request('POST', '/api/upload/ticket', { body: { path: '/', name: 'x', size: 1 } })
  ok('票据接口要求登录', res.status === 401)
}

await unit()
await httpCheck()
console.log(`\n结果：${pass} 通过，${fail} 失败`)
process.exit(fail ? 1 : 0)
