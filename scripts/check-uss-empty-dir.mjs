/**
 * 又拍云 USS「空文件夹删不掉」专项回归。
 *
 * 真实又拍云的目录是**独立对象**，官方 REST API 规定：
 *   • HEAD /<service>/<dir>            → 200，x-upyun-file-type: folder
 *   • DELETE /<service>/<dir>/          → 200；**只允许删空目录**，非空返回 403
 *   • DELETE /<service>/<file>          → 200；路径不存在返回 404 / 40400001
 *   • 同步删除有频率限制，批量删文件必须带 x-upyun-async: true，
 *     但异步删除会**延期执行**——紧接着删目录时目录仍非空，会被拒绝。
 *
 * 旧实现有两个缺陷，都会让空文件夹删不掉：
 *   1) stat() 判断目录时只看「有没有子对象」，空目录没有任何子对象，
 *      于是 stat 返回 null，remove() 直接抛 NotFoundError；
 *   2) deleteDir() 把路径结尾的斜杠去掉，又拍云把它当成「文件」返回 404，
 *      而 404 被静默忽略 —— 表面上删除成功，目录其实还在。
 *
 * 运行：node scripts/check-uss-empty-dir.mjs（纯本地 mock，不需要云账号）
 */
import http from 'node:http'
import crypto from 'node:crypto'
import { UssAdapter } from '../server/storage/UssAdapter.js'

const SERVICE = 'myservice'
const OPERATOR = 'operator1'
const PASSWORD = 'password123'
const LIST_END = 'g2gCZAAEbmV4dGQAA2VvZg'
const md5 = s => crypto.createHash('md5').update(s, 'utf8').digest('hex')
const ASYNC_DELAY = 80          // 异步删除的延期窗口（毫秒），模拟真实的最终一致

const files = new Map()
const dirs = new Set([''])
const pendingDeletes = new Set()
const log = []
let PORT = 0
let failed = 0

function check(name, ok, extra = '') {
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  | ' + extra : ''}`)
}

function mkdirp(path) {
  const parts = path.split('/')
  for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join('/'))
}

function listDirOf(dir) {
  const p = dir ? dir + '/' : ''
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
  return [...names.values()]
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`)
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    // key 必须保留结尾斜杠：它是「这是目录」的唯一信号（与真实又拍云一致）
    const key = decodeURIComponent(u.pathname.slice(SERVICE.length + 2))
    const trailingSlash = key.endsWith('/')
    const bare = key.replace(/\/+$/, '')
    const entry = { method: req.method, key, async: req.headers['x-upyun-async'] === 'true', status: 0 }
    log.push(entry)

    const reply = (code, obj) => {
      entry.status = code
      if (obj === undefined) { res.writeHead(code); return res.end() }
      res.writeHead(code, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify(obj))
    }
    const notFound = () => reply(404, { code: 40400001, msg: 'file or directory not found' })

    if (!u.pathname.startsWith(`/${SERVICE}`)) return notFound()

    const date = req.headers.date || ''
    const expected = `UPYUN ${OPERATOR}:${crypto.createHmac('sha1', md5(PASSWORD))
      .update(`${req.method}&${u.pathname}&${date}`, 'utf8').digest('base64')}`
    if (req.headers.authorization !== expected) return reply(401, { code: 40100005, msg: 'signature error' })

    if (req.method === 'HEAD') {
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

    if (req.method === 'GET') {
      if (trailingSlash || dirs.has(bare)) {
        if (!dirs.has(bare)) return notFound()
        return reply(200, { files: listDirOf(bare), iter: LIST_END })
      }
      const buf = files.get(bare)
      if (!buf) return notFound()
      entry.status = 200
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(buf.length) })
      return res.end(buf)
    }

    if (req.method === 'POST' && req.headers.folder === 'true') {
      mkdirp(bare)
      return reply(200, {})
    }

    if (req.method === 'PUT') {
      if (req.headers['x-upyun-multi-stage']) return reply(400, { msg: 'multipart not supported in mock' })
      mkdirp(bare.split('/').slice(0, -1).join('/'))
      files.set(bare, body)
      return reply(200, {})
    }

    if (req.method === 'DELETE') {
      if (trailingSlash) {
        // 目录删除：必须是已存在的**空**目录
        if (!dirs.has(bare)) return notFound()
        const hasChildFile = [...files.keys()].some(k => k.startsWith(bare + '/'))
        const hasChildDir = [...dirs].some(d => d && d !== bare && d.startsWith(bare + '/'))
        if (hasChildFile || hasChildDir) return reply(403, { code: 40300003, msg: 'directory not empty' })
        dirs.delete(bare)
        return reply(200, {})
      }
      // 不带斜杠：真实又拍云只当文件处理，目录路径会得到 404
      if (!files.has(bare)) return notFound()
      if (entry.async) {
        // 异步删除：立刻返回 200，但真正删除有一个延期窗口
        pendingDeletes.add(bare)
        setTimeout(() => { files.delete(bare); pendingDeletes.delete(bare) }, ASYNC_DELAY)
        return reply(200, {})
      }
      files.delete(bare)
      return reply(200, {})
    }

    return reply(405, { msg: 'method not allowed' })
  })
})

await new Promise(resolve => server.listen(0, '127.0.0.1', () => { PORT = server.address().port; resolve() }))

const adapter = new UssAdapter({
  path: '/uss', type: 'uss',
  service: SERVICE, operator: OPERATOR, password: PASSWORD,
  apiDomain: `127.0.0.1:${PORT}`, secure: false, prefix: ''
}, {})
await adapter.init()

/* ---------- 1. 空目录必须被识别为目录 ---------- */
mkdirp('empty')
const st = await adapter.stat('/empty')
check('空目录能被 stat 识别为目录（旧实现返回 null）', !!st && st.isDir === true,
  st ? `isDir=${st.isDir}` : 'null')

/* ---------- 2. 空目录删除 ---------- */
let delErr = null
try { await adapter.remove('/empty') } catch (err) { delErr = err }
check('删除空目录不报错（旧实现抛「文件或目录不存在」）', !delErr, delErr?.message || '')
check('空目录确实从云端消失（旧实现静默失败、目录仍在）', !dirs.has('empty'),
  [...dirs].join(','))

/* ---------- 3. 目录删除请求必须带结尾斜杠 ---------- */
mkdirp('empty2')
await adapter.remove('/empty2').catch(() => {})
const delCalls = log.filter(r => r.method === 'DELETE' && r.key.startsWith('empty2'))
check('删除目录的请求带结尾斜杠（否则又拍云当文件返回 404）',
  delCalls.length > 0 && delCalls.every(r => r.key.endsWith('/')),
  delCalls.map(r => r.key).join(', ') || '未发出')

/* ---------- 4. 嵌套空目录 ---------- */
mkdirp('a/b/c')
let nestedErr = null
try { await adapter.remove('/a') } catch (err) { nestedErr = err }
check('删除含嵌套空目录的目录树不报错', !nestedErr, nestedErr?.message || '')
check('嵌套目录全部被清空', !dirs.has('a') && !dirs.has('a/b') && !dirs.has('a/b/c'),
  [...dirs].join(','))

/* ---------- 5. 非空目录：先删文件，再删目录（且不能被异步删除拖累） ---------- */
mkdirp('docs/sub')
files.set('docs/a.txt', Buffer.from('aaa'))
files.set('docs/sub/b.txt', Buffer.from('bbb'))
mkdirp('docs')
let richErr = null
try { await adapter.remove('/docs') } catch (err) { richErr = err }
check('删除非空目录不报错（异步删除延期时会撞「目录非空」）', !richErr, richErr?.message || '')
check('非空目录的文件与目录全部清除',
  !files.has('docs/a.txt') && !files.has('docs/sub/b.txt') && !dirs.has('docs') && !dirs.has('docs/sub'),
  `files=${[...files.keys()]} dirs=${[...dirs]}`)

/* ---------- 6. 空目录（0 字节文件）与普通文件删除 ---------- */
files.set('zero.txt', Buffer.alloc(0))
mkdirp('')
let zeroErr = null
try { await adapter.remove('/zero.txt') } catch (err) { zeroErr = err }
check('0 字节文件可以删除', !zeroErr && !files.has('zero.txt'), zeroErr?.message || '')

/* ---------- 7. 不存在的条目仍然要报「不存在」 ---------- */
let missErr = null
try { await adapter.remove('/not-exists') } catch (err) { missErr = err }
check('删除不存在的条目返回「不存在」而不是静默成功', !!missErr && /不存在/.test(missErr.message || ''),
  missErr?.message || '(未报错)')

/* ---------- 8. 空目录在列表 / 扫描中可见（删除后不应残留幽灵目录） ---------- */
mkdirp('visible/child')
const entries = await adapter.list('/')
check('父目录列表里能看到空子目录', entries.some(e => e.name === 'visible' && e.isDir),
  entries.map(e => e.name + (e.isDir ? '/' : '')).join(', '))
const scanned = []
for await (const it of adapter.scan('/')) scanned.push(it.rel)
check('空目录能进入全局扫描（搜索文件夹时可见）', scanned.includes('/visible') && scanned.includes('/visible/child'),
  scanned.join(', '))

server.close()
console.log(`合计 ${log.length} 次云端请求，失败 ${failed} 项`)
process.exit(failed ? 1 : 0)
