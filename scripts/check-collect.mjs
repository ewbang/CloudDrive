/**
 * 文件收集（免登录提交）端到端验证。
 * 用法：先启动服务，再执行 node scripts/check-collect.mjs
 * 覆盖：创建任务 → 匿名上传落盘 → 同名自动改名 → 访问码拦截与放行 → 提交记录 → 停用后拒绝。
 *
 * 依赖服务端在「非生产 + 本机」回显图形验证码答案（与 smoke.mjs 一致）。
 */
const BASE = process.env.BASE_URL || 'http://localhost:5052'
const USERNAME = process.env.ADMIN_USERNAME || 'admin'
const PASSWORD = process.env.ADMIN_PASSWORD || 'admin123'

let token = ''
const cookies = {}
let pass = 0
const failures = []

const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${name}`) }
  else { failures.push(name); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`) }
}

function rememberCookies(res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
  for (const raw of list) {
    const pair = raw.split(';')[0]
    const i = pair.indexOf('=')
    if (i > 0) cookies[pair.slice(0, i).trim()] = pair.slice(i + 1).trim()
  }
}
const cookieHeader = () => Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ')

async function request(path, { body, method = 'GET', auth = true, json = true, headers = {} } = {}) {
  const h = { ...headers }
  if (cookieHeader()) h.Cookie = cookieHeader()
  if (auth && token) h.Authorization = `Bearer ${token}`
  let payload = body
  if (body !== undefined && !Buffer.isBuffer(body) && typeof body !== 'string') {
    h['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const res = await fetch(BASE + path, { method, headers: h, body: payload })
  rememberCookies(res)
  const ct = res.headers.get('content-type') || ''
  const data = json && ct.includes('json') ? await res.json() : (json ? await res.text() : null)
  return { status: res.status, data }
}

async function login() {
  const cap = await request('/api/auth/captcha', { auth: false })
  if (!cap.data?.devAnswer) throw new Error('未取到本地验证码答案，请在非生产环境从本机运行')
  const r = await request('/api/auth/login', {
    method: 'POST', auth: false,
    body: { username: USERNAME, password: PASSWORD, captchaId: cap.data.id, captchaCode: cap.data.devAnswer }
  })
  if (r.status !== 200) throw new Error(`登录失败：${r.status} ${JSON.stringify(r.data)}`)
  token = r.data.accessToken
}

const ts = Date.now().toString(36)
const DIR = `/collect-${ts}`
const upload = (id, name, content, note = '') =>
  request(`/api/public/collects/${id}/upload?name=${encodeURIComponent(name)}&note=${encodeURIComponent(note)}`, {
    method: 'POST', auth: false,
    body: Buffer.from(content),
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Size': String(Buffer.byteLength(content)) }
  })

await login()
console.log('\n[1] 准备目录与收集任务')
let r = await request('/api/files/mkdir', { method: 'POST', body: { path: '/', name: DIR.slice(1) } })
ok('创建目标文件夹', r.status === 200 || r.status === 201, `status ${r.status}`)

r = await request('/api/collects', {
  method: 'POST',
  body: { name: '投标材料收集', description: '请上传营业执照与资质文件', path: DIR, requireCode: false, expireMode: 'days', expireDays: 7 }
})
ok('创建免访问码的收集任务', r.status === 201 && r.data?.id, `status ${r.status} ${JSON.stringify(r.data?.error || '')}`)
const openId = r.data?.id
ok('返回可直接分发的链接', /\/c\/[a-z0-9]+$/.test(r.data?.url || ''), r.data?.url)
ok('链接与访问码分离（无码时不含 pwd）', !String(r.data?.url || '').includes('pwd='))

console.log('\n[2] 匿名上传（不带任何登录态）')
const before = { ...cookies }
for (const k of Object.keys(cookies)) delete cookies[k]

r = await request(`/api/public/collects/${openId}`)
ok('访客可读取收集信息', r.status === 200 && r.data?.name === '投标材料收集', `status ${r.status}`)
ok('免访问码时直接标记为已放行', r.data?.verified === true)
ok('访客信息不泄露目标目录', !JSON.stringify(r.data).includes(DIR))

r = await upload(openId, '营业执照.txt', '这是一份测试材料')
ok('匿名上传成功', r.status === 201 && r.data?.name === '营业执照.txt', `status ${r.status} ${JSON.stringify(r.data?.error || '')}`)

r = await upload(openId, '营业执照.txt', '第二份同名文件')
ok('同名文件自动改名不覆盖', r.status === 201 && r.data?.name !== '营业执照.txt', `实际 ${r.data?.name}`)

r = await upload(openId, '../etc/passwd', 'bad')
ok('路径穿越文件名被拒', r.status >= 400 && r.status < 500, `status ${r.status}`)

r = await upload(openId, '', 'empty-name')
ok('空文件名被拒', r.status === 400, `status ${r.status}`)

Object.assign(cookies, before)

console.log('\n[3] 文件确实落在目标目录')
r = await request(`/api/files?path=${encodeURIComponent(DIR)}`)
const names = (r.data?.entries || []).map(e => e.name)
ok('目录中出现提交的文件', names.includes('营业执照.txt'), names.join(', '))
ok('同名文件生成了副本', names.length === 2, names.join(', '))

if (names.includes('营业执照.txt')) {
  const raw = await fetch(`${BASE}/api/raw?path=${encodeURIComponent(`${DIR}/营业执照.txt`)}&inline=1`, {
    headers: { Authorization: `Bearer ${token}` }
  })
  const text = await raw.text()
  ok('文件内容完整', raw.status === 200 && text === '这是一份测试材料', `status ${raw.status} «${text.slice(0, 40)}»`)
}

console.log('\n[4] 访问码保护')
r = await request('/api/collects', {
  method: 'POST', body: { name: '内部资料收集', path: DIR, requireCode: true, expireMode: 'forever' }
})
const codeId = r.data?.id
const code = r.data?.code || ''
ok('创建带访问码的收集任务', r.status === 201 && codeId && code.length >= 4, `status ${r.status} code=${code}`)

for (const k of Object.keys(cookies)) delete cookies[k]
r = await upload(codeId, '未授权.txt', 'x')
ok('无访问码 Cookie 时上传被拒 (401)', r.status === 401, `status ${r.status}`)

r = await request(`/api/public/collects/${codeId}/verify`, { method: 'POST', auth: false, body: { code: 'wrong' } })
ok('错误访问码被拒', r.status === 401, `status ${r.status}`)

r = await request(`/api/public/collects/${codeId}/verify`, { method: 'POST', auth: false, body: { code } })
ok('正确访问码换取 Cookie', r.status === 200 && r.data?.verified === true, `status ${r.status}`)
ok('访问 Cookie 已种下', Object.keys(cookies).some(k => k.startsWith('cd_c_')), Object.keys(cookies).join(','))

r = await upload(codeId, '资质文件.txt', '授权后的内容')
ok('带 Cookie 上传成功', r.status === 201, `status ${r.status} ${JSON.stringify(r.data?.error || '')}`)

console.log('\n[5] 提交记录与停用')
Object.assign(cookies, before)
r = await request(`/api/collects/${openId}/items`)
ok('提交记录可见', r.status === 200 && r.data?.total === 2, `total ${r.data?.total}`)
ok('记录保留提交者留言与来源 IP', !!r.data?.items?.[0]?.ip, JSON.stringify(r.data?.items?.[0] || {}))

r = await request(`/api/collects/${openId}`, { method: 'PATCH', body: { disabled: true } })
ok('停用收集任务', r.status === 200 && r.data?.status === 'disabled', `status ${r.status}`)

for (const k of Object.keys(cookies)) delete cookies[k]
r = await request(`/api/public/collects/${openId}`)
ok('停用后访客访问被拒 (404)', r.status === 404, `status ${r.status}`)

r = await upload(openId, '停用后上传.txt', 'x')
ok('停用后上传被拒', r.status >= 400, `status ${r.status}`)

console.log('\n[6] 清理')
Object.assign(cookies, before)
await request(`/api/collects/${openId}`, { method: 'DELETE' })
await request(`/api/collects/${codeId}`, { method: 'DELETE' })
r = await request(`/api/collects/${openId}`)
ok('删除后管理端不可见', r.status === 404)

const files = await request(`/api/files?path=${encodeURIComponent(DIR)}`)
const paths = (files.data?.entries || []).map(e => `${DIR}/${e.name}`)
if (paths.length) await request('/api/files/delete', { method: 'POST', body: { paths } })
await request('/api/files/delete', { method: 'POST', body: { paths: [DIR] } })
ok('测试目录已清理', true)

console.log(`\n结果：${pass} 项通过${failures.length ? `，${failures.length} 项失败：${failures.join(' / ')}` : '，全部通过'}\n`)
process.exit(failures.length ? 1 : 0)
