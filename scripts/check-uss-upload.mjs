/**
 * 又拍云 USS 上传链路回归：「能读取文件、但上传失败」专项。
 *
 * 与 test-kodo-uss-rest.mjs 的区别是这里**严格模拟真实 USS 行为**：
 *   • 列举一个不存在的目录 → 404 / 40400001 file or directory not found
 *     （真实服务如此，早期 mock 一律回 200 空列表，因此漏掉了这个故障）
 *   • 操作员权限分「可读取 / 可写入 / 可删除」，只读操作员 PUT 返回
 *     401 / 40100017 user need permission
 *
 * 覆盖的典型故障：上传新文件时 ObjectStorageAdapter.stat() 会把「文件名/」
 * 当成目录前缀去列举，真实 USS 返回 404，旧实现直接抛错，请求根本到不了 PUT；
 * 而读取已有文件时 stat() 命中 HEAD 提前返回，所以「读得到、传不了」。
 *
 * 运行：node scripts/check-uss-upload.mjs（纯本地 mock，不需要云账号）
 */
import http from 'node:http'
import crypto from 'node:crypto'
import { UssAdapter } from '../server/storage/UssAdapter.js'
import { friendlyRestError } from '../server/features/site/cloudSettings.utils.js'

// 动态导入 + 容错：让本脚本在修复前的代码上也能跑出「复现」结果
const upyunMod = await import('../server/storage/providers/upyunClient.js')
const describeUpyunError = upyunMod.describeUpyunError || (() => null)

const SERVICE = 'myservice'
const OPERATOR = 'operator1'
const PASSWORD = 'password123'
const PREFIX = 'photos'
const LIST_END = 'g2gCZAAEbmV4dGQAA2VvZg'
const md5 = s => crypto.createHash('md5').update(s, 'utf8').digest('hex')

const files = new Map([[`${PREFIX}/existing.txt`, Buffer.from('云上已有文件的内容')]])
const dirs = new Set(['', PREFIX])
let writable = true
let deletable = true
let PORT = 0
const log = []

let failed = 0
function check(name, ok, extra = '') {
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  | ' + extra : ''}`)
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`)
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    const key = decodeURIComponent(u.pathname.slice(SERVICE.length + 2))
    const entry = { method: req.method, key, status: 0 }
    log.push(entry)
    const reply = (code, obj) => {
      entry.status = code
      if (obj === undefined) { res.writeHead(code); return res.end() }
      res.writeHead(code, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify(obj))
    }
    const notFound = () => reply(404, { code: 40400001, msg: 'file or directory not found' })
    const noPermission = () => reply(401, { code: 40100017, msg: 'user need permission' })

    if (!u.pathname.startsWith(`/${SERVICE}`)) return notFound()
    // 签名认证：METHOD&URI&Date，Content-MD5 未出现在请求头时不参与签名
    const date = req.headers.date || ''
    const expected = `UPYUN ${OPERATOR}:${crypto.createHmac('sha1', md5(PASSWORD))
      .update(`${req.method}&${u.pathname}&${date}`, 'utf8').digest('base64')}`
    if (req.headers.authorization !== expected) return reply(401, { code: 40100005, msg: 'signature error' })

    const bare = key.replace(/\/+$/, '')
    const isDirRequest = u.pathname.endsWith('/') || (dirs.has(bare) && !files.has(key))

    if (req.method === 'HEAD') {
      if (files.has(bare)) {
        entry.status = 200
        res.writeHead(200, {
          'x-upyun-file-type': 'file',
          'x-upyun-file-size': String(files.get(bare).length),
          'x-upyun-file-date': String(Math.floor(Date.now() / 1000)),
          'content-type': 'application/octet-stream'
        })
        return res.end()
      }
      if (dirs.has(bare)) {
        entry.status = 200
        res.writeHead(200, { 'x-upyun-file-type': 'folder', 'x-upyun-file-size': '0' })
        return res.end()
      }
      return notFound()
    }

    if (req.method === 'GET' && isDirRequest) {
      if (!dirs.has(bare)) return notFound()
      const p = bare ? bare + '/' : ''
      const names = new Map()
      for (const d of dirs) {
        if (!d || !d.startsWith(p)) continue
        const rest = d.slice(p.length)
        if (rest && !rest.includes('/')) names.set(rest, { name: rest, type: 'folder', length: 0, last_modified: 0 })
      }
      for (const [k, buf] of files) {
        if (!k.startsWith(p)) continue
        const rest = k.slice(p.length)
        if (rest && !rest.includes('/')) names.set(rest, { name: rest, type: 'application/octet-stream', length: buf.length, last_modified: 0 })
      }
      return reply(200, { files: [...names.values()], iter: LIST_END })
    }

    if (req.method === 'GET') {
      const buf = files.get(key)
      if (!buf) return notFound()
      entry.status = 200
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      return res.end(buf)
    }

    if (req.method === 'POST' && req.headers.folder === 'true') {
      if (!writable) return noPermission()
      dirs.add(bare)
      return reply(200, {})
    }

    if (req.method === 'PUT') {
      if (!writable) return noPermission()
      // 真实 USS 会自动补齐父目录
      const parts = key.split('/')
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'))
      files.set(key, body)
      return reply(200, {})
    }

    if (req.method === 'DELETE') {
      if (!deletable) return noPermission()
      files.delete(bare); dirs.delete(bare)
      return reply(200, {})
    }

    return reply(405, { msg: 'method not allowed' })
  })
})

await new Promise(resolve => server.listen(0, '127.0.0.1', () => { PORT = server.address().port; resolve() }))

const mount = {
  path: '/uss', type: 'uss', prefix: PREFIX,
  service: SERVICE, operator: OPERATOR, password: PASSWORD,
  apiDomain: `127.0.0.1:${PORT}`, secure: false, publicAccess: false
}
const adapter = new UssAdapter(mount, {})
await adapter.init()
check('USS 适配器就绪', adapter.available === true, adapter.unavailableReason || '')

/* ---------- 1. 读取链路：与故障无关，应始终正常 ---------- */
const st = await adapter.stat('/existing.txt')
check('已有文件元数据可读', !!st && !st.isDir && st.size > 0, st ? `${st.size} 字节` : 'null')
const rd = await adapter.read('/existing.txt')
const got = []
for await (const c of rd.stream) got.push(c)
check('已有文件内容可读', Buffer.concat(got).toString() === '云上已有文件的内容')
const listing = await adapter.list('/')
check('目录列举正常', listing.some(e => e.name === 'existing.txt'), JSON.stringify(listing.map(e => e.name)))

/* ---------- 2. 不存在的子目录：404 应被当成空，而不是致命错误 ---------- */
let listErr = null
let empty = null
try { empty = await adapter.client.listDir(`${PREFIX}/new.txt/`) }
catch (err) { listErr = err }
check('列举不存在的子目录不抛错', !listErr, listErr?.message || '')
check('列举不存在的子目录返回空', !!empty && empty.entries.length === 0 && !empty.next)

/* ---------- 3. 核心：上传新文件 ---------- */
let writeErr = null
let entry = null
try { entry = await adapter.write('/new.txt', Buffer.from('hello upyun')) }
catch (err) { writeErr = err }
check('上传新文件成功', !writeErr && !!entry, writeErr?.message || (entry ? `${entry.size} 字节` : ''))
check('上传后云端确有该对象', files.get(`${PREFIX}/new.txt`)?.toString() === 'hello upyun')
const putLog = log.find(r => r.method === 'PUT' && r.key === `${PREFIX}/new.txt`)
check('上传请求确实到达 PUT', !!putLog && putLog.status === 200, putLog ? `${putLog.key} → ${putLog.status}` : '未发出')
const after = await adapter.stat('/new.txt')
check('上传后可立即 stat 到新文件', !!after && after.size === 11, after ? `${after.size} 字节` : 'null')

/* ---------- 4. 上传到新的子目录 ---------- */
let subErr = null
try { await adapter.write('/sub/nested.txt', Buffer.from('nested')) }
catch (err) { subErr = err }
check('上传到新子目录成功', !subErr, subErr?.message || '')
check('新子目录对象已写入', files.get(`${PREFIX}/sub/nested.txt`)?.toString() === 'nested')

/* ---------- 5. 只读操作员：错误要能直接指出「可写入」权限 ---------- */
writable = false
let permErr = null
try { await adapter.write('/blocked.txt', Buffer.from('blocked')) }
catch (err) { permErr = err }
check('只读操作员上传被拒绝', !!permErr, permErr?.message || '')
check('上传错误提示可写入权限', /可写入|写入权限/.test(permErr?.message || ''), permErr?.message || '')
check('错误翻译命中 user need permission',
  /可写入/.test(describeUpyunError(permErr) || ''), describeUpyunError(permErr) || '(未翻译)')
const ussReason = friendlyRestError(permErr, { password: PASSWORD }, ['password'], { label: 'USS' })
check('设置面板文案点名可写入权限', /可写入/.test(ussReason || ''), (ussReason || '').slice(0, 90))
check('设置面板文案已抹掉操作员密码', !(ussReason || '').includes(PASSWORD))
const kodoReason = friendlyRestError(permErr, {}, [], { label: 'KODO' })
// KODO 现在也有自己的专属翻译（405 / incorrect region / bad token），
// 因此这里只验证它没有被 USS 的「可写入」文案串味，并确实走了 KODO 分支。
check('KODO 错误文案不受 USS 专属翻译影响',
  !(kodoReason || '').includes('可写入') && /密钥|签名|权限/.test(kodoReason || ''), (kodoReason || '').slice(0, 90))
const qiniuMod = await import('../server/storage/providers/qiniuClient.js')
const qiniuSpecific = (qiniuMod.describeQiniuError || (() => null))(
  { status: 400, body: '{"error":"incorrect region, please use up-z1.qiniup.com"}' })
check('KODO 专属翻译点名上传域名地域', /地域|上传域名/.test(qiniuSpecific || ''), qiniuSpecific || '(未翻译)')
writable = true

/* ---------- 6. 连接探测：只读操作员应在「测试连接」阶段就暴露 ---------- */
const info = await adapter.client.probe()
check('探测返回写入权限结果', info.writable === true, JSON.stringify(info))
check('探测不留下临时对象', ![...files.keys()].some(k => k.includes('clouddrive-probe')),
  [...files.keys()].filter(k => k.includes('probe')).join(',') || '无残留')

writable = false
let probeErr = null
try { await adapter.client.probe() }
catch (err) { probeErr = err }
check('只读操作员无法通过连接测试', !!probeErr, probeErr?.message || '')
check('连接测试错误提示可写入权限', /可写入|写入权限/.test(probeErr?.message || ''), probeErr?.message || '')
writable = true

/* ---------- 7. 无删除权限：写入可用，但要如实报告 ---------- */
deletable = false
const info2 = await adapter.client.probe()
check('缺删除权限时仍标记可写', info2.writable === true)
check('缺删除权限时如实标记不可删', info2.deletable === false, JSON.stringify(info2))
deletable = true

/* ---------- 8. 根目录 404 不能伪装成空空间（服务名写错要能报错） ---------- */
dirs.delete('')
let rootErr = null
try { await adapter.client.listDir('') }
catch (err) { rootErr = err }
check('根目录 404 仍视为错误', !!rootErr, rootErr?.message || '')
dirs.add('')

server.close()
console.log(`合计 ${log.length} 次云端请求，失败 ${failed} 项`)
process.exit(failed ? 1 : 0)
