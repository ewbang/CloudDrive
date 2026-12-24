/**
 * 登录日志验证：
 *   1) UA / IP 解析单测（直接 import 服务端工具，不依赖网络）
 *   2) 端到端：登录成功、密码错误、验证码错误、登出都会留下记录，
 *      字段完整、筛选与统计正确、未授权不可访问、日志里不含密码
 *
 * 运行：node scripts/test-login-logs.mjs   （需先启动服务，默认 http://localhost:5299）
 *       BASE=http://localhost:5052 node scripts/test-login-logs.mjs 可换目标
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { parseUserAgent, normalizeIp } from '../server/utils/userAgent.js'
import { isPrivateIp, localLabel, lookupLocation } from '../server/utils/ipGeo.js'

const BASE = process.env.BASE || 'http://localhost:5299'
const USER = process.env.ADMIN_USER || 'admin'
const PASS = process.env.ADMIN_PASS || 'admin123'

let pass = 0
const fails = []
function ok(cond, label, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${label}${extra ? ' · ' + extra : ''}`) }
  else { fails.push(label); console.log(`  ✗ ${label}${extra ? ' · ' + extra : ''}`) }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

/* ---------------- 1. UA / IP 解析 ---------------- */
console.log('\n[UA 解析]')
const UA = {
  chromeWin: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  edgeWin: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.2210.91',
  safariMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15',
  iphoneSafari: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1',
  androidChrome: 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Mobile Safari/537.36',
  wechat: 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.42(0x18002a2f) NetType/WIFI Language/zh_CN',
  firefoxLinux: 'Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0',
  ipad: 'Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
  curl: 'curl/8.4.0',
  empty: ''
}

const uaCases = [
  ['chromeWin', { browser: 'Chrome', v: '120', os: 'Windows 10/11', device: '桌面' }],
  ['edgeWin', { browser: 'Edge', v: '120', os: 'Windows 10/11', device: '桌面' }],
  ['safariMac', { browser: 'Safari', v: '17', os: 'macOS 10', device: '桌面' }],
  ['iphoneSafari', { browser: 'Safari', v: '17', os: 'iOS 17', device: '手机' }],
  ['androidChrome', { browser: 'Chrome', v: '119', os: 'Android 13', device: '手机' }],
  ['wechat', { browser: '微信', v: '8', os: 'iOS 16', device: '手机' }],
  ['firefoxLinux', { browser: 'Firefox', v: '121', os: 'Linux', device: '桌面' }],
  ['ipad', { browser: 'Safari', v: '16', os: 'iOS 16', device: '平板' }],
  ['curl', { browser: 'curl', v: '8', device: '桌面' }],
  ['empty', { browser: '未知浏览器', device: '未知设备' }]
]
for (const [key, want] of uaCases) {
  const got = parseUserAgent(UA[key])
  const match = got.browser === want.browser
    && (!want.v || got.browserVersion === want.v)
    && (!want.os || got.os === want.os)
    && got.device === want.device
  ok(match, `解析 ${key}`, `${got.browser} ${got.browserVersion} / ${got.os} / ${got.device}`)
}
ok(normalizeIp('::ffff:192.168.1.5') === '192.168.1.5', 'IPv4-mapped IPv6 归一化', normalizeIp('::ffff:192.168.1.5'))
ok(normalizeIp('::1') === '127.0.0.1', 'IPv6 环回归一化为 127.0.0.1')
ok(isPrivateIp('10.1.2.3') && isPrivateIp('192.168.0.9') && isPrivateIp('172.20.1.1'), '私网地址识别')
ok(!isPrivateIp('114.114.114.114') && !isPrivateIp('2408:8000::1'), '公网地址不误判')
ok(localLabel('127.0.0.1') === '本机' && localLabel('192.168.1.8') === '局域网' && localLabel('1.1.1.1') === '', '本地地点标签')

// 公网归属地依赖第三方接口，无外网时跳过而不判失败
const geo = await lookupLocation('114.114.114.114', { timeoutMs: 4000 }).catch(() => '')
if (geo) ok(/中国|·/.test(geo) && !/\(/.test(geo), '公网 IP 归属地解析', geo)
else console.log('  - 公网归属地不可用（可能无外网），跳过该用例')

/* ---------------- 2. HTTP 工具 ---------------- */
const jar = new Map()
async function req(pathname, { method = 'GET', body, token, anon = false } = {}) {
  const headers = { Accept: 'application/json' }
  if (body) headers['Content-Type'] = 'application/json'
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(BASE + pathname, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000)
  })
  let data = null
  try { data = await res.json() } catch { /* 可能是空响应 */ }
  return { status: res.status, data }
}
async function getCaptcha() {
  const { data } = await req('/api/auth/captcha')
  return data || {}
}
async function login(password, username = USER, ua = UA.chromeWin) {
  const cap = await getCaptcha()
  const payload = { username, password }
  if (cap.required) { payload.captchaId = cap.id; payload.captchaCode = cap.devAnswer }
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': ua },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000)
  })
  let data = null
  try { data = await res.json() } catch { /* ignore */ }
  return { status: res.status, data, cap }
}

console.log('\n[接口]')
const auth = await login(PASS, USER, UA.edgeWin)
ok(auth.status === 200 && !!auth.data?.accessToken, '管理员登录成功', `status=${auth.status}`)
const token = auth.data?.accessToken
if (!token) { console.error('\n登录失败，后续用例无法执行'); process.exit(1) }

// 失败登录：错误密码（UA 用 Android，便于验证解析写入）
await sleep(120)
const bad = await login('wrong-password-123', USER, UA.androidChrome)
ok(bad.status === 401 || bad.status === 400, '错误密码被拒绝', `status=${bad.status}`)

// 失败登录：错误验证码（仅在需要验证码时）
let capFailStatus = null
if (bad.cap?.required) {
  await sleep(120)
  const cap = await getCaptcha()
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': UA.iphoneSafari },
    body: JSON.stringify({ username: USER, password: PASS, captchaId: cap.id, captchaCode: '0000' }),
    signal: AbortSignal.timeout(15000)
  }).catch(() => ({ status: 0 }))
  capFailStatus = res.status
  await sleep(200)
}

// 登出（UA 用 Safari/macOS）
await sleep(120)
const out = await fetch(`${BASE}/api/auth/logout`, {
  method: 'POST', headers: { Authorization: `Bearer ${token}`, 'User-Agent': UA.safariMac },
  signal: AbortSignal.timeout(15000)
})
ok(out.ok, '登出成功', `status=${out.status}`)

await sleep(400)

// 未授权访问
const anon = await req('/api/auth/login-logs')
ok(anon.status === 401, '未登录不能查看登录日志', `status=${anon.status}`)

// 重新登录以便查询
const again = await login(PASS)
const t2 = again.data?.accessToken
await sleep(300)

const list = await req('/api/auth/login-logs?pageSize=50', { token: t2 })
const rows = list.data?.rows || []
ok(list.status === 200 && rows.length > 0, '日志列表可读取', `${rows.length} 条 / 共 ${list.data?.total}`)

const successRow = rows.find(r => r.result === 'success' && r.browser === 'Edge')
ok(!!successRow, '记录成功登录并识别浏览器', successRow ? `${successRow.browser} ${successRow.browserVersion} · ${successRow.os} · ${successRow.device}` : '')
ok(successRow?.ip === '127.0.0.1', '记录来源 IP', successRow?.ip)
ok(successRow?.location === '本机', '本地访问标记为「本机」', successRow?.location)
ok(successRow?.device === '桌面' && successRow?.os === 'Windows 10/11', '记录系统与设备类型', `${successRow?.os} / ${successRow?.device}`)
ok(!!successRow?.createdAt && Math.abs(Date.now() - successRow.createdAt) < 120000, '记录登录时间')

const failRow = rows.find(r => r.result === 'failed')
ok(!!failRow, '记录密码错误', failRow ? failRow.reason : '')
ok(failRow?.browser === 'Chrome' && failRow?.os === 'Android 13' && failRow?.device === '手机', '失败记录同样解析客户端', `${failRow?.browser} / ${failRow?.os} / ${failRow?.device}`)
ok(failRow?.username === USER, '记录尝试登录的用户名', failRow?.username)

const logoutRow = rows.find(r => r.result === 'logout')
ok(!!logoutRow && logoutRow.browser === 'Safari', '记录登出行为', logoutRow ? `${logoutRow.browser} / ${logoutRow.os}` : '')

if (bad.cap?.required) {
  const capRow = rows.find(r => r.result === 'captcha')
  ok(!!capRow, '记录验证码错误', capRow ? capRow.reason : `status=${capFailStatus}`)
}

const rawLog = JSON.stringify(list.data)
ok(!/password|accessToken|refreshToken/i.test(rawLog), '日志内容不包含密码或令牌')

// 筛选
const onlyFail = await req('/api/auth/login-logs?result=failed&pageSize=50', { token: t2 })
ok(onlyFail.data?.rows?.length > 0 && onlyFail.data.rows.every(r => r.result === 'failed'), '按结果筛选（失败）',
  `${onlyFail.data?.rows?.length} 条`)

const kw = await req('/api/auth/login-logs?keyword=Android', { token: t2 })
ok(kw.data?.rows?.length > 0 && kw.data.rows.every(r => `${r.os}${r.browser}${r.device}${r.ip}${r.location}${r.username}`.includes('Android')),
  '关键词搜索客户端', `${kw.data?.rows?.length} 条`)

const day = await req('/api/auth/login-logs?range=24h&pageSize=50', { token: t2 })
ok(day.data?.total >= 3, '时间范围筛选（24 小时）', `共 ${day.data?.total} 条`)

const none = await req('/api/auth/login-logs?keyword=___not_exist___', { token: t2 })
ok(none.data?.total === 0, '无匹配时返回空列表')

// 分页
const p1 = await req('/api/auth/login-logs?pageSize=10&page=1', { token: t2 })
ok(p1.data?.pageSize === 10 && p1.data?.pages >= 1, '分页参数生效', `第 ${p1.data?.page}/${p1.data?.pages} 页`)

// 统计
const stats = await req('/api/auth/login-logs/stats', { token: t2 })
ok(stats.status === 200 && stats.data?.success >= 1, '统计：成功次数', `success=${stats.data?.success}`)
ok(stats.data?.failed >= 1, '统计：失败次数', `failed=${stats.data?.failed}`)
ok(Array.isArray(stats.data?.daily) && stats.data.daily.length === 7, '统计：近 7 天趋势', `${stats.data?.daily?.length} 天`)
const todayKey = (() => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
})()
const todayBucket = (stats.data?.daily || []).find(d => d.date === todayKey)
ok(!!todayBucket && todayBucket.success >= 1, '统计：今天的数据按本地日期归入', todayBucket ? `${todayBucket.date} 成功 ${todayBucket.success} / 失败 ${todayBucket.failed}` : `缺少 ${todayKey}`)
ok(stats.data?.ips >= 1, '统计：独立 IP', `ips=${stats.data?.ips}`)
ok(!!stats.data?.lastFailAt, '统计：最近一次失败时间')

// 清空（只清理 7 天前的，当前记录应保留）
const clearOld = await fetch(`${BASE}/api/auth/login-logs?before=7d`, { method: 'DELETE', headers: { Authorization: `Bearer ${t2}` } })
const clearOldBody = await clearOld.json().catch(() => ({}))
ok(clearOld.ok, '按时间清理可用', `removed=${clearOldBody.removed}`)
const stillThere = await req('/api/auth/login-logs', { token: t2 })
ok(stillThere.data?.total > 0, '清理 7 天前不影响近期记录', `${stillThere.data?.total} 条`)

console.log(`\n结果：${pass} 通过，${fails.length} 失败`)
if (fails.length) { console.log('失败项：\n - ' + fails.join('\n - ')); process.exit(1) }
