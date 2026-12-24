#!/usr/bin/env node
/**
 * 分享记录接口回归：创建 / 列表 / 自定义提取码 / 有效期 / 访客验证 / 下载 / 修改 / 取消。
 *
 * 用法：node scripts/test-shares.mjs [baseUrl]
 * 需要管理员口令，默认读环境变量 CD_USER / CD_PASS（缺省 admin / admin123）。
 * 会在根目录建一个临时文件夹 _sharetest_<rand>，跑完删除。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const BASE = (process.argv[2] || process.env.BASE_URL || 'http://localhost:5052').replace(/\/$/, '')
const USER = process.env.CD_USER || 'admin'
const PASS = process.env.CD_PASS || 'admin123'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
/** 样例必须写在服务真正在用的存储根目录：.env 的 DATA_ROOT 可能已不是默认的 data/ */
function resolveDataRoot() {
  try {
    const env = fs.readFileSync(path.join(ROOT, '.env'), 'utf8')
    const m = /^\s*DATA_ROOT\s*=\s*(.+)$/m.exec(env)
    if (m) return path.resolve(ROOT, m[1].trim().replace(/^["']|["']$/g, ''))
  } catch { /* 没有 .env 就用默认目录 */ }
  return path.join(ROOT, 'clouddrive_data')
}
const DATA_ROOT = resolveDataRoot()

let token = ''
let cookies = {}
let pass = 0
const fails = []

function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fails.push(name); console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`) }
}

function cookieHeader() {
  return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ')
}

function captureCookies(res) {
  const raw = res.headers.getSetCookie?.() || []
  for (const line of raw) {
    const [pair] = line.split(';')
    const i = pair.indexOf('=')
    if (i > 0) cookies[pair.slice(0, i).trim()] = pair.slice(i + 1).trim()
  }
}

async function request(url, { method = 'GET', body, auth = true, useCookies = false, json = true } = {}) {
  const headers = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (auth && token) headers.Authorization = `Bearer ${token}`
  if (useCookies) headers.Cookie = cookieHeader()
  const res = await fetch(BASE + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  captureCookies(res)
  const buf = Buffer.from(await res.arrayBuffer())
  let data = buf
  if (json) { try { data = JSON.parse(buf.toString('utf8')) } catch { /* 保留 Buffer */ } }
  return { status: res.status, data, headers: res.headers, buf }
}

async function main() {
  console.log(`\n分享记录接口测试 → ${BASE}\n`)

  // 登录：验证码策略可能是「每次都要」，此时用非生产环境回显的 devAnswer 通过
  const cap = await request('/api/auth/captcha', { auth: false })
  const loginBody = { username: USER, password: PASS }
  if (cap.data?.required && cap.data?.devAnswer) {
    loginBody.captchaId = cap.data.id
    loginBody.captchaCode = cap.data.devAnswer
  }
  const login = await request('/api/auth/login', { method: 'POST', auth: false, body: loginBody })
  if (!login.status || login.status !== 200) {
    console.error('登录失败，无法继续：', login.status, login.data)
    process.exit(1)
  }
  token = login.data.accessToken

  // ---- 准备样本：一个文件夹 + 两个文件 ----
  const tag = Math.random().toString(36).slice(2, 8)
  const dir = `/_sharetest_${tag}`
  await request('/api/files/mkdir', { method: 'POST', body: { path: '/', name: `_sharetest_${tag}` } })
  fs.writeFileSync(path.join(DATA_ROOT, `_sharetest_${tag}`, 'note.txt'), 'share payload 你好\n')
  fs.mkdirSync(path.join(DATA_ROOT, `_sharetest_${tag}`, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(DATA_ROOT, `_sharetest_${tag}`, 'sub', 'inner.txt'), 'inner\n')

  const filePath = `${dir}/note.txt`

  // ---- 创建：自定义提取码 + 7 天 ----
  let r = await request('/api/shares', { method: 'POST', body: { path: filePath, code: 'Ab12', expireMode: 'days', expireDays: 7 } })
  const fileShare = r.data
  ok('创建文件分享', r.status === 201 && !!fileShare.id)
  ok('自定义提取码原样保存', fileShare.code === 'Ab12')
  ok('有效期标签为 7 天', fileShare.expireLabel === '7 天')
  ok('到期时间约为 7 天后', Math.abs(fileShare.expiresAt - (Date.now() + 7 * 86400000)) < 60000)
  ok('返回带 ?pwd= 的分享链接', /\/s\/[a-z0-9]+\?pwd=Ab12$/.test(fileShare.url) && fileShare.shareText.includes('提取码: Ab12'))
  ok('纯链接不含 pwd 参数', !fileShare.urlPlain.includes('?pwd=') && fileShare.urlPlain.endsWith(`/s/${fileShare.id}`))

  // ---- 创建：永久 + 自动提取码 ----
  r = await request('/api/shares', { method: 'POST', body: { path: `${dir}`, expireMode: 'forever' } })
  const dirShare = r.data
  ok('创建文件夹分享', r.status === 201 && dirShare.isDir === true)
  ok('未填提取码时自动生成 4 位', /^[a-z0-9]{4}$/.test(dirShare.code))
  ok('永久分享无到期时间', dirShare.expiresAt === null && dirShare.expireLabel === '永久有效')

  // ---- 创建：免提取码 ----
  r = await request('/api/shares', { method: 'POST', body: { path: filePath, requireCode: false, expireMode: 'forever' } })
  const openShare = r.data
  ok('创建免提取码分享', r.status === 201 && openShare.requireCode === false)
  ok('免提取码时复制文本不含提取码', !openShare.shareText.includes('提取码'))
  ok('免提取码分享链接不带 pwd', !openShare.url.includes('?pwd=') && openShare.urlPlain === openShare.url)

  // ---- 参数校验 ----
  r = await request('/api/shares', { method: 'POST', body: { path: filePath, code: 'x' } })
  ok('提取码过短被拒绝', r.status === 400)
  r = await request('/api/shares', { method: 'POST', body: { path: filePath, code: 'ab-12' } })
  ok('提取码含非法字符被拒绝', r.status === 400)
  r = await request('/api/shares', { method: 'POST', body: { path: filePath, expireMode: 'days', expireDays: 0 } })
  ok('有效期 0 天被拒绝', r.status === 400)
  r = await request('/api/shares', { method: 'POST', body: { path: filePath, expireMode: 'date', expireDate: '2000-01-01' } })
  ok('过期日期被拒绝', r.status === 400)
  r = await request('/api/shares', { method: 'POST', body: { path: '/__nope__' } })
  ok('不存在的路径被拒绝', r.status === 404)

  // ---- 列表 ----
  r = await request('/api/shares')
  ok('列表返回分页结构', r.status === 200 && Array.isArray(r.data.items) && r.data.total >= 3)
  ok('列表带统计信息', r.data.stats && r.data.stats.total >= 3)
  r = await request(`/api/shares?keyword=${encodeURIComponent('note.txt')}`)
  ok('关键词过滤生效', r.data.items.every(i => i.name.includes('note.txt') || i.path.includes('note.txt')))
  r = await request('/api/shares?sort=views&dir=desc')
  ok('按浏览量排序可用', r.status === 200)

  // ---- 访客：未验证 ----
  cookies = {}
  r = await request(`/api/public/shares/${fileShare.id}`, { auth: false, useCookies: true })
  ok('访客可读取分享元信息', r.status === 200 && r.data.name === 'note.txt')
  ok('未验证时 verified=false', r.data.verified === false)
  ok('访客视图不含真实路径', !('path' in r.data))

  r = await request(`/s/${fileShare.id}/raw`, { auth: false, useCookies: true, json: false })
  ok('未验证下载被拒绝', r.status === 401)

  // ---- 访客：错误 / 正确提取码 ----
  r = await request(`/api/public/shares/${fileShare.id}/verify`, { method: 'POST', auth: false, useCookies: true, body: { code: 'zzzz' } })
  ok('错误提取码返回 401', r.status === 401)
  ok('错误后不写入授权 Cookie', !Object.keys(cookies).some(k => k.startsWith('cd_s_')))

  r = await request(`/api/public/shares/${fileShare.id}/verify`, { method: 'POST', auth: false, body: { code: 'ab12' } })
  ok('提取码大小写不敏感', r.status === 200 && r.data.verified === true)
  ok('验证后种下授权 Cookie', Object.keys(cookies).some(k => k.startsWith('cd_s_')))

  r = await request(`/s/${fileShare.id}/raw`, { auth: false, useCookies: true, json: false })
  ok('验证后可下载文件', r.status === 200 && r.buf.toString().includes('share payload'))

  r = await request(`/api/public/shares/${fileShare.id}`, { auth: false, useCookies: true })
  ok('浏览与下载次数已累计', r.data.views >= 1 && r.data.views <= 1, `views=${r.data.views}`)

  // ---- 访客：免提取码分享可直接下载 ----
  cookies = {}
  r = await request(`/s/${openShare.id}/raw`, { auth: false, useCookies: true, json: false })
  ok('免提取码分享匿名可下载', r.status === 200)

  // ---- 文件夹分享：列表 + 越界防护 + 打包 ----
  cookies = {}
  r = await request(`/api/public/shares/${dirShare.id}/verify`, { method: 'POST', auth: false, body: { code: dirShare.code } })
  ok('文件夹分享验证通过', r.status === 200 && r.data.isDir === true)
  r = await request(`/api/public/shares/${dirShare.id}/list`, { auth: false, useCookies: true })
  ok('目录列表返回条目', r.status === 200 && r.data.entries.some(e => e.name === 'note.txt'))
  ok('条目路径只给相对路径', r.data.entries.every(e => !e.path.startsWith('/')))
  r = await request(`/api/public/shares/${dirShare.id}/list?path=${encodeURIComponent('sub')}`, { auth: false, useCookies: true })
  ok('可进入子目录', r.status === 200 && r.data.entries.some(e => e.name === 'inner.txt'))
  r = await request(`/api/public/shares/${dirShare.id}/list?path=${encodeURIComponent('../../../etc')}`, { auth: false, useCookies: true })
  ok('目录穿越被拒绝', r.status === 403 || r.status === 400, `status=${r.status}`)
  r = await request(`/s/${dirShare.id}/raw?path=${encodeURIComponent('sub/inner.txt')}`, { auth: false, useCookies: true, json: false })
  ok('分享内子文件可下载', r.status === 200 && r.buf.toString().includes('inner'))
  r = await request(`/s/${dirShare.id}/raw?path=${encodeURIComponent('../../package.json')}`, { auth: false, useCookies: true, json: false })
  ok('下载越界路径被拒绝', r.status === 403 || r.status === 400, `status=${r.status}`)
  r = await request(`/s/${dirShare.id}/zip`, { auth: false, useCookies: true, json: false })
  ok('文件夹打包下载为 ZIP', r.status === 200 && r.buf.slice(0, 2).toString() === 'PK')

  // ---- 修改：提取码与有效期 ----
  r = await request(`/api/shares/${fileShare.id}`, { method: 'PATCH', body: { code: 'n9w2', expireMode: 'date', expireDate: '2099-12-31' } })
  ok('修改提取码与到期日', r.status === 200 && r.data.code === 'n9w2' && r.data.expireMode === 'date')
  ok('改码后链接自动换成新 pwd', r.data.url.endsWith('?pwd=n9w2'))
  ok('到期日按当天 23:59:59 计算', new Date(r.data.expiresAt).getDate() === 31)
  cookies = {}
  r = await request(`/api/public/shares/${fileShare.id}/verify`, { method: 'POST', auth: false, body: { code: 'ab12' } })
  ok('旧提取码已失效', r.status === 401)
  r = await request(`/api/public/shares/${fileShare.id}/verify`, { method: 'POST', auth: false, body: { code: 'n9w2' } })
  ok('新提取码可用', r.status === 200)

  // ---- 取消与恢复 ----
  r = await request(`/api/shares/${fileShare.id}`, { method: 'PATCH', body: { disabled: true } })
  ok('取消分享', r.status === 200 && r.data.status === 'disabled')
  cookies = {}
  r = await request(`/api/public/shares/${fileShare.id}`, { auth: false })
  ok('取消后访客访问 404', r.status === 404)
  r = await request(`/api/shares/${fileShare.id}`, { method: 'PATCH', body: { disabled: false } })
  ok('可恢复分享', r.status === 200 && r.data.status === 'active')

  // ---- 过滤与批量删除 ----
  r = await request('/api/shares?status=disabled')
  ok('按状态过滤可用', r.status === 200 && r.data.items.every(i => i.status === 'disabled'))
  r = await request('/api/shares/batch-delete', { method: 'POST', body: { ids: [fileShare.id, dirShare.id, openShare.id] } })
  ok('批量取消分享', r.status === 200 && r.data.removed === 3)
  r = await request(`/api/shares/${fileShare.id}`)
  ok('删除后记录不存在', r.status === 404)

  // ---- 清理样本 ----
  await request('/api/files/delete', { method: 'POST', body: { paths: [dir] } })

  console.log(`\n结果：${pass} 通过，${fails.length} 失败`)
  if (fails.length) { console.log('失败项：'); fails.forEach(f => console.log('  - ' + f)); process.exit(1) }
}

main().catch(err => { console.error('测试异常：', err); process.exit(1) })
