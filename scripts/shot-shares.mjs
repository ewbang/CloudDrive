/**
 * 分享记录功能验证（无头 Chrome + CDP）：列表布局、排序、筛选、批量、创建弹窗、访客分享页。
 * 运行：node scripts/shot-shares.mjs（需先启动服务）
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import fss from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = 'http://localhost:5052'
const PORT = 9345
const OUT = path.resolve('shots')

/** 样例目录必须落在服务实际使用的 DATA_ROOT 下，否则分享接口会因「文件不存在」拒绝建记录。 */
function resolveDataRoot() {
  try {
    const env = fss.readFileSync(path.resolve('.env'), 'utf8')
    const m = /^\s*DATA_ROOT\s*=\s*(.+)$/m.exec(env)
    if (m) return path.resolve(m[1].trim().replace(/^["']|["']$/g, ''))
  } catch { /* 缺省值 */ }
  return path.resolve('clouddrive_data')
}
const FIXTURE = path.join(resolveDataRoot(), '_分享样例')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-share-'))
await fs.mkdir(OUT, { recursive: true })

/* ---------- 样例文件：一个文件夹 + 若干文件，用来造多条分享记录 ---------- */
await fs.rm(FIXTURE, { recursive: true, force: true })
await fs.mkdir(path.join(FIXTURE, '子目录'), { recursive: true })
const samples = [
  ['产品原型.pdf', 620 * 1024],
  ['设计规范.md', 18 * 1024],
  ['演示视频.mp4', 3 * 1024 * 1024],
  ['数据汇总.csv', 42 * 1024]
]
for (const [name, size] of samples) await fs.writeFile(path.join(FIXTURE, name), Buffer.alloc(size, 0x62))
await fs.writeFile(path.join(FIXTURE, '子目录', '说明.txt'), '这是子目录里的说明文件\n')

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--disable-extensions', '--window-size=1440,900', 'about:blank'
], { stdio: 'ignore' })

async function waitDevtools() {
  for (let i = 0; i < 60; i++) {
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
ws.onmessage = ev => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result)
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
async function shot(name, opts = {}) {
  const { data } = await send('Page.captureScreenshot', { format: 'png', ...opts })
  const file = path.join(OUT, `${name}.png`)
  await fs.writeFile(file, Buffer.from(data, 'base64'))
  console.log('  截图 →', file)
}
async function viewport(width, height, { mobile = false } = {}) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile })
  await send('Emulation.setTouchEmulationEnabled', mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false })
}

await send('Page.enable')
await send('Runtime.enable')
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `
    window.__errs = [];
    window.addEventListener('error', e => window.__errs.push('error: ' + (e.message || '')));
    window.addEventListener('unhandledrejection', e => window.__errs.push('reject: ' + (e.reason && e.reason.message || '')));
    window.__cap = {};
    (function () {
      const orig = window.fetch;
      window.fetch = function (...args) {
        return orig.apply(this, args).then(res => {
          try {
            const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
            if (url.indexOf('/api/auth/captcha') >= 0 && res.ok) {
              res.clone().json().then(d => { if (d && d.devAnswer) window.__cap[d.id] = d.devAnswer; }).catch(() => {});
            }
          } catch (e) {}
          return res;
        });
      };
    })();
  `
})

async function login() {
  await waitFor(`document.querySelector('.login-submit') || document.querySelector('.app-shell')`, '登录页就绪', 25000)
  if (await js(`!!document.querySelector('.app-shell')`)) return
  if (await js(`!!document.querySelector('#captcha')`)) {
    await waitFor(`Object.keys(window.__cap || {}).length > 0`, '验证码就绪', 20000)
    const answer = await js(`(() => { const k = Object.keys(window.__cap); return window.__cap[k[k.length - 1]] })()`)
    await js(`(() => { const el = document.querySelector('#captcha'); el.value = ${JSON.stringify(answer)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  }
  await js(`(() => {
    const set = (sel, v) => { const el = document.querySelector(sel); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })) }
    set('#user', 'admin'); set('#pwd', 'admin123'); return true
  })()`)
  await sleep(150)
  await js(`document.querySelector('.login-submit').click()`)
  await waitFor(`document.querySelector('.app-shell')`, '登录完成')
}

/** 用管理员令牌在 Node 侧建几条分享，覆盖不同提取码 / 有效期 / 浏览状态 */
let adminToken = ''
async function adminLogin() {
  let r = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin123' })
  })
  let d = await r.json()
  if (d?.error?.code === 'CAPTCHA_REQUIRED') {
    const cap = await (await fetch(`${BASE}/api/auth/captcha`)).json()
    r = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123', captchaId: cap.id, captchaCode: cap.devAnswer })
    })
    d = await r.json()
  }
  if (!d?.accessToken) throw new Error('管理员登录失败：' + JSON.stringify(d))
  adminToken = d.accessToken
}

async function apiCall(url, method = 'GET', body) {
  const res = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  return res.json()
}

async function cleanupShares() {
  const list = await apiCall('/api/shares?pageSize=200')
  const ids = (list.items || []).filter(i => i.path.startsWith('/_分享样例')).map(i => i.id)
  if (ids.length) await apiCall('/api/shares/batch-delete', 'POST', { ids })
  return ids.length
}

async function seedShares() {
  const dir = '/_分享样例'
  const jobs = [
    { path: dir + '/产品原型.pdf', code: 'proto', expireMode: 'forever' },
    { path: dir + '/设计规范.md', code: 'ui88', expireMode: 'days', expireDays: 7 },
    { path: dir + '/演示视频.mp4', code: 'vid2', expireMode: 'days', expireDays: 30 },
    { path: dir + '/数据汇总.csv', code: 'csv7', expireMode: 'days', expireDays: 1 },
    { path: dir, code: 'fold', expireMode: 'forever' },
    { path: dir + '/设计规范.md', requireCode: false, expireMode: 'forever' }
  ]
  const out = []
  for (const job of jobs) {
    const d = await apiCall('/api/shares', 'POST', job)
    if (d?.id) out.push(d)
  }
  // 制造一些像样的浏览量：提取码验证一次就记一次浏览
  const targets = [[0, 14], [1, 3], [3, 1], [4, 2]]
  for (const [i, times] of targets) {
    const s = out[i]
    if (!s) continue
    for (let n = 0; n < times; n++) {
      await fetch(`${BASE}/api/public/shares/${s.id}/verify`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: s.code })
      }).catch(() => {})
    }
  }
  return out.map(s => ({ id: s.id, name: s.name, code: s.code }))
}

const report = {}
await viewport(1440, 900)
await send('Page.navigate', { url: BASE })
await sleep(1200)
await login()
await sleep(1200)

await adminLogin()
await cleanupShares()
const seeded = await seedShares()
report.预置分享 = seeded.length
console.log('  预置分享：', seeded.map(s => s.name + ' / ' + s.code).join('，'))

/* ---------- 打开分享记录 ---------- */
await js(`(() => { const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('分享记录')); if (b) b.click(); return !!b })()`)
await waitFor(`document.querySelector('.share-table') || document.querySelector('.share-empty')`, '分享记录页出现')
await sleep(700)

report.记录行数 = await js(`document.querySelectorAll('.share-table .share-tr:not(.share-th)').length`)
report.表头文案 = await js(`[...document.querySelectorAll('.share-th .share-col-sort, .share-th .share-col-time, .share-th .share-col-name')].map(e => e.textContent.trim().replace(/\\s+/g, ' '))`)
report.顶部统计 = await js(`document.querySelector('.share-stat')?.textContent?.replace(/\\s+/g, ' ').trim() || ''`)
report.提取码默认隐藏 = await js(`[...document.querySelectorAll('.share-code code')].every(e => e.textContent.includes('•'))`)

/* 列对齐：表头与行内同一列应当左右边缘一致 */
report.列对齐 = await js(`(() => {
  const box = el => { const r = el.getBoundingClientRect(); return { l: Math.round(r.left), r: Math.round(r.right) } }
  const th = document.querySelector('.share-th')
  const row = document.querySelector('.share-table .share-tr:not(.share-th)')
  const pick = (el, i) => el.children[i]
  const pairs = [[1, '文件'], [2, '提取码'], [3, '浏览次数'], [4, '有效期'], [6, '分享时间']]
  const out = {}
  for (const [i, label] of pairs) {
    const a = box(pick(th, i)); const b = box(pick(row, i))
    out[label] = { 左差: a.l - b.l, 右差: a.r - b.r }
  }
  return out
})()`)

await shot('shares-01-desktop')
await viewport(1440, 900)

/* ---------- 排序：按浏览次数 ---------- */
await js(`[...document.querySelectorAll('.share-th .share-col-sort')].find(b => b.textContent.includes('浏览次数')).click()`)
await sleep(600)
report.按浏览量排序 = {
  顺序: await js(`[...document.querySelectorAll('.share-views')].map(e => parseInt(e.textContent) || 0)`),
  激活项: await js(`document.querySelector('.share-th .share-col-sort.active')?.textContent?.trim().replace(/\\s+/g, '') || ''`)
}
await shot('shares-02-sort-views')

/* ---------- 筛选：已过期 / 有效 ---------- */
await js(`[...document.querySelectorAll('.share-filter-chip')].find(b => b.textContent.includes('有效')).click()`)
await sleep(700)
report.筛选有效 = await js(`[...document.querySelectorAll('.share-table .share-tr:not(.share-th)')].every(r => !r.classList.contains('dim'))`)
await js(`[...document.querySelectorAll('.share-filter-chip')].find(b => b.textContent.includes('全部')).click()`)
await sleep(700)

/* ---------- 显示提取码 ---------- */
await js(`document.querySelector('.share-reveal').click()`)
await sleep(400)
report.显示提取码 = await js(`[...document.querySelectorAll('.share-code code')].map(e => e.textContent.trim())`)
await shot('shares-03-reveal')
await js(`document.querySelector('.share-reveal').click()`)
await sleep(300)

/* ---------- 批量选择 ---------- */
await js(`document.querySelectorAll('.share-check input')[0].click()`)
await sleep(300)
report.全选数量 = await js(`document.querySelectorAll('.share-check input:checked').length`)
report.批量操作条 = await js(`!!document.querySelector('.share-selection-bar')`)
await shot('shares-04-batch')
await js(`document.querySelectorAll('.share-check input')[0].click()`)
await sleep(300)

/* ---------- 修改弹窗 ---------- */
await js(`[...document.querySelectorAll('.share-ops .share-icon-mini')].find(b => b.title.includes('修改')).click()`)
await waitFor(`document.querySelector('.modal .share-code-row')`, '修改弹窗出现')
await sleep(500)
report.修改弹窗 = await js(`({
  标题: document.querySelector('.modal-header span:not(.modal-header-icon)')?.textContent?.trim() || '',
  链接: document.querySelector('.share-link-text')?.textContent?.trim() || '',
  提取码: document.querySelector('.modal .share-code-row input')?.value || '',
  保存禁用: !!document.querySelector('.modal-footer .btn-primary')?.disabled
})`)
await shot('shares-05-edit')
await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
await sleep(500)

/* ---------- 创建弹窗（从文件右键菜单进入） ---------- */
await js(`(() => { const b = [...document.querySelectorAll(".view-switch button")].find(x => (x.title || "").includes("网格视图")); if (b) b.click(); return !!b })()`)
await sleep(800)
await send('Page.navigate', { url: `${BASE}/#/_分享样例` })
await sleep(900)
await js(`(() => { const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('本地存储')); if (b) b.click(); return !!b })()`)
await sleep(700)
await js(`(() => {
  const c = [...document.querySelectorAll('.file-item')].find(x => (x.querySelector('.file-name')?.textContent || '').includes('_分享样例'))
  if (c) { c.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true }
  return false
})()`)
await sleep(1300)
const fileRect = await js(`(() => {
  const c = [...document.querySelectorAll('.file-item')].find(x => (x.querySelector('.file-name')?.textContent || '').includes('设计规范'))
  if (!c) return null
  const r = c.getBoundingClientRect()
  return { x: Math.round(r.left + 20), y: Math.round(r.top + 20) }
})()`)
if (fileRect) {
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: fileRect.x, y: fileRect.y, button: 'right', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: fileRect.x, y: fileRect.y, button: 'right', clickCount: 1 })
  await sleep(500)
  await js(`(() => { const b = [...document.querySelectorAll('.context-menu .popover-item')].find(x => x.textContent.includes('分享')); if (b) b.click(); return !!b })()`)
  await waitFor(`document.querySelector('.share-create-btn')`, '创建分享弹窗出现')
  await sleep(500)
  report.创建弹窗 = await js(`({
    选项卡: [...document.querySelectorAll('.share-tabs .btn')].map(b => b.textContent.trim()),
    有效期选项: [...document.querySelectorAll('.modal .share-chip')].map(b => b.textContent.trim()),
    提取码提示: document.querySelector('.modal .share-code-row input')?.placeholder || ''
  })`)
  await shot('shares-06-create')

  // 自定义提取码并创建
  await js(`(() => {
    const el = document.querySelector('.modal .share-code-row input')
    el.value = 'demo9'; el.dispatchEvent(new Event('input', { bubbles: true }))
    const chip = [...document.querySelectorAll('.modal .share-chip')].find(b => b.textContent.includes('7 天'))
    chip.click(); return true
  })()`)
  await sleep(300)
  await js(`document.querySelector('.share-create-btn').click()`)
  await waitFor(`document.querySelector('.share-result')`, '分享创建完成')
  await sleep(600)
  report.创建结果 = await js(`({
    链接: document.querySelector('.share-result-url')?.textContent?.trim() || '',
    提取码: document.querySelector('.share-result-code b')?.textContent?.trim() || '',
    有效期: document.querySelector('.share-result-head .chip')?.textContent?.trim() || '',
    有二维码: !!document.querySelector('.share-qr img')
  })`)
  await shot('shares-07-created')
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await sleep(400)
}

/* ---------- 访客分享页：需要提取码的文件 ---------- */
const withCode = seeded.find(s => s.name === '产品原型.pdf')
await send('Page.navigate', { url: `${BASE}/s/${withCode.id}` })
await waitFor(`document.querySelector('.public-code-card') || document.querySelector('.public-empty')`, '访客页出现')
await sleep(700)
report.访客页需要提取码 = await js(`!!document.querySelector('.public-code-card')`)
await shot('shares-08-public-code')

await js(`(() => {
  const el = document.querySelector('.public-code-input')
  el.value = 'wrong'; el.dispatchEvent(new Event('input', { bubbles: true }))
  document.querySelector('.public-code-row .btn').click(); return true
})()`)
await sleep(900)
report.错误提取码提示 = await js(`document.querySelector('.public-error')?.textContent?.trim() || ''`)

await js(`(() => {
  const el = document.querySelector('.public-code-input')
  el.value = ${JSON.stringify(withCode.code)}; el.dispatchEvent(new Event('input', { bubbles: true }))
  document.querySelector('.public-code-row .btn').click(); return true
})()`)
await waitFor(`document.querySelector('.public-file-card')`, '提取成功')
await sleep(700)
report.访客页文件信息 = await js(`({
  名称: document.querySelector('.public-file-meta h1')?.textContent?.trim() || '',
  元信息: document.querySelector('.public-file-meta p')?.textContent?.replace(/\\s+/g, ' ').trim() || '',
  有下载按钮: !!document.querySelector('.public-download-btn')
})`)
await shot('shares-09-public-file')

/* ---------- 访客分享页：文件夹 ---------- */
const folder = seeded.find(s => s.name === '_分享样例')
await send('Page.navigate', { url: `${BASE}/s/${folder.id}` })
await waitFor(`document.querySelector('.public-code-card') || document.querySelector('.public-file-card')`, '文件夹分享页出现')
await sleep(600)
if (await js(`!!document.querySelector('.public-code-card')`)) {
  await js(`(() => {
    const el = document.querySelector('.public-code-input')
    el.value = ${JSON.stringify(folder.code)}; el.dispatchEvent(new Event('input', { bubbles: true }))
    document.querySelector('.public-code-row .btn').click(); return true
  })()`)
  await waitFor(`document.querySelector('.public-file-card')`, '文件夹提取成功')
  await sleep(800)
}
report.访客页目录 = await js(`[...document.querySelectorAll('.public-row-name')].map(e => e.textContent.trim())`)
await shot('shares-10-public-folder')

/* ---------- 窄屏 / 深色 ---------- */
await send('Page.navigate', { url: BASE })
await sleep(1000)
await login()
await sleep(1200)
await js(`(() => { const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('分享记录')); if (b) b.click(); return !!b })()`)
await waitFor(`document.querySelector('.share-table')`, '分享记录页出现')
await sleep(600)

await viewport(1024, 820)
await sleep(700)
report.平板横向溢出 = await js(`document.documentElement.scrollWidth - window.innerWidth`)
await shot('shares-11-tablet')

await viewport(390, 844, { mobile: true })
await sleep(800)
report.手机横向溢出 = await js(`document.documentElement.scrollWidth - window.innerWidth`)
report.手机列数 = await js(`(() => {
  const row = document.querySelector('.share-table .share-tr:not(.share-th)')
  return [...row.children].filter(el => getComputedStyle(el).display !== 'none').length
})()`)
await shot('shares-12-phone')

// 深色
await js(`document.documentElement.dataset.theme = 'dark'; localStorage.setItem('cd-theme','dark'); true`)
await viewport(1440, 900)
await sleep(800)
await shot('shares-13-dark')

report.控制台问题 = await js(`window.__errs`)

console.log('\n报告：')
for (const [k, v] of Object.entries(report)) console.log(' ', k, '=', JSON.stringify(v))

await cleanupShares()
await fs.rm(FIXTURE, { recursive: true, force: true })
ws.close()
chrome.kill()
