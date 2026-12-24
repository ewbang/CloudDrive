/**
 * 百度网盘式 ?pwd= 分享链接验证（无头 Chrome + CDP）：
 * 1) 带正确 pwd 打开 → 不用输码直接看到文件
 * 2) pwd 大小写不敏感
 * 3) 不带 pwd → 正常显示提取码页
 * 4) pwd 已失效 → 预填 + 明确提示
 * 5) 手动输码成功后地址栏自动补上 ?pwd=
 * 6) 文件夹分享同样自动进入
 *
 * 运行：node scripts/test-share-pwd.mjs（需先启动服务，端口 5052）
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = process.env.BASE_URL || 'http://localhost:5052'
const PORT = 9349
const OUT = path.resolve('shots')
/** 样例目录跟随 .env 的 DATA_ROOT，避免写到服务根本没挂载的 data/ */
function resolveDataRoot() {
  try {
    const env = readFileSync(path.resolve('.env'), 'utf8')
    const m = /^\s*DATA_ROOT\s*=\s*(.+)$/m.exec(env)
    if (m) return path.resolve(m[1].trim().replace(/^["']|["']$/g, ''))
  } catch { /* 没有 .env 就用默认目录 */ }
  return path.resolve('clouddrive_data')
}
const FIXTURE = path.join(resolveDataRoot(), '_pwd样例')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-pwd-'))
await fs.mkdir(OUT, { recursive: true })

const failures = []
const check = (ok, label, extra = '') => {
  console.log(`${ok ? '  ✓' : '  ✗'} ${label}${extra ? ' · ' + extra : ''}`)
  if (!ok) failures.push(label)
}

/* ---------------- 造数据（走接口，不依赖界面） ---------------- */
async function api(url, { method = 'GET', body, token, headers = {} } = {}) {
  const h = { ...headers }
  if (body !== undefined) h['Content-Type'] = 'application/json'
  if (token) h.Authorization = `Bearer ${token}`
  const res = await fetch(BASE + url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let data = text
  try { data = JSON.parse(text) } catch { /* 非 JSON 保留文本 */ }
  return { status: res.status, data }
}

const cap = await api('/api/auth/captcha')
const loginBody = { username: 'admin', password: 'admin123' }
if (cap.data?.required && cap.data?.devAnswer) {
  loginBody.captchaId = cap.data.id
  loginBody.captchaCode = cap.data.devAnswer
}
const login = await api('/api/auth/login', { method: 'POST', body: loginBody })
const token = login.data?.accessToken
if (!token) { console.error('登录失败：', login.status, login.data); process.exit(1) }

await fs.rm(FIXTURE, { recursive: true, force: true })
await fs.mkdir(path.join(FIXTURE, '子目录'), { recursive: true })
await fs.writeFile(path.join(FIXTURE, '提取码样例.txt'), 'pwd deep link fixture\n')
await fs.writeFile(path.join(FIXTURE, '子目录', 'inner.txt'), 'inner\n')

async function makeShare(payload) {
  const r = await api('/api/shares', { method: 'POST', body: payload, token })
  if (r.status !== 201) throw new Error(`创建分享失败：${r.status} ${JSON.stringify(r.data)}`)
  return r.data
}

const fileShare = await makeShare({ path: '/_pwd样例/提取码样例.txt', code: 'Ab12', expireMode: 'forever' })
const dirShare = await makeShare({ path: '/_pwd样例', code: 'pwd9', expireMode: 'forever' })
const noCodeShare = await makeShare({ path: '/_pwd样例/提取码样例.txt', requireCode: false, expireMode: 'forever' })

console.log('\n分享链接 ?pwd= 自动填充验证\n')
check(/\/s\/[a-z0-9]+\?pwd=Ab12$/.test(fileShare.url), '接口返回带 pwd 的链接', fileShare.url.replace(BASE, ''))
check(fileShare.urlPlain === `${BASE}/s/${fileShare.id}`, '纯链接保持无参数')

/* ---------------- 浏览器 ---------------- */
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--disable-extensions', '--window-size=1440,900', 'about:blank'
], { stdio: 'ignore' })

async function waitDevtools() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok) return } catch { /* 等 */ }
    await sleep(200)
  }
  throw new Error('Chrome DevTools 未就绪')
}
await waitDevtools()
const page = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find(t => t.type === 'page')
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })

let seq = 0
const pending = new Map()
const consoleErrors = []
ws.onmessage = ev => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result)
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    consoleErrors.push(msg.params.exceptionDetails?.exception?.description || 'exception')
  }
}
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq
  pending.set(id, { resolve, reject })
  ws.send(JSON.stringify({ id, method, params }))
})
async function js(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
  return r.result.value
}
async function waitFor(expr, label, timeout = 20000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (await js(`!!(${expr})`)) return true
    await sleep(150)
  }
  throw new Error(`等待超时: ${label}`)
}
async function shot(name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' })
  await fs.writeFile(path.join(OUT, `${name}.png`), Buffer.from(data, 'base64'))
  console.log('  截图 →', `${name}.png`)
}
async function viewport(width, height, { mobile = false } = {}) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile })
  await send('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: mobile ? 5 : 1 })
}

await send('Page.enable')
await send('Runtime.enable')
await send('Network.enable')
await viewport(1440, 900)

/** 每次打开都换一个干净的 Cookie 罐：模拟不同访客 */
async function open(url) {
  await send('Network.clearBrowserCookies')
  await send('Page.navigate', { url })
  await sleep(900)
  await waitFor(
    `document.querySelector('.public-file-card, .public-code-card, .public-empty')`,
    '分享页渲染', 20000
  )
  return js(`(() => {
    const card = document.querySelector('.public-file-card, .public-code-card, .public-empty');
    const input = document.querySelector('.public-code-input');
    return {
      kind: card?.classList.contains('public-file-card') ? 'file'
          : card?.classList.contains('public-code-card') ? 'code' : 'error',
      name: document.querySelector('.public-file-meta h1')?.textContent?.trim() || '',
      codeValue: input ? input.value : null,
      codeError: document.querySelector('.public-error')?.textContent?.trim() || '',
      hint: document.querySelector('.public-code-form .hint')?.textContent?.trim() || '',
      loadingText: document.querySelector('.public-loading span')?.textContent?.trim() || '',
      search: location.search,
      rows: document.querySelectorAll('.public-row').length
    };
  })()`)
}

/* ---------- 1. 正确 pwd：直接进文件页 ---------- */
let s = await open(fileShare.url)
check(s.kind === 'file', '带正确 pwd 直接进入文件页', s.kind)
check(s.codeValue === null, '不再显示提取码输入框')
check(s.name === '提取码样例.txt', '文件名正确显示', s.name)

/* ---------- 2. 大小写不敏感 ---------- */
s = await open(fileShare.url.replace('pwd=Ab12', 'pwd=AB12'))
check(s.kind === 'file', 'pwd 大小写不敏感', s.kind)

/* ---------- 3. 文件夹分享 + pwd ---------- */
await viewport(1440, 900)
s = await open(dirShare.url)
check(s.kind === 'file' && s.rows >= 1, '文件夹分享自动展开', `条目 ${s.rows}`)
await shot('share-pwd-folder')

/* ---------- 4. 不带 pwd：正常显示提取码页 ---------- */
s = await open(fileShare.urlPlain)
check(s.kind === 'code' && s.codeValue === '', '无 pwd 时显示提取码页且为空', `value="${s.codeValue}"`)
check(s.hint.includes('不区分大小写'), '提示为通用文案')
await shot('share-pwd-manual')

/* ---------- 5. 手动输码成功后地址栏补上 pwd ---------- */
await js(`(() => {
  const el = document.querySelector('#cd-share-code');
  el.value = 'ab12'; el.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('.public-code-row .btn').click();
  return true;
})()`)
await waitFor(`document.querySelector('.public-file-card')`, '手动验证通过', 15000)
const after = await js(`({ search: location.search, kind: !!document.querySelector('.public-file-card') })`)
check(after.kind && /pwd=ab12/.test(after.search), '手动输码成功后地址栏补上 pwd', after.search)

/* ---------- 6. pwd 失效：预填 + 说明 ---------- */
s = await open(`${BASE}/s/${fileShare.id}?pwd=zzzz`)
check(s.kind === 'code', 'pwd 错误时停在提取码页', s.kind)
check(s.codeValue === 'zzzz', '错误 pwd 已预填，方便观察', `value="${s.codeValue}"`)
check(s.codeError.includes('已失效'), '提示「链接中的提取码已失效」', s.codeError)
check(s.hint.includes('新的'), '引导向分享者索取新码')
await shot('share-pwd-invalid')

/* ---------- 7. 无提取码分享带 pwd 也不出错 ---------- */
s = await open(`${noCodeShare.url}?pwd=xxxx`)
check(s.kind === 'file', '免提取码分享忽略多余 pwd', s.kind)

/* ---------- 8. 手机端 ---------- */
await viewport(390, 844, { mobile: true })
s = await open(fileShare.url.replace('pwd=Ab12', 'pwd=bad1'))
check(s.kind === 'code', '手机端失效 pwd 显示提取码页', s.kind)
const overflow = await js(`document.documentElement.scrollWidth - document.documentElement.clientWidth`)
check(overflow <= 0, '手机端无横向溢出', `${overflow}px`)
await shot('share-pwd-phone')

check(consoleErrors.length === 0, '控制台无异常', consoleErrors.slice(0, 2).join(' | '))

/* ---------------- 清理 ---------------- */
await send('Network.clearBrowserCookies')
for (const id of [fileShare.id, dirShare.id, noCodeShare.id]) {
  await api(`/api/shares/${id}`, { method: 'DELETE', token })
}
await api('/api/files/delete', { method: 'POST', body: { paths: ['/_pwd样例'] }, token })
await fs.rm(FIXTURE, { recursive: true, force: true })

ws.close()
chrome.kill()
await fs.rm(profile, { recursive: true, force: true }).catch(() => {})

console.log(`\n结果：${failures.length ? `${failures.length} 项失败` : '全部通过'}`)
if (failures.length) { failures.forEach(f => console.log('  - ' + f)); process.exit(1) }
