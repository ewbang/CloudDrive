/**
 * 七牛 KODO / 又拍云 USS 的 REST 客户端与适配器回归测试。
 * 本地起 mock HTTP 服务，覆盖签名、列举、分片上传、Range、复制/删除与预签名直链，
 * 不需要真实云账号、不产生外网流量。运行：node scripts/test-kodo-uss-rest.mjs
 */
import http from 'node:http'
import crypto from 'node:crypto'
import { QiniuClient } from '../server/storage/providers/qiniuClient.js'
import { UpyunClient } from '../server/storage/providers/upyunClient.js'

const AK = 'testAK', SK = 'testSK', BUCKET = 'testbucket'
const OPERATOR = 'operator123', PASSWORD = 'password123', SERVICE = 'myservice'
const md5 = s => crypto.createHash('md5').update(s, 'utf8').digest('hex')
const b64url = b => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_')
const hq = (secret, text) => b64url(crypto.createHmac('sha1', secret).update(text, 'utf8').digest())

let PORT = 0
const qiniuObjects = new Map()   // key -> Buffer
const qiniuBlocks = new Map()    // ctx -> Buffer
const upyunFiles = new Map()     // key -> Buffer
const upyunDirs = new Set([''])
const upyunMultipart = new Map()
const checks = []
const check = (name, ok, extra = '') => { checks.push({ name, ok, extra }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`) }

function readBody(req) {
  return new Promise(resolve => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
  })
}

let lastQiniuAuth = null, lastUpyunAuth = null

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`)
  const body = await readBody(req)
  const json = (obj, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }

  /* ---------------- 七牛 KODO ---------------- */
  if (u.pathname === '/list') {
    lastQiniuAuth = req.headers.authorization
    const prefix = u.searchParams.get('prefix') || ''
    const delimiter = u.searchParams.get('delimiter') || ''
    const items = [], prefixes = []
    const seen = new Set()
    for (const [key, buf] of qiniuObjects) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      if (delimiter && rest.includes('/')) {
        const d = prefix + rest.split('/')[0] + '/'
        if (!seen.has(d)) { seen.add(d); prefixes.push(d) }
      } else if (rest) items.push({ key, fsize: buf.length, putTime: String(Date.now() * 10000), mimeType: 'application/octet-stream', hash: 'fakehash' })
    }
    return json({ items, commonPrefixes: prefixes, marker: '' })
  }
  if (u.pathname.startsWith('/stat/')) {
    lastQiniuAuth = req.headers.authorization
    const key = Buffer.from(u.pathname.slice(6).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8').split(':').slice(1).join(':')
    const buf = qiniuObjects.get(key)
    if (!buf) return json({ error: 'no such key' }, 612)
    return json({ fsize: buf.length, putTime: String(Date.now() * 10000), mimeType: 'application/octet-stream', hash: 'fakehash' })
  }
  if (u.pathname === '/batch') {
    lastQiniuAuth = req.headers.authorization
    const ops = body.toString('utf8').split('&').map(s => decodeURIComponent(s.replace(/^op=/, '')))
    for (const op of ops) {
      const m = /^\/(delete|copy|move)\/([^/]+)(?:\/([^/]+))?/.exec(op)
      if (!m) continue
      const decode = s => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8').split(':').slice(1).join(':')
      if (m[1] === 'delete') qiniuObjects.delete(decode(m[2]))
      else { const from = decode(m[2]), to = decode(m[3]); qiniuObjects.set(to, qiniuObjects.get(from)); if (m[1] === 'move') qiniuObjects.delete(from) }
    }
    return json(ops.map(() => ({ code: 200 })))
  }
  if (u.pathname.startsWith('/mkblk/')) {
    const ctx = 'ctx' + qiniuBlocks.size
    qiniuBlocks.set(ctx, body)
    return json({ ctx, checksum: 'x', crc32: 0, offset: body.length, host: `http://127.0.0.1:${PORT}` })
  }
  if (u.pathname.startsWith('/mkfile/')) {
    const parts = u.pathname.split('/')
    const key = Buffer.from(parts[4].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    const ctxs = body.toString('utf8').split(',')
    qiniuObjects.set(key, Buffer.concat(ctxs.map(c => qiniuBlocks.get(c) || Buffer.alloc(0))))
    return json({ key, hash: 'fakehash' })
  }
  if (u.pathname === '/' && req.method === 'POST') {
    // multipart：只取 file 字段的字节
    const text = body.toString('latin1')
    const marker = '\r\n\r\n'
    const start = text.indexOf('name="file"')
    const payloadStart = text.indexOf(marker, start) + marker.length
    const payloadEnd = text.lastIndexOf('\r\n------CloudDrive')
    const file = body.subarray(payloadStart, payloadEnd > payloadStart ? payloadEnd : body.length)
    const keyM = /name="key"\r\n\r\n([^\r]+)/.exec(text)
    if (keyM) qiniuObjects.set(keyM[1], Buffer.from(file))
    return json({ key: keyM?.[1], hash: 'fakehash' })
  }
  if (u.searchParams.has('e') && req.method === 'GET') {
    const key = decodeURIComponent(u.pathname.slice(1))
    const buf = qiniuObjects.get(key)
    if (!buf) { res.writeHead(404); return res.end() }
    const token = u.searchParams.get('token')
    const urlNoToken = `http://${req.headers.host}${u.pathname}?e=${u.searchParams.get('e')}`
    const expected = `${AK}:${hq(SK, urlNoToken)}`
    check('七牛私有下载凭证签名', token === expected, token === expected ? '' : `got ${token}`)
    const range = req.headers.range
    if (range) {
      const [, s, e] = /bytes=(\d+)-(\d+)/.exec(range) || []
      const part = buf.subarray(Number(s), Number(e) + 1)
      res.writeHead(206, { 'Content-Type': 'application/octet-stream', 'Content-Range': `bytes ${s}-${e}/${buf.length}` })
      return res.end(part)
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
    return res.end(buf)
  }

  /* ---------------- 又拍云 USS ---------------- */
  if (u.pathname.startsWith(`/${SERVICE}`)) {
    lastUpyunAuth = req.headers.authorization
    const key = decodeURIComponent(u.pathname.slice(SERVICE.length + 2))
    const auth = req.headers.authorization || ''
    const date = req.headers.date || ''
    const expected = `UPYUN ${OPERATOR}:${crypto.createHmac('sha1', md5(PASSWORD)).update(`${req.method}&${u.pathname}&${date}`, 'utf8').digest('base64')}`
    if (auth !== expected) check('又拍云签名认证', false, `got ${auth} want ${expected}`)

    if (req.method === 'POST' && req.headers.folder === 'true') { upyunDirs.add(key); res.writeHead(200); return res.end() }

    if (req.method === 'HEAD') {
      const buf = upyunFiles.get(key)
      const isDir = !buf && (upyunDirs.has(key) || [...upyunDirs].some(d => d && d !== key && key.startsWith(d + '/')))
      if (!buf && !isDir) { res.writeHead(404); return res.end() }
      res.writeHead(200, {
        'x-upyun-file-type': isDir ? 'folder' : 'file',
        'x-upyun-file-size': String(buf?.length || 0),
        'x-upyun-file-date': String(Math.floor(Date.now() / 1000)),
        'content-type': 'application/octet-stream'
      })
      return res.end()
    }

    if (req.method === 'GET' && (u.pathname.endsWith('/') || upyunDirs.has(key))) {
      const prefix = key && !key.endsWith('/') ? key + '/' : key
      const names = new Map()
      for (const d of upyunDirs) {
        if (!d || !d.startsWith(prefix)) continue
        const rest = d.slice(prefix.length)
        if (rest) names.set(rest.split('/')[0], { name: rest.split('/')[0], type: 'folder', length: 0, last_modified: Math.floor(Date.now() / 1000) })
      }
      for (const [k, buf] of upyunFiles) {
        if (!k.startsWith(prefix)) continue
        const rest = k.slice(prefix.length)
        if (rest && !rest.includes('/')) names.set(rest, { name: rest, type: 'application/octet-stream', length: buf.length, last_modified: Math.floor(Date.now() / 1000) })
      }
      return json({ files: [...names.values()], iter: 'g2gCZAAEbmV4dGQAA2VvZg' })
    }

    if (req.method === 'GET') {
      const buf = upyunFiles.get(key)
      if (!buf) { res.writeHead(404); return res.end() }
      const range = req.headers.range
      if (range) {
        const [, s, e] = /bytes=(\d+)-(\d+)/.exec(range) || []
        const part = buf.subarray(Number(s), Number(e) + 1)
        res.writeHead(206, { 'Content-Type': 'application/octet-stream' })
        return res.end(part)
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      return res.end(buf)
    }

    if (req.method === 'PUT') {
      if (req.headers['x-upyun-multi-stage'] === 'initiate') {
        const uuid = 'uuid-' + upyunMultipart.size
        upyunMultipart.set(uuid, [])
        res.writeHead(204, { 'x-upyun-multi-uuid': uuid, 'x-upyun-next-part-id': '0' })
        return res.end()
      }
      if (req.headers['x-upyun-multi-stage'] === 'upload') {
        const uuid = req.headers['x-upyun-multi-uuid']
        const parts = upyunMultipart.get(uuid) || []
        parts[Number(req.headers['x-upyun-part-id'])] = body
        upyunMultipart.set(uuid, parts)
        res.writeHead(204, { 'x-upyun-multi-uuid': uuid, 'x-upyun-next-part-id': '-1' })
        return res.end()
      }
      if (req.headers['x-upyun-multi-stage'] === 'complete') {
        const parts = upyunMultipart.get(req.headers['x-upyun-multi-uuid']) || []
        upyunFiles.set(key, Buffer.concat(parts.filter(Boolean)))
        res.writeHead(201, { 'x-upyun-multi-uuid': req.headers['x-upyun-multi-uuid'] })
        return res.end()
      }
      if (req.headers['x-upyun-copy-source'] || req.headers['x-upyun-move-source']) {
        const src = (req.headers['x-upyun-copy-source'] || req.headers['x-upyun-move-source']).slice(SERVICE.length + 2)
        upyunFiles.set(key, upyunFiles.get(src))
        if (req.headers['x-upyun-move-source']) upyunFiles.delete(src)
        res.writeHead(200); return res.end()
      }
      upyunFiles.set(key, body)
      res.writeHead(200); return res.end()
    }

    if (req.method === 'DELETE') {
      upyunFiles.delete(key); upyunDirs.delete(key)
      res.writeHead(200); return res.end()
    }
  }

  res.writeHead(404); res.end('not found')
})

await new Promise(resolve => server.listen(0, '127.0.0.1', () => { PORT = server.address().port; resolve() }))
const HOST = `127.0.0.1:${PORT}`

/* ============ 七牛 KODO ============ */
const q = new QiniuClient({
  accessKey: AK, secretKey: SK, bucket: BUCKET, domain: HOST,
  rsHost: HOST, rsfHost: HOST, uploadHost: HOST, secure: false, isPrivate: true
})
const small = Buffer.from('hello kodo 七牛')
await q.uploadForm('docs/a.txt', small, small.length, 'text/plain')
check('七牛表单上传', qiniuObjects.get('docs/a.txt')?.equals(small))

const st = await q.stat('docs/a.txt')
check('七牛 stat 元数据', st && st.size === small.length, `size=${st?.size}`)

const lst = await q.list({ prefix: 'docs/', delimiter: '/' })
check('七牛一层列举', lst.items.length === 1 && lst.items[0].name === 'docs/a.txt', JSON.stringify(lst.items.map(o => o.name)))

const big = Buffer.alloc(4 * 1024 * 1024 + 12345, 0x5a)
const ctxs = []
for (let i = 0; i < big.length; i += 4 * 1024 * 1024) ctxs.push(await q.mkblk('docs/big.bin', big.subarray(i, Math.min(i + 4 * 1024 * 1024, big.length))))
await q.mkfile('docs/big.bin', big.length, 'application/octet-stream', ctxs)
check('七牛 mkblk/mkfile 分片上传', qiniuObjects.get('docs/big.bin')?.equals(big), `${ctxs.length} 块 / ${big.length} 字节`)

const dl = await q.download('docs/big.bin', { start: 100, end: 199 })
const dlc = []
for await (const c of dl.stream) dlc.push(c)
check('七牛 Range 下载（206）', dl.status === 206 && Buffer.concat(dlc).equals(big.subarray(100, 200)))

const url = q.downloadUrl('docs/a.txt', { expires: 600 })
check('七牛私有下载 URL 结构', url.includes(`?e=`) && url.includes('&token=' + AK + ':') && url.endsWith('=') === false || url.includes('&token='))

const probe = await q.probe()
check('七牛连接探测', probe.objects >= 1)

await q.copyKeys([['docs/a.txt', 'docs/copy.txt']])
check('七牛服务端复制', qiniuObjects.get('docs/copy.txt')?.equals(small))
await q.deleteKeys(['docs/copy.txt'])
check('七牛批量删除', !qiniuObjects.has('docs/copy.txt'))

{ // 管理凭证签名：用服务端收到的 Authorization 反推
  const path = '/list?bucket=testbucket&prefix=&limit=1'
  const expect = `Qiniu ${AK}:${hq(SK, `POST ${path}\nHost: ${HOST}\n\n`)}`
  await q.list({ limit: 1 })
  check('七牛管理凭证 v2 签名', lastQiniuAuth === expect, lastQiniuAuth === expect ? '' : `got ${lastQiniuAuth}`)
}

/* ============ 又拍云 USS ============ */
const up = new UpyunClient({
  service: SERVICE, operator: OPERATOR, password: PASSWORD,
  apiHost: HOST, domain: HOST, secure: false, publicAccess: false
})
await up.mkdir('photos')
check('又拍云创建真实目录', upyunDirs.has('photos'))

const small2 = Buffer.from('hello uss 又拍云')
await up.putSingle('photos/a.txt', small2, small2.length, 'text/plain')
check('又拍云单次 PUT 上传', upyunFiles.get('photos/a.txt')?.equals(small2))

const h = await up.head('photos/a.txt')
check('又拍云 HEAD 元数据', h && h.size === small2.length && !h.isDir)

const dir = await up.listDir('photos/')
check('又拍云目录列举', dir.entries.some(e => e.name === 'a.txt' && !e.isDir), JSON.stringify(dir.entries.map(e => e.name)))

const big2 = Buffer.alloc(33 * 1024 * 1024 + 77, 0xa5)
const uuid = await up.initiateMultipart('photos/big.bin', big2.length, 'application/octet-stream')
let partId = 0
for (let i = 0; i < big2.length; i += 4 * 1024 * 1024, partId++) {
  await up.uploadPart('photos/big.bin', uuid, partId, big2.subarray(i, Math.min(i + 4 * 1024 * 1024, big2.length)))
}
await up.completeMultipart('photos/big.bin', uuid)
check('又拍云断点续传分片上传', upyunFiles.get('photos/big.bin')?.equals(big2), `${partId} 片 / ${big2.length} 字节`)

const dl2 = await up.download('photos/big.bin', { start: 10, end: 29 })
const dl2c = []
for await (const c of dl2.stream) dl2c.push(c)
check('又拍云 Range 下载（206）', dl2.status === 206 && Buffer.concat(dl2c).equals(big2.subarray(10, 30)))

check('又拍云私有服务不生成外链', up.publicUrl('photos/a.txt') === null)
up.publicAccess = true
check('又拍云公开服务明文直链', up.publicUrl('photos/a.txt') === `http://${HOST}/photos/a.txt`)

await up.copyKeys([['photos/a.txt', 'photos/copy.txt']])
check('又拍云服务端复制', upyunFiles.get('photos/copy.txt')?.equals(small2))
await up.deleteKeys(['photos/copy.txt'])
check('又拍云删除', !upyunFiles.has('photos/copy.txt'))
const pr = await up.probe()
check('又拍云连接探测', pr.service === SERVICE)

server.close()
const failed = checks.filter(c => !c.ok)
console.log(`\n合计 ${checks.length} 项，失败 ${failed.length} 项`)
if (failed.length) { console.log('失败项:', failed.map(f => f.name).join('; ')); process.exit(1) }
