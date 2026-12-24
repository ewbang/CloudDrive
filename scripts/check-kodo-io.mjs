/**
 * 七牛 KODO 读写链路回归（严格模拟真实 API 行为）。
 *
 * 与 test-kodo-uss-rest.mjs 的宽松 mock 不同，这里刻意复刻三条官方约束：
 *   1. /stat 只接受 GET，POST 返回 405「请求方式错误」；
 *   2. 上传域名与空间地域不符时返回 400 "incorrect region, please use <正确域名>"；
 *   3. 私有下载凭证对「不含 &token= 的完整 URL」验签，token 必须是最后一个参数。
 * 管理凭证 / 上传凭证 / 下载凭证都会用真实 HMAC-SHA1 校验，不是只看路径。
 *
 * 运行：node scripts/check-kodo-io.mjs
 * 不需要真实云账号、不产生外网流量。
 */
import http from 'node:http'
import crypto from 'node:crypto'
import { KodoAdapter, createKodoClient } from '../server/storage/KodoAdapter.js'

const AK = 'KODO-AK-123456', SK = 'KODO-SK-abcdefgh', BUCKET = 'clouddrive-test'
const b64url = b => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_')
const hmac = (secret, text) => b64url(crypto.createHmac('sha1', secret).update(text, 'utf8').digest())
const decodeEntry = s => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8').split(':').slice(1).join(':')

let P1 = 0, P2 = 0
const objects = new Map()   // key -> Buffer
const blocks = new Map()    // ctx -> Buffer
let autoCorrectedHost = ''
const checks = []
const check = (name, ok, extra = '') => {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`)
}

function readBody(req) {
  return new Promise(resolve => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
  })
}

/** 按官方管理凭证 v2 公式，从收到的真实请求重建期望签名。 */
function expectedManageAuth(req, pathWithQuery, body) {
  const host = req.headers.host
  const contentType = req.headers['content-type'] || ''
  let str = `${req.method} ${pathWithQuery}\nHost: ${host}`
  if (contentType) str += `\nContent-Type: ${contentType}`
  str += '\n\n'
  if (body.length && contentType !== 'application/octet-stream') str += body.toString('utf8')
  return `Qiniu ${AK}:${hmac(SK, str)}`
}

/** 校验上传凭证：scope 必须精确到 bucket:key。 */
function validUploadToken(token, key) {
  const m = /^([^:]+):([^:]+):(.+)$/.exec(String(token || ''))
  if (!m || m[1] !== AK) return false
  let policy
  try { policy = JSON.parse(Buffer.from(m[3].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) } catch { return false }
  return policy.scope === `${BUCKET}:${key}` && m[2] === hmac(SK, m[3])
}

const handler = async (req, res) => {
  const host = req.headers.host || ''
  const rawPath = req.url || '/'
  const u = new URL(rawPath, `http://${host}`)
  const body = await readBody(req)
  const json = (obj, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }

  /* 管理 API：只挂在 P1（rsHost / rsfHost / domain 都指向它） */
  const isManage = u.pathname === '/list' || u.pathname === '/batch' || u.pathname.startsWith('/stat/')
  if (isManage && req.headers.authorization !== expectedManageAuth(req, rawPath, body)) {
    return json({ error: 'bad token / signature mismatch' }, 401)
  }

  if (u.pathname === '/list') {
    if (req.method !== 'POST') return json({ error: 'request method error' }, 405)
    const prefix = u.searchParams.get('prefix') || ''
    const delimiter = u.searchParams.get('delimiter') || ''
    const items = [], prefixes = [], seen = new Set()
    for (const [key, buf] of objects) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      if (delimiter && rest.includes('/')) {
        const d = prefix + rest.split('/')[0] + '/'
        if (!seen.has(d)) { seen.add(d); prefixes.push(d) }
      } else if (rest) items.push({ key, fsize: buf.length, putTime: String(Date.now() * 10000), mimeType: 'text/plain', hash: 'fakehash' })
    }
    return json({ items, commonPrefixes: prefixes, marker: '' })
  }

  if (u.pathname.startsWith('/stat/')) {
    // 官方：GET /stat/<EncodedEntryURI>，POST 属于「非预期的请求方式」
    if (req.method !== 'GET') return json({ error: 'request method error' }, 405)
    const key = decodeEntry(u.pathname.slice(6))
    const buf = objects.get(key)
    if (!buf) return json({ error: 'no such file' }, 612)
    return json({ fsize: buf.length, putTime: String(Date.now() * 10000), mimeType: 'text/plain', hash: 'fakehash' })
  }

  if (u.pathname === '/batch') {
    if (req.method !== 'POST') return json({ error: 'request method error' }, 405)
    const ops = body.toString('utf8').split('&').map(s => decodeURIComponent(s.replace(/^op=/, '')))
    for (const op of ops) {
      const m = /^\/(delete|copy|move)\/([^/]+)(?:\/([^/]+))?/.exec(op)
      if (!m) continue
      if (m[1] === 'delete') objects.delete(decodeEntry(m[2]))
      else {
        const from = decodeEntry(m[2]), to = decodeEntry(m[3])
        objects.set(to, objects.get(from))
        if (m[1] === 'move') objects.delete(from)
      }
    }
    return json(ops.map(() => ({ code: 200 })))
  }

  /* 上传 API：P1 冒充「错误区域」，返回官方 400 并附上正确上传域名 */
  const isUpload = u.pathname === '/' || u.pathname.startsWith('/mkblk/') || u.pathname.startsWith('/mkfile/')
  if (isUpload && host === `127.0.0.1:${P1}`) {
    return json({ error: `incorrect region, please use 127.0.0.1:${P2}` }, 400)
  }

  if (u.pathname === '/' && req.method === 'POST') {
    const text = body.toString('latin1')
    const keyM = /name="key"\r\n\r\n([^\r]+)/.exec(text)
    const tokenM = /name="token"\r\n\r\n([^\r]+)/.exec(text)
    const key = keyM?.[1] || ''
    if (!tokenM || !validUploadToken(tokenM[1], key)) return json({ error: 'bad token' }, 401)
    const marker = '\r\n\r\n'
    const start = text.indexOf('name="file"')
    const payloadStart = text.indexOf(marker, start) + marker.length
    const payloadEnd = text.lastIndexOf('\r\n------CloudDrive')
    objects.set(key, body.subarray(payloadStart, payloadEnd > payloadStart ? payloadEnd : body.length))
    return json({ key, hash: 'fakehash' })
  }

  if (u.pathname.startsWith('/mkblk/')) {
    const ctx = 'ctx' + blocks.size
    blocks.set(ctx, body)
    return json({ ctx, checksum: 'x', crc32: 0, offset: body.length, host: `http://${host}` })
  }

  if (u.pathname.startsWith('/mkfile/')) {
    const parts = u.pathname.split('/')
    // mkfile 的 /key/<...> 是纯对象名，不带 bucket 前缀
    const key = Buffer.from(parts[4].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    const ctxs = body.toString('utf8').split(',')
    objects.set(key, Buffer.concat(ctxs.map(c => blocks.get(c) || Buffer.alloc(0))))
    return json({ key, hash: 'fakehash' })
  }

  /* 私有 / 公开下载：P1 */
  if (req.method === 'GET' || req.method === 'HEAD') {
    const key = decodeURIComponent(u.pathname.slice(1))
    const buf = objects.get(key)

    // 私有空间：对「不含 &token= 的完整 URL」验签，token 必须最后
    if (u.searchParams.has('token')) {
      const rawUrl = `http://${host}${rawPath}`
      const cut = rawUrl.lastIndexOf('&token=')
      const expected = `${AK}:${hmac(SK, cut > 0 ? rawUrl.slice(0, cut) : rawUrl)}`
      if (u.searchParams.get('token') !== expected) return json({ error: 'download token auth failed' }, 401)
      if (rawUrl.indexOf('&', cut + 7) !== -1) return json({ error: 'token not last' }, 401)
    }
    if (!buf) { res.writeHead(404); return res.end() }
    const range = req.headers.range
    if (range) {
      const m = /bytes=(\d+)-(\d+)/.exec(range)
      if (m) {
        const part = buf.subarray(Number(m[1]), Number(m[2]) + 1)
        res.writeHead(206, { 'Content-Type': 'text/plain', 'Content-Range': `bytes ${m[1]}-${m[2]}/${buf.length}` })
        return res.end(part)
      }
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    return res.end(req.method === 'HEAD' ? undefined : buf)
  }

  res.writeHead(404); res.end()
}

const s1 = http.createServer(handler)
const s2 = http.createServer(handler)
await new Promise(r => s1.listen(0, '127.0.0.1', r))
await new Promise(r => s2.listen(0, '127.0.0.1', r))
P1 = s1.address().port
P2 = s2.address().port

const host1 = `127.0.0.1:${P1}`
const creds = {
  accessKey: AK, secretKey: SK, bucket: BUCKET,
  domain: host1, region: '', uploadDomain: host1, apiDomain: host1,
  publicAccess: false, secure: false, prefix: ''
}
const mount = { path: '/kodo', type: 'kodo', ...creds }

function makeAdapter(overrides = {}) {
  return new KodoAdapter({ ...mount, ...overrides }, { kodo: { ...creds, ...overrides } })
}

try {
  /* 预置两个已有对象：模拟「列表能看到文件」 */
  objects.set('docs/a.txt', Buffer.from('hello qiniu'))
  objects.set('docs/中文 文件.txt', Buffer.from('中文内容'))

  const a = makeAdapter()
  await a.init()

  const list = await a.list('/docs')
  check('列举目录正常（POST /list 与管理凭证签名）', list.length === 2, `${list.length} 项`)

  /* ---- 修复前：stat 用 POST → 405，所有依赖 stat 的操作连锁失败 ---- */
  let st = null, statErr = null
  try { st = await a.stat('/docs/a.txt') } catch (err) { statErr = err }
  check('stat 命中已有文件（必须用 GET /stat）', !!st && !st.isDir && st.size === 11,
    st ? `size=${st.size}` : (statErr?.message || '返回 null'))

  let read = null, readErr = null
  try { read = await a.read('/docs/a.txt') } catch (err) { readErr = err }
  let readBytes = ''
  if (read) for await (const c of read.stream) readBytes += c.toString('utf8')
  check('预览/下载读取文件内容（依赖 stat）', readBytes === 'hello qiniu',
    readBytes ? JSON.stringify(readBytes) : (readErr?.message || '无内容'))

  let ranged = null, rangeErr = null
  try { ranged = await a.read('/docs/a.txt', { start: 6, end: 10 }) } catch (err) { rangeErr = err }
  let rangeBytes = ''
  if (ranged) for await (const c of ranged.stream) rangeBytes += c.toString('utf8')
  check('Range 预览（视频拖拽）返回 206 区间', rangeBytes === 'qiniu',
    rangeBytes ? JSON.stringify(rangeBytes) : (rangeErr?.message || '无内容'))

  /* ---- 中文 key 的私有下载凭证 ---- */
  let cnBytes = '', cnErr = null
  try {
    const r = await a.read('/docs/中文 文件.txt')
    for await (const c of r.stream) cnBytes += c.toString('utf8')
  } catch (err) { cnErr = err }
  check('中文/空格文件名下载凭证签名正确', cnBytes === '中文内容',
    cnBytes ? JSON.stringify(cnBytes) : (cnErr?.message || '无内容'))

  /* ---- 修复前：上传域名地域不匹配 → 400 incorrect region ---- */
  let uploaded = null, uploadErr = null
  try { uploaded = await a.write('/docs/new.txt', Buffer.from('new content')) } catch (err) { uploadErr = err }
  check('上传新文件成功（自动纠正 incorrect region）', !!uploaded && objects.get('docs/new.txt')?.toString() === 'new content',
    uploaded ? `size=${uploaded.size}` : (uploadErr?.message || '未发出或失败'))
  if (a.client?.uploadHost && a.client.uploadHost !== host1) autoCorrectedHost = a.client.uploadHost
  check('上传域名已自动切换到空间所属区域', autoCorrectedHost === `127.0.0.1:${P2}`,
    autoCorrectedHost || '未切换')

  /* ---- 大文件分片 ---- */
  const big = Buffer.alloc(4 * 1024 * 1024 + 12345, 0x5a)
  let bigOk = false, bigErr = null
  try { await a.write('/docs/big.bin', big) } catch (err) { bigErr = err }
  bigOk = objects.get('docs/big.bin')?.equals(big) === true
  check('大于 4MB 走 mkblk/mkfile 分片上传', bigOk, bigOk ? `${big.length} 字节` : (bigErr?.message || '未成功'))

  /* ---- 直链 ---- */
  let url = ''
  try { url = await a.presignedUrl('/docs/a.txt', { download: true, filename: 'a.txt' }) } catch { /* noop */ }
  const privateOk = /^http:\/\/.+e=\d+.*&token=/.test(url) && url.indexOf('token=') > url.indexOf('attname=')
  check('私有空间直链带 e 与 token，且 token 在最后', privateOk, url.slice(0, 120))

  const pub = makeAdapter({ publicAccess: true })
  await pub.init()
  let pubUrl = ''
  try { pubUrl = await pub.presignedUrl('/docs/a.txt', { download: true, filename: 'a.txt' }) } catch { /* noop */ }
  check('公开空间直链不附带签名参数', !!pubUrl && !pubUrl.includes('token=') && !pubUrl.includes('?e='), pubUrl.slice(0, 120))

  /* ---- 端到端探测 ---- */
  let probe = null, probeErr = null
  try { probe = await a.client.probe() } catch (err) { probeErr = err }
  check('probe 真实验证写入 / 读取 / 下载 / 删除',
    !!probe && probe.writable === true && probe.readable === true && probe.deletable === true,
    probe ? JSON.stringify(probe) : (probeErr?.message || '失败'))

  /* ---- 错误翻译 ---- */
  const qmod = await import('../server/storage/providers/qiniuClient.js')
  const describe = qmod.describeQiniuError || (() => null)
  const mkErr = (status, body) => ({ status, body, message: body })
  check('405 翻译成「请求方式错误」', /GET|请求方式|方法/i.test(describe(mkErr(405, '{"error":"request method error"}')) || ''),
    describe(mkErr(405, '{"error":"request method error"}')) || '(未翻译)')
  check('incorrect region 点名地域与上传域名', /地域|上传域名|区域/i.test(describe(mkErr(400, '{"error":"incorrect region, please use up-z1.qiniup.com"}')) || ''),
    describe(mkErr(400, '{"error":"incorrect region, please use up-z1.qiniup.com"}')) || '(未翻译)')
  check('401 bad token 点名上传凭证', /上传凭证|token|密钥/i.test(describe(mkErr(401, '{"error":"bad token"}')) || ''),
    describe(mkErr(401, '{"error":"bad token"}')) || '(未翻译)')

  /* ---- 独立客户端：签名仍与官方公式一致 ---- */
  const c = createKodoClient(creds)
  const signed = c.downloadUrl('docs/a.txt', { expires: 600 })
  const cut = signed.lastIndexOf('&token=')
  check('下载凭证对完整 URL 签名（官方公式）',
    signed.slice(cut + 7) === `${AK}:${hmac(SK, signed.slice(0, cut))}`)
} catch (err) {
  check('脚本执行未中断', false, err?.stack || String(err))
} finally {
  s1.close(); s2.close()
  const failed = checks.filter(c => !c.ok).length
  console.log(`\n合计 ${checks.length} 项，失败 ${failed} 项`)
  if (failed) process.exitCode = 1
}
