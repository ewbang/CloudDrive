/**
 * 列表视图列对齐 + 排序功能验证（无头 Chrome + CDP）。
 * 运行：node scripts/shot-list.mjs（需先启动服务）
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import fss from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = 'http://localhost:5052'
const PORT = 9343
const OUT = path.resolve('shots')
/** 样例建在服务真正在用的存储根目录里：DATA_ROOT 可能被 .env 改过，不能写死 data/ */
function resolveDataRoot() {
  try {
    const env = fss.readFileSync(path.resolve('.env'), 'utf8')
    const m = /^\s*DATA_ROOT\s*=\s*(.+)$/m.exec(env)
    if (m) return path.resolve(m[1].trim().replace(/^["']|["']$/g, ''))
  } catch { /* 没有 .env 就用默认值 */ }
  return path.resolve('clouddrive_data')
}
const FIXTURE = path.join(resolveDataRoot(), '_列表排序')

const sleep = ms => new Promise(r => setTimeout(r, ms))

/* ---------- 造一批大小 / 时间各不相同的样例，便于验证三种排序 ---------- */
async function buildFixture() {
  await fs.rm(FIXTURE, { recursive: true, force: true })
  await fs.mkdir(path.join(FIXTURE, '项目资料'), { recursive: true })
  await fs.mkdir(path.join(FIXTURE, '归档'), { recursive: true })
  const files = [
    ['A-小文件.txt', 12],
    ['B-中等文档.md', 4096],
    ['C-大文件.pdf', 520 * 1024],
    ['D-截图.png', 36 * 1024],
    ['e-视频.mp4', 900 * 1024]
  ]
  for (const [name, size] of files) {
    await fs.writeFile(path.join(FIXTURE, name), Buffer.alloc(size, 0x61))
  }
  // 时间：A 最早、e 最新
  const base = Date.now() - 9 * 86400000
  const order = ['A-小文件.txt', 'B-中等文档.md', 'C-大文件.pdf', 'D-截图.png', 'e-视频.mp4']
  for (let i = 0; i < order.length; i++) {
    const t = new Date(base + i * 86400000)
    await fs.utimes(path.join(FIXTURE, order[i]), t, t)
  }
  const dirT = new Date(base - 86400000)
  await fs.utimes(path.join(FIXTURE, '项目资料'), dirT, dirT)
  await fs.utimes(path.join(FIXTURE, '归档'), dirT, dirT)
}

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-list-'))
await fs.mkdir(OUT, { recursive: true })
const hadFixture = fss.existsSync(FIXTURE)
await buildFixture()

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

await send('Page.enable')
await send('Runtime.enable')
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `
    window.__cap = {};
    window.__errs = [];
    window.addEventListener('error', e => window.__errs.push('error: ' + (e.message || '')));
    window.addEventListener('unhandledrejection', e => window.__errs.push('reject: ' + (e.reason && e.reason.message || '')));
    window.__errs = [];
    window.addEventListener('error', e => window.__errs.push('error: ' + (e.message || '')));
    window.addEventListener('unhandledrejection', e => window.__errs.push('reject: ' + (e.reason && e.reason.message || '')));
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

async function viewport(width, height, { mobile = false } = {}) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile })
  if (mobile) await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
  else await send('Emulation.setTouchEmulationEnabled', { enabled: false })
}

async function login() {
  await waitFor(`document.querySelector('.login-submit') || document.querySelector('.app-shell')`, '登录页就绪', 25000)
  if (await js(`!!document.querySelector('.app-shell')`)) return
  const hasCaptcha = await js(`!!document.querySelector('#captcha')`)
  if (hasCaptcha) {
    await waitFor(`Object.keys(window.__cap || {}).length > 0`, '验证码挑战就绪', 20000)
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

const report = {}
await viewport(1440, 900)
await send('Page.navigate', { url: BASE })
await sleep(1200)
await login()
await sleep(1400)

/* ---------- 进入样例目录 ---------- */
await send('Page.navigate', { url: `${BASE}/#/_列表排序` })
await sleep(800)
await js(`(() => {
  const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('本地存储'))
  if (b) b.click(); return !!b
})()`)
await sleep(700)
const entered = await js(`(() => {
  const c = [...document.querySelectorAll('.file-item')].find(x => (x.querySelector('.file-name')?.textContent || '').includes('_列表排序'))
  if (c) { c.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true }
  return false
})()`)
report.进入样例目录 = entered
await sleep(1500)

/* ---------- 切到列表视图 ---------- */
await js(`(() => { const b = [...document.querySelectorAll(".view-switch button")].find(x => (x.title || "").includes("列表视图")); if (b) b.click(); return !!b })()`)
await sleep(900)
await waitFor(`document.querySelector('.list-head .lh-sort')`, '列表表头出现')

const names = () => js(`[...document.querySelectorAll('.file-list .file-item')].map(c => (c.querySelector('.file-name')?.textContent || '').trim())`)

/* ---------- 列对齐：表头每列 vs 行内对应单元格 ---------- */
report.列对齐 = await js(`(() => {
  const box = el => { const r = el.getBoundingClientRect(); return { left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10 } }
  const head = {
    size: box(document.querySelector('.list-head .lh-size')),
    mtime: box(document.querySelector('.list-head .lh-mtime'))
  }
  const row = document.querySelector('.file-list .file-item')
  const m = box(row.querySelector('.file-meta'))
  const d = box(row.querySelector('.file-date'))
  const nameH = box(document.querySelector('.list-head .lh-name'))
  const nameR = box(row.querySelector('.file-name'))
  return {
    表头大小: head.size, 行大小: m, 大小差: Math.round((head.size.right - m.right) * 10) / 10,
    表头时间: head.mtime, 行时间: d, 时间差: Math.round((head.mtime.right - d.right) * 10) / 10,
    名称左差: Math.round((nameH.left - nameR.left) * 10) / 10
  }
})()`)

/* ---------- 复选框不与图标重叠 ---------- */
const rowRect = await js(`(() => {
  const r = document.querySelector('.file-list .file-item').getBoundingClientRect()
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
})()`)
await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rowRect.x, y: rowRect.y, button: 'none' })
await sleep(450)
report.复选框与图标 = await js(`(() => {
  const row = document.querySelector('.file-list .file-item')
  const c = row.querySelector('.file-check').getBoundingClientRect()
  const i = row.querySelector('.file-icon').getBoundingClientRect()
  const cs = getComputedStyle(row.querySelector('.file-check'))
  return {
    复选框: [Math.round(c.left), Math.round(c.right), Math.round(c.width)],
    图标: [Math.round(i.left), Math.round(i.right)],
    间距: Math.round(i.left - c.right),
    垂直居中: Math.round((c.top + c.height / 2) - (i.top + i.height / 2)),
    定位: cs.position, 透明度: cs.opacity
  }
})()`)
await shot('list-01-desktop')

/* ---------- 排序：名称 / 大小 / 修改时间 ---------- */
const sortState = () => js(`JSON.parse(localStorage.getItem('cd-sort') || '{}')`)
async function clickSort(col) {
  await js(`document.querySelector('.list-head .lh-${col}').click()`)
  await sleep(500)
}
report.初始排序 = await sortState()
report.初始顺序 = await names()

// 名称：连点两次拿到升序与降序两组
await clickSort('name')
const afterName1 = await sortState()
report[`名称${afterName1.dir === 'desc' ? '降序' : '升序'}`] = await names()
await shot('list-02-name')
await clickSort('name')
const afterName2 = await sortState()
report[`名称${afterName2.dir === 'desc' ? '降序' : '升序'}`] = await names()
report.名称表头激活 = await js(`[...document.querySelectorAll('.list-head .lh-sort')].map(b => b.className.replace('lh-sort ', ''))`)

await clickSort('size')
const afterSize1 = await sortState()
report[`大小${afterSize1.dir === 'desc' ? '降序' : '升序'}`] = await names()
report.大小表头激活 = await js(`[...document.querySelectorAll('.list-head .lh-sort')].map(b => b.className.replace('lh-sort ', ''))`)
await shot('list-03-size')
await clickSort('size')
const afterSize2 = await sortState()
report[`大小${afterSize2.dir === 'desc' ? '降序' : '升序'}`] = await names()

await clickSort('mtime')
const afterTime1 = await sortState()
report[`时间${afterTime1.dir === 'desc' ? '降序' : '升序'}`] = await names()
await shot('list-04-mtime')
await clickSort('mtime')
const afterTime2 = await sortState()
report[`时间${afterTime2.dir === 'desc' ? '降序' : '升序'}`] = await names()

/* 排序偏好刷新后仍保持 */
await clickSort('size')
await send('Page.reload')
await sleep(2600)
await loginSafe()
await sleep(1200)
await js(`(() => { const b = [...document.querySelectorAll(".view-switch button")].find(x => (x.title || "").includes("列表视图")); if (b) b.click(); return !!b })()`)
await sleep(900)
report.刷新后排序 = await js(`(() => {
  const els = [...document.querySelectorAll('.list-head .lh-sort')]
  return els.map(e => e.textContent.trim().replace(/\\s+/g, '') + (e.classList.contains('active') ? '*' : ''))
})()`)
report.刷新后首项 = (await names())[0] || ''

async function loginSafe() {
  if (await js(`!!document.querySelector('.app-shell')`)) return
  await login()
}
await loginSafe()

/* ---------- 网格视图仍正常 ---------- */
await js(`(() => { const b = [...document.querySelectorAll(".view-switch button")].find(x => (x.title || "").includes("网格视图")); if (b) b.click(); return !!b })()`)
await sleep(900)
report.网格视图不受影响 = await js(`!!document.querySelector('.file-grid') && !document.querySelector('.list-head')`)
await shot('list-05-grid')

/* ---------- 深色 + 手机 ---------- */
await js(`(() => { const b = [...document.querySelectorAll(".view-switch button")].find(x => (x.title || "").includes("列表视图")); if (b) b.click(); return !!b })()`)
await sleep(600)
await js(`document.documentElement.dataset.theme = 'dark'`)
await sleep(500)
await shot('list-06-dark')
await js(`document.documentElement.dataset.theme = 'light'`)

await viewport(390, 844, { mobile: true })
await sleep(900)
report.手机复选框 = await js(`(() => {
  const row = document.querySelector('.file-list .file-item')
  if (!row) return null
  const c = row.querySelector('.file-check').getBoundingClientRect()
  const i = row.querySelector('.file-icon').getBoundingClientRect()
  return { 复选框: Math.round(c.width), 间距: Math.round(i.left - c.right), 行宽: Math.round(row.getBoundingClientRect().width) }
})()`)
report.手机横向溢出 = await js(`document.documentElement.scrollWidth - window.innerWidth`)
await shot('list-07-phone')

report.控制台问题 = await js(`(window.__errs || []).slice(0, 5)`)

console.log(JSON.stringify(report, null, 2))
ws.close()
chrome.kill()
await fs.rm(FIXTURE, { recursive: true, force: true })
if (!hadFixture) console.log('样例目录已清理:', !fss.existsSync(FIXTURE))
