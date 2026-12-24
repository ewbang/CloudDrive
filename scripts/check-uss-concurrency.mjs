/**
 * 又拍云 USS「并发写锁 42900007」专项回归。
 *
 * 用户实际现象：网盘里删除文件完全正常，但「测试连接」报
 *   删除权限未能自动验证（DELETE /xxx/.clouddrive-probe-… 返回 429:
 *   {"msg":"concurrent put or delete","code":42900007}）
 *
 * 真实语义（官方错误码表）：又拍云对**同一个对象**的连续写 / 删有限制，
 * 上一次 PUT 还没处理完就 DELETE，会返回 429 / 42900007 concurrent put or delete。
 * 探测的固定姿势正好是「刚 PUT 完立刻删掉同一个 key」，于是必然撞锁。
 *
 * 期望：
 *   1. 撞锁后自动退避重试，重试成功即判定「可删除」——不给用户任何告警；
 *   2. 真的一直被锁，只说「稍后重试」，绝不提「可删除权限」；
 *   3. 正式删除路径（用户在网盘里删文件）也带重试，偶发撞锁不会失败；
 *   4. 40100017 仍然精确判为缺权限（不能被 429 的处理吞掉）。
 *
 * 运行：node scripts/check-uss-concurrency.mjs（纯本地 mock，不需要云账号）
 */
import http from 'node:http'
import crypto from 'node:crypto'
import {
  UpyunClient, describeUpyunError, isConcurrentConflict, PROBE_VERSION
} from '../server/storage/providers/upyunClient.js'
import { CloudHttpError } from '../server/storage/providers/httpClient.js'

const SERVICE = 'myservice'
const OPERATOR = 'operator1'
const PASSWORD = 'password123'
const PREFIX = 'ewbang'
const LIST_END = 'g2gCZAAEbmV4dGQAA2VvZg'
const md5 = s => crypto.createHash('md5').update(s, 'utf8').digest('hex')

let failed = 0
function check(name, ok, extra = '') {
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  | ' + extra : ''}`)
}

const files = new Map()
const dirs = new Set(['', PREFIX])
const log = []
let PORT = 0

/** deleteMode: ok | conflict-once:N | always-conflict | denied */
let deleteMode = 'ok'
let conflictLeft = new Map()   // key -> 剩余 429 次数
let putAt = new Map()          // key -> PUT 完成时间戳

function resetConflict(n) {
  conflictLeft = new Map()
  deleteMode = n > 0 ? `conflict:${n}` : 'ok'
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`)
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    const key = decodeURIComponent(u.pathname.slice(SERVICE.length + 2))
    const bare = key.replace(/\/+$/, '')
    const entry = { method: req.method, key: bare, status: 0, at: Date.now() }
    log.push(entry)
    const reply = (code, obj) => {
      entry.status = code
      if (obj === undefined) { res.writeHead(code); return res.end() }
      res.writeHead(code, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify(obj))
    }
    const notFound = () => reply(404, { code: 40400001, msg: 'file or directory not found' })
    const noPermission = () => reply(401, { code: 40100017, msg: 'user need permission' })
    const conflict = () => reply(429, { msg: 'concurrent put or delete', code: 42900007 })

    if (!u.pathname.startsWith(`/${SERVICE}`)) return notFound()
    const date = req.headers.date || ''
    const expected = `UPYUN ${OPERATOR}:${crypto.createHmac('sha1', md5(PASSWORD))
      .update(`${req.method}&${u.pathname}&${date}`, 'utf8').digest('base64')}`
    if (req.headers.authorization !== expected) return reply(401, { code: 40100005, msg: 'signature error' })

    const isDirRequest = u.pathname.endsWith('/')
    const isProbe = /clouddrive-probe/.test(bare)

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

    if (req.method === 'GET' && isDirRequest) {
      const p = bare ? bare + '/' : ''
      const names = new Map()
      for (const [k, buf] of files) {
        if (!k.startsWith(p)) continue
        const rest = k.slice(p.length)
        if (rest && !rest.includes('/')) names.set(rest, { name: rest, type: 'text/plain', length: buf.length, last_modified: 0 })
      }
      return reply(200, { files: [...names.values()], iter: LIST_END })
    }

    if (req.method === 'PUT') {
      const parts = key.split('/')
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'))
      files.set(bare, body)
      putAt.set(bare, Date.now())
      return reply(200, {})
    }

    if (req.method === 'DELETE') {
      if (files.has(bare)) {
        if (deleteMode === 'always-conflict') return conflict()
        if (deleteMode.startsWith('conflict:')) {
          const budget = Number(deleteMode.split(':')[1])
          const left = conflictLeft.has(bare) ? conflictLeft.get(bare) : budget
          if (left > 0) {
            conflictLeft.set(bare, left - 1)
            return conflict()
          }
        }
        if (deleteMode === 'denied' && isProbe) return noPermission()
        files.delete(bare)
        return reply(200, {})
      }
      return notFound()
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

/* ---------- 1. 错误识别与文案：429 必须与权限问题彻底分开 ---------- */
const conflictErr = new CloudHttpError('DELETE', `http://v0.api.upyun.com/${SERVICE}/a.txt`, 429,
  '{"msg":"concurrent put or delete","code":42900007}')
const conflictHint = describeUpyunError(conflictErr) || ''
check('isConcurrentConflict 识别 429 状态码', isConcurrentConflict(conflictErr))
check('isConcurrentConflict 识别 42900007 业务码', isConcurrentConflict({ message: '返回 429: {"code":42900007}' }))
check('429 文案说明「并发」而非权限', /并发/.test(conflictHint) && /42900007/.test(conflictHint), conflictHint || '(未翻译)')
check('429 文案不引导用户补勾「可删除」', !/缺少「可删除」|勾选「可删除」|补勾「可删除」/.test(conflictHint), conflictHint || '(未翻译)')
check('429 文案明确「与操作员权限无关」', /权限无关|不是权限/.test(conflictHint), conflictHint || '(未翻译)')
check('探测版本号已升级到 v4', PROBE_VERSION === 4, `v${PROBE_VERSION}`)

/* ---------- 2. 核心场景：撞锁 2 次后自动重试成功 ---------- */
resetConflict(2)
const okProbe = await client.probe()
check('撞锁后重试成功 → 判定可删除', okProbe.deleteStatus === 'ok' && okProbe.deletable === true,
  `deleteStatus=${okProbe.deleteStatus} deletable=${okProbe.deletable}`)
check('诊断行记录真实重试次数', Number(okProbe.deleteProbe?.attempts) === 3,
  `attempts=${okProbe.deleteProbe?.attempts}`)
check('撞锁场景不产生任何权限错误文案', !okProbe.deleteError, okProbe.deleteError || '(空)')
check('重试成功后探测文件已被删除',
  ![...files.keys()].some(k => k.includes('clouddrive-probe')),
  [...files.keys()].filter(k => k.includes('probe')).join(',') || '无残留')

/* ---------- 3. 最小间隔：PUT 与首次 DELETE 不能贴在一起 ---------- */
const probePuts = log.filter(r => r.method === 'PUT' && r.key.includes('clouddrive-probe'))
const lastPut = probePuts[probePuts.length - 1]
const firstDelete = log.find(r => r.method === 'DELETE' && r.key === lastPut.key)
const gap = firstDelete ? firstDelete.at - lastPut.at : -1
check('PUT 与首次 DELETE 之间留出安全间隔（≥ 300ms）', gap >= 300, `${gap}ms`)

/* ---------- 4. 一直撞锁：只说「稍后重试」，绝不说缺权限 ---------- */
resetConflict(999)
const always = await client.probe()
check('持续撞锁 → 归类 unknown 而非 denied', always.deleteStatus === 'unknown', `deleteStatus=${always.deleteStatus}`)
check('持续撞锁 → deletable 不为 false', always.deletable !== false, String(always.deletable))
check('持续撞锁 → 标记为可重试', always.deleteRetryable === true, String(always.deleteRetryable))
check('持续撞锁 → 回传 42900007', /42900007|concurrent/.test(always.deleteError || '') || always.deleteProbe?.status === 429,
  `${always.deleteProbe?.status}/${always.deleteProbe?.code}`)
check('持续撞锁 → 文案不指向权限', !/缺少「可删除」|勾选「可删除」/.test(always.deleteError || ''), always.deleteError || '(空)')

/* ---------- 5. 真缺权限仍要精确判定（不能被重试逻辑吞掉） ---------- */
deleteMode = 'denied'
const denied = await client.probe()
check('40100017 仍判为 denied', denied.deleteStatus === 'denied', `deleteStatus=${denied.deleteStatus}`)
check('真缺权限时 deletable=false', denied.deletable === false, String(denied.deletable))
check('真缺权限文案点名「可删除」', /可删除/.test(denied.deleteError || ''), denied.deleteError || '(空)')
check('权限拒绝不触发重试', Number(denied.deleteProbe?.attempts) === 1, `attempts=${denied.deleteProbe?.attempts}`)

/* ---------- 6. 正式删除路径：偶发撞锁要自动重试成功 ---------- */
deleteMode = 'ok'
files.set(`${PREFIX}/from-app.txt`, Buffer.from('用户在网盘里删除的文件'))
resetConflict(1)
let deleteErr = null
try { await client.deleteKeys([`${PREFIX}/from-app.txt`]) }
catch (err) { deleteErr = err }
check('网盘删除遇到一次 429 后自动重试成功', !deleteErr, deleteErr?.message || '')
check('重试成功后对象确实被删除', !files.has(`${PREFIX}/from-app.txt`),
  files.has(`${PREFIX}/from-app.txt`) ? '仍存在' : '已删除')

/* ---------- 7. 正式删除路径：一直撞锁要给出可诊断而非权限的报错 ---------- */
files.set(`${PREFIX}/stuck.txt`, Buffer.from('x'))
resetConflict(999)
let stuckErr = null
try { await client.deleteKeys([`${PREFIX}/stuck.txt`]) }
catch (err) { stuckErr = err }
check('持续撞锁时删除最终报错（不静默成功）', !!stuckErr, stuckErr ? '' : '未抛错')
check('删除失败文案说明并发锁', /42900007|concurrent|并发/.test(stuckErr?.message || ''), stuckErr?.message?.slice(0, 120) || '')
check('删除失败文案不误导去改权限', !/缺少「可删除」/.test(stuckErr?.message || ''), stuckErr?.message?.slice(0, 120) || '')

/* ---------- 8. 清场 ---------- */
deleteMode = 'ok'
for (const k of [...files.keys()]) if (/probe|from-app|stuck/.test(k)) files.delete(k)

server.close()
console.log(`合计 ${log.length} 次云端请求，失败 ${failed} 项`)
process.exit(failed ? 1 : 0)
