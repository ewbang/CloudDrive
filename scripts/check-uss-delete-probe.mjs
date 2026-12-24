/**
 * 又拍云 USS「测试连接误报缺少可删除权限」专项回归。
 *
 * 真实又拍云的删除行为（官方 REST API / API 错误码表）：
 *   • 删除成功返回 200；删除不存在的文件返回 404 / 40400001
 *     （官方 PHP SDK 注释：「删除不存在的文件将会抛出异常」）
 *   • 操作员缺「可删除」时 DELETE 返回 401 / 40100017 user need permission
 *     —— 与缺「可写入」时 PUT 的错误码完全相同，只能靠请求方法区分
 *   • 刚 PUT 的对象在元数据/CDN 同步窗口内可能短暂不可见
 *
 * 旧实现的 probe() 写成 `try { DELETE } catch { deletable = false }`，把 404、
 * 5xx、超时统统等同于「操作员没有可删除权限」；而正式删除路径 deleteKeys()
 * 对 404 是忽略的，于是用户在网盘里删得掉文件，测试连接却一直误报。
 *
 * 运行：node scripts/check-uss-delete-probe.mjs（纯本地 mock，不需要云账号）
 */
import http from 'node:http'
import crypto from 'node:crypto'
import { UpyunClient, describeUpyunError } from '../server/storage/providers/upyunClient.js'
import { CloudHttpError } from '../server/storage/providers/httpClient.js'

const SERVICE = 'myservice'
const OPERATOR = 'operator1'
const PASSWORD = 'password123'
const PREFIX = 'photos'
const LIST_END = 'g2gCZAAEbmV4dGQAA2VvZg'
const md5 = s => crypto.createHash('md5').update(s, 'utf8').digest('hex')

const files = new Map([[`${PREFIX}/existing.txt`, Buffer.from('云上已有文件的内容')]])
const dirs = new Set(['', PREFIX])
let deleteBehavior = 'ok'       // ok | notfound | denied | server-error
let headHideCount = 0           // 模拟 PUT 后元数据尚未可见
let putBehavior = 'ok'          // ok | denied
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
    const date = req.headers.date || ''
    const expected = `UPYUN ${OPERATOR}:${crypto.createHmac('sha1', md5(PASSWORD))
      .update(`${req.method}&${u.pathname}&${date}`, 'utf8').digest('base64')}`
    if (req.headers.authorization !== expected) return reply(401, { code: 40100005, msg: 'signature error' })

    const bare = key.replace(/\/+$/, '')
    // 旧实现用固定名 .clouddrive-write-probe，新实现用带随机后缀的 .clouddrive-probe-*，
    // 两种都要识别，否则旧代码上的复现会被 mock 漏掉。
    const isProbe = /clouddrive-(write-)?probe/.test(bare)
    const isDirRequest = u.pathname.endsWith('/') || (dirs.has(bare) && !files.has(key))

    if (req.method === 'HEAD') {
      if (isProbe && headHideCount > 0) { headHideCount--; return notFound() }
      if (files.has(bare)) {
        entry.status = 200
        res.writeHead(200, {
          'x-upyun-file-type': 'file',
          'x-upyun-file-size': String(files.get(bare).length),
          'x-upyun-file-date': String(Math.floor(Date.now() / 1000)),
          'content-type': 'text/plain'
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
        if (rest && !rest.includes('/')) names.set(rest, { name: rest, type: 'text/plain', length: buf.length, last_modified: 0 })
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
      dirs.add(bare)
      return reply(200, {})
    }

    if (req.method === 'PUT') {
      if (putBehavior === 'denied') return noPermission()
      const parts = key.split('/')
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'))
      files.set(key, body)
      return reply(200, {})
    }

    if (req.method === 'DELETE') {
      if (isProbe) {
        // 40400001 的语义是「服务端上已无此对象」，同步到本地状态，避免 mock 里假残留
        if (deleteBehavior === 'notfound') { files.delete(bare); return notFound() }
        if (deleteBehavior === 'denied') return noPermission()
        if (deleteBehavior === 'server-error') return reply(500, { msg: 'internal server error' })
      }
      files.delete(bare); dirs.delete(bare)
      return reply(200, {})
    }

    return reply(405, { msg: 'method not allowed' })
  })
})

await new Promise(resolve => server.listen(0, '127.0.0.1', () => { PORT = server.address().port; resolve() }))

const client = new UpyunClient({
  service: SERVICE, operator: OPERATOR, password: PASSWORD,
  apiHost: `127.0.0.1:${PORT}`, secure: false,
  probePrefix: `${PREFIX}/`
})

const probe = async () => client.probe()

/* ---------- 1. 正常路径 ---------- */
const ok = await probe()
check('正常删除返回 ok 状态', ok.deleteStatus === 'ok', JSON.stringify(ok))
check('正常删除标记 deletable=true', ok.deletable === true)
check('探测确认写入与读取', ok.writable === true && ok.readable === true)

/* ---------- 2. 核心误报：DELETE 404（对象已不存在 / 可见性延迟） ---------- */
deleteBehavior = 'notfound'
const nf = await probe()
check('404 不再被误判为「缺可删除权限」', nf.deleteStatus === 'ok' && nf.deletable === true,
  `deleteStatus=${nf.deleteStatus} deletable=${nf.deletable}`)
check('404 场景不产生权限告警文案', !/可删除|没有「可删除」/.test(nf.deleteError || ''), nf.deleteError || '(空)')

/* ---------- 3. 服务端 5xx：只能说「未能验证」，不能断言权限 ---------- */
deleteBehavior = 'server-error'
const se = await probe()
check('5xx 归类为 unknown 而非权限不足', se.deleteStatus === 'unknown', JSON.stringify(se))
check('5xx 场景 deletable 不为 false', se.deletable !== false, String(se.deletable))
check('5xx 场景回传可诊断的原始错误', /500|internal server error/i.test(se.deleteError || ''), se.deleteError || '(空)')

/* ---------- 4. 真正缺「可删除」权限 ---------- */
deleteBehavior = 'denied'
const denied = await probe()
check('40100017 归类为 denied', denied.deleteStatus === 'denied', JSON.stringify(denied))
check('真缺权限时 deletable=false', denied.deletable === false)
check('真缺权限时文案点名「可删除」', /可删除/.test(denied.deleteError || ''), denied.deleteError || '(空)')

/* ---------- 5. 权限错误码要按请求方法区分 ---------- */
const delErr = new CloudHttpError('DELETE', `http://v0.api.upyun.com/${SERVICE}/a.txt`, 401,
  '{"code":40100017,"msg":"user need permission"}')
const putErr = new CloudHttpError('PUT', `http://v0.api.upyun.com/${SERVICE}/a.txt`, 401,
  '{"code":40100017,"msg":"user need permission"}')
const delHint = describeUpyunError(delErr) || ''
const putHint = describeUpyunError(putErr) || ''
check('DELETE 的 40100017 主诊断是「可删除」', /缺少「可删除」|没有「可删除」|勾选「可删除」/.test(delHint) && !/缺少「可写入」/.test(delHint), delHint || '(未翻译)')
check('PUT 的 40100017 主诊断是「可写入」', /缺少「可写入」|勾选「可写入」/.test(putHint) && !/缺少「可删除」/.test(putHint), putHint || '(未翻译)')

/* ---------- 6. 探测文件应写在对象前缀下，且不留残留 ---------- */
// 5xx / 权限不足场景按真实语义确实可能留下探测对象（服务端拒绝删除），
// 先清场，再单独验证「正常路径」不会留垃圾。
for (const k of [...files.keys()]) if (k.includes('probe')) files.delete(k)
deleteBehavior = 'ok'
headHideCount = 2                    // PUT 后 HEAD 前两次仍不可见，probe 需重试
const beforeOk = log.length
const delayed = await probe()
check('元数据延迟可见时仍能完成验证', delayed.deleteStatus === 'ok' && delayed.readable === true,
  JSON.stringify(delayed))
const probePuts = log.filter(r => r.method === 'PUT' && r.key.includes('clouddrive-probe'))
check('探测文件写在对象前缀下', probePuts.length > 0 && probePuts.every(r => r.key.startsWith(`${PREFIX}/`)),
  probePuts.map(r => r.key).join(', ') || '未找到')
check('探测文件使用随机名，避免并发相互覆盖', new Set(probePuts.map(r => r.key)).size === probePuts.length,
  `${probePuts.length} 次写入 / ${new Set(probePuts.map(r => r.key)).size} 个名字`)
const okProbeKeys = log.slice(beforeOk).filter(r => r.method === 'PUT' && r.key.includes('clouddrive-probe')).map(r => r.key)
check('正常路径写入的探测文件已被清理',
  okProbeKeys.length > 0 && okProbeKeys.every(k => !files.has(k) && !files.has(k.replace(/\/+$/, ''))),
  okProbeKeys.join(', ') || '未找到')
check('清场后空间里没有任何探测文件残留', ![...files.keys()].some(k => /clouddrive-(write-)?probe/.test(k)),
  [...files.keys()].filter(k => k.includes('probe')).join(',') || '无残留')

/* ---------- 7. 解释用户「文件其实删得掉」：正式删除路径忽略 404 ---------- */
deleteBehavior = 'notfound'
let deleteKeysErr = null
try { await client.deleteKeys([`${PREFIX}/existing.txt`]) }
catch (err) { deleteKeysErr = err }
check('正式删除路径对 404 不抛错（因此用户能删除文件）', !deleteKeysErr, deleteKeysErr?.message || '')

/* ---------- 8. 缺「可写入」时仍要精确报错 ---------- */
deleteBehavior = 'ok'
putBehavior = 'denied'
let putErrReal = null
try { await probe() }
catch (err) { putErrReal = err }
check('只读操作员无法通过连接测试', !!putErrReal, putErrReal?.message || '')
check('上传失败文案点名「可写入」', /可写入/.test(putErrReal?.message || ''), putErrReal?.message || '')
putBehavior = 'ok'

server.close()
console.log(`合计 ${log.length} 次云端请求，失败 ${failed} 项`)
process.exit(failed ? 1 : 0)
