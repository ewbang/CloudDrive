/**
 * 图标改造后的运行时检查：加载页面、打开搜索 / 属性 / 设置，收集控制台错误与异常。
 * 运行：node scripts/check-icons.mjs（需先启动服务）
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = 'http://localhost:5052'
const PORT = 9343
const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-check-'))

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
const problems = []
ws.onmessage = ev => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result)
    return
  }
  if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(msg.params.type)) {
    problems.push(msg.params.type + ': ' + msg.params.args.map(a => a.value ?? a.description ?? '').join(' '))
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    problems.push('exception: ' + (msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text))
  }
  if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
    problems.push('log: ' + msg.params.entry.text)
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

await send('Page.enable')
await send('Runtime.enable')
await send('Log.enable')
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
await send('Page.navigate', { url: BASE })
await sleep(1500)

/* 登录（验证码走 devAnswer） */
await waitFor(`document.querySelector('.login-submit') || document.querySelector('.app-shell')`, '首屏')
if (!(await js(`!!document.querySelector('.app-shell')`))) {
  await js(`(() => {
    const set = (sel, v) => { const el = document.querySelector(sel); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })) }
    set('#user', 'admin'); set('#pwd', 'admin123'); return true
  })()`)
  await js(`document.querySelector('.login-submit')?.click()`)
  await sleep(2500)
}

const report = {}
report.已登录 = await js(`!!document.querySelector('.app-shell')`)
report.根目录图标数 = await js(`document.querySelectorAll('.file-item .ft-icon').length`)
report.根目录条目 = await js(`[...document.querySelectorAll('.file-name')].map(e => e.textContent.trim()).slice(0, 6)`)
report.图标类 = await js(`[...document.querySelectorAll('.file-item .ft-icon')].map(e => [...e.classList].filter(c => c.startsWith('ft-')).join('.')).slice(0, 8)`)

/* 云存储 */
await js(`(() => { const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('阿里云存储')); if (b) b.click(); return !!b })()`)
await sleep(2400)
report.云端文件夹图标 = await js(`[...document.querySelectorAll('.file-item')].filter(c => (c.querySelector('.file-meta')?.textContent || '').includes('文件夹')).map(c => [...c.querySelector('.ft-icon').classList].filter(x => x.startsWith('ft-')).join('.'))`)
report.云端无cloud替换 = await js(`document.querySelectorAll('.file-item .ft-cloud').length`)

/* 搜索 */
await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))`)
await sleep(500)
await js(`(() => { const el = document.querySelector('.sp-input, .sp-field input'); if (el) { el.value = 'pdf'; el.dispatchEvent(new Event('input', { bubbles: true })) } return !!el })()`)
await sleep(1500)
report.搜索结果图标数 = await js(`document.querySelectorAll('.sp-row .ft-icon').length`)
await js(`document.querySelector('.sp-close, .sp-cancel')?.click()`)
await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
await sleep(400)

/* 属性弹窗 */
await js(`(() => { const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('本地存储')); if (b) b.click(); return !!b })()`)
await sleep(1200)
await js(`(() => {
  const c = document.querySelector('.file-item'); if (!c) return false
  c.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 400, clientY: 300 })); return true
})()`)
await sleep(400)
await js(`(() => { const b = [...document.querySelectorAll('.context-menu .menu-item, .context-menu button')].find(x => x.textContent.includes('属性')); if (b) b.click(); return !!b })()`)
await sleep(700)
report.属性图标 = await js(`(() => { const el = document.querySelector('.prop-head .ft-icon'); return el ? [...el.classList].filter(x => x.startsWith('ft-')).join('.') : '' })()`)
await js(`document.querySelector('button[aria-label="关闭"]')?.click()`)
await sleep(300)

/* 预览抽屉头部图标 */
await js(`(() => {
  const c = [...document.querySelectorAll('.file-item')].find(x => (x.querySelector('.file-name')?.textContent || '').includes('.pdf'))
  if (!c) return false
  c.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true
})()`)
await sleep(2500)
report.抽屉头部图标 = await js(`(() => { const el = document.querySelector('.drawer-header .ft-icon'); return el ? [...el.classList].filter(x => x.startsWith('ft-')).join('.') : '' })()`)
const drawer = await send('Page.captureScreenshot', { format: 'png' })
await fs.writeFile(path.resolve('shots/icons-11-drawer.png'), Buffer.from(drawer.data, 'base64'))
await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
await sleep(500)

/* 设置弹窗 */
await js(`(() => { const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('站点设置')); if (b) b.click(); return !!b })()`)
await sleep(1200)
report.设置弹窗打开 = await js(`!!document.querySelector('.settings-layout')`)
await js(`document.querySelector('button[aria-label="关闭"]')?.click()`)
await sleep(400)

/* 手机网格视图：确认 48px 图标不溢出、不变形 */
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
await sleep(600)
await js(`(() => { const b = [...document.querySelectorAll(".view-switch button")].find(x => (x.title || "").includes("网格视图")); if (b) b.click(); return !!b })()`)
await sleep(1200)
const shot = await send('Page.captureScreenshot', { format: 'png' })
await fs.writeFile(path.resolve('shots/icons-10-phone-grid.png'), Buffer.from(shot.data, 'base64'))
report.手机网格图标盒 = await js(`[...document.querySelectorAll('.file-item .ft-icon')].map(e => { const r = e.getBoundingClientRect(); return Math.round(r.width) + 'x' + Math.round(r.height) }).slice(0, 4)`)
report.手机横向溢出 = await js(`document.documentElement.scrollWidth - window.innerWidth`)

report.控制台问题 = problems
console.log(JSON.stringify(report, null, 1))
ws.close()
chrome.kill()
