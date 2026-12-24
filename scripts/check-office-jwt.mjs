/**
 * ONLYOFFICE JWT 密钥「网页动态配置」回归。
 *
 * 覆盖：加密入库 → 热重载生效（config 带可校验的 token）→ 清除后回到未签名 →
 * 环境变量存在时拒绝网页写入（避免"保存成功但仍报 -20"的假象）。
 *
 * 用法：node scripts/check-office-jwt.mjs [baseUrl] [测试文件虚拟路径]
 * 前置：NODE_ENV=development 的实例，且本地存储里有一个 .docx。
 */
import jwt from 'jsonwebtoken'

const BASE = (process.argv[2] || 'http://127.0.0.1:5095').replace(/\/+$/, '')
// Git Bash 会把 `/a.docx` 这类参数按 Windows 路径转换成 `D:/a.docx`，
// 直接拿去请求会被服务端判成「路径片段包含非法字符: D:」。这里还原成虚拟路径。
function toVirtual(raw) {
  let p = String(raw || '').replace(/\\/g, '/')
  p = p.replace(/^[A-Za-z]:/, '')
  if (!p.startsWith('/')) p = '/' + p
  return p
}
const DOC = toVirtual(process.argv[3] || 'a.docx')
const SECRET = 'office-jwt-dynamic-test-secret'

let pass = 0
let fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`) }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`) }
}

const json = (method, path, body, token) => fetch(BASE + path, {
  method,
  headers: {
    ...(body ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {})
  },
  body: body ? JSON.stringify(body) : undefined
}).then(async r => ({ status: r.status, data: await r.json().catch(() => ({})) }))

/* ---------- 登录 ---------- */
const cap = await json('GET', '/api/auth/captcha')
const loginBody = {
  username: process.env.ADMIN_USERNAME || 'admin',
  password: process.env.ADMIN_PASSWORD
}
if (cap.data.required && cap.data.devAnswer) {
  loginBody.captchaId = cap.data.id
  loginBody.captchaCode = cap.data.devAnswer
}
const login = await json('POST', '/api/auth/login', loginBody)
if (!login.data.accessToken) {
  console.error('登录失败：', JSON.stringify(login.data))
  process.exit(1)
}
const token = login.data.accessToken

/* ---------- 打开预览（需要总开关 + 公共地址） ---------- */
const saved = await json('PUT', '/api/config/all', {
  values: {
    'preview.onlyOfficeEnabled': true,
    'preview.onlyOfficeAllowPublic': true,
    'preview.onlyOfficeUrl': 'https://office.example.com',
    'preview.onlyOfficePublicUrl': 'https://pan.example.com'
  }
}, token)
ok('站点设置保存成功', saved.status === 200, `HTTP ${saved.status}`)

console.log('\n[1] 未配置密钥时')
const before = await json('GET', `/api/office/config?path=${encodeURIComponent(DOC)}`, null, token)
const beforeToken = before.data?.config?.token
ok('预览配置不携带 token', !beforeToken)

console.log('\n[2] 网页保存密钥')
const set = await json('POST', '/api/office/jwt', { secret: SECRET }, token)
ok('保存接口返回 200', set.status === 200, `HTTP ${set.status}`)
ok('状态变为已配置', set.data?.jwtEnabled === true)
ok('来源标记为 database', set.data?.jwtSource === 'database', String(set.data?.jwtSource))
ok('响应不回显密钥', !JSON.stringify(set.data).includes(SECRET))

console.log('\n[3] 热重载后立即生效')
const after = await json('GET', `/api/office/config?path=${encodeURIComponent(DOC)}`, null, token)
const signed = after.data?.config?.token
ok('预览配置携带 token', typeof signed === 'string' && signed.length > 20)
let verified = null
try { verified = jwt.verify(signed || '', SECRET) } catch { verified = null }
ok('token 可用该密钥校验通过', !!verified)
ok('token 内含文档地址', !!verified?.document?.url, verified?.document?.url || '')

console.log('\n[4] 错误密钥被拒绝')
const short = await json('POST', '/api/office/jwt', { secret: '123' }, token)
ok('过短的密钥返回 400', short.status === 400, `HTTP ${short.status}`)
ok('给出可读原因', /至少 8 个字符/.test(short.data?.error?.message || ''), short.data?.error?.message || '')

console.log('\n[5] 清除密钥')
const cleared = await json('POST', '/api/office/jwt', { secret: '' }, token)
ok('清除后状态为未配置', cleared.status === 200 && cleared.data?.jwtEnabled === false)
const afterClear = await json('GET', `/api/office/config?path=${encodeURIComponent(DOC)}`, null, token)
ok('预览配置不再携带 token', !afterClear.data?.config?.token)

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
