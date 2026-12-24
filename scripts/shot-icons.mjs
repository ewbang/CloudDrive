/**
 * 文件类型图标一致性验证（无头 Chrome + CDP）。
 * 目标：本地与云存储的文件/文件夹图标使用同一套图形与配色；网格/列表/搜索/属性/预览保持一致。
 * 运行：node scripts/shot-icons.mjs（需先启动服务）
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = 'http://localhost:5052'
const PORT = 9341
const OUT = path.resolve('shots')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-icons-'))
await fs.mkdir(OUT, { recursive: true })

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
async function shot(name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' })
  const file = path.join(OUT, `${name}.png`)
  await fs.writeFile(file, Buffer.from(data, 'base64'))
  console.log('  截图 →', file)
}

await send('Page.enable')
await send('Runtime.enable')
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `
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

/* ---------- 本地：图标样例目录 ---------- */
await send('Page.navigate', { url: `${BASE}/#/图表示例` })
await sleep(600)
await js(`(() => {
  const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('本地存储'))
  if (b) b.click(); return !!b
})()`)
await sleep(900)
report.根目录图标 = await js(`[...document.querySelectorAll('.file-item')].map(c => ({
  name: (c.querySelector('.file-name')?.textContent || '').trim(),
  variant: [...c.querySelector('.ft-icon')?.classList || []].filter(x => x.startsWith('ft-')).join(',')
})).slice(0, 10)`)
await shot('icons-01-local-root')

// 进入样例目录（若不存在，保持根目录）
await js(`(() => {
  const c = [...document.querySelectorAll('.file-item')].find(x => (x.querySelector('.file-name')?.textContent || '').includes('图表示例'))
  if (c) { c.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true }
  return false
})()`)
await sleep(1500)
report.样例目录图标 = await js(`[...document.querySelectorAll('.file-item')].map(c => ({
  name: (c.querySelector('.file-name')?.textContent || '').trim(),
  variant: [...c.querySelector('.ft-icon')?.classList || []].find(x => x.startsWith('ft-')),
  label: (c.querySelector('.ft-svg text')?.textContent || '').trim()
}))`)
await shot('icons-02-local-grid')

// 列表视图
await js(`(() => { const b = [...document.querySelectorAll(".view-switch button")].find(x => (x.title || "").includes("列表视图")); if (b) b.click(); return !!b })()`)
await sleep(900)
report.列表视图图标 = await js(`[...document.querySelectorAll('.file-item')].map(c => ({
  name: (c.querySelector('.file-name')?.textContent || '').trim(),
  variant: [...c.querySelector('.ft-icon')?.classList || []].find(x => x.startsWith('ft-')),
  box: (() => { const el = c.querySelector('.ft-icon'); if (!el) return ''; const r = el.getBoundingClientRect(); return Math.round(r.width) + 'x' + Math.round(r.height) })()
})).slice(0, 10)`)
await shot('icons-03-local-list')

/* ---------- 3x 局部放大，检查路径细节 ---------- */
{
  const clip = await js(`(() => {
    const c = document.querySelector('.file-item'); if (!c) return null
    const r = c.getBoundingClientRect()
    return { x: Math.max(0, r.x - 8), y: Math.max(0, r.y - 8), width: Math.min(760, window.innerWidth - r.x), height: 190 }
  })()`)
  if (clip) {
    const { data } = await send('Page.captureScreenshot', { format: 'png', clip: { ...clip, scale: 3 } })
    await fs.writeFile(path.join(OUT, 'icons-12-zoom.png'), Buffer.from(data, 'base64'))
    console.log('  截图 →', path.join(OUT, 'icons-12-zoom.png'))
  }
}

/* ---------- 属性弹窗 ---------- */
await js(`(() => {
  const c = [...document.querySelectorAll('.file-item')].find(x => (x.querySelector('.file-name')?.textContent || '').includes('.pdf'))
  if (!c) return false
  c.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 400, clientY: 300 }))
  return true
})()`)
await sleep(500)
await js(`(() => { const b = [...document.querySelectorAll('.context-menu .menu-item, .context-menu button')].find(x => x.textContent.includes('属性')); if (b) b.click(); return !!b })()`)
await sleep(800)
report.属性弹窗图标 = await js(`(() => { const el = document.querySelector('.prop-head .ft-icon'); return el ? [...el.classList].find(x => x.startsWith('ft-')) : '' })()`)
await shot('icons-04-properties')
await js(`document.querySelector('button[aria-label="关闭"]')?.click()`)
await sleep(400)

/* ---------- 搜索面板 ---------- */
await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))`)
await sleep(600)
await js(`(() => { const el = document.querySelector('.sp-input, .sp-field input'); if (el) { el.value = 'e'; el.dispatchEvent(new Event('input', { bubbles: true })) } return !!el })()`)
await sleep(1600)
report.搜索图标 = await js(`[...document.querySelectorAll('.sp-row')].map(r => ({
  name: (r.querySelector('.sp-row-name')?.textContent || '').trim(),
  variant: [...r.querySelector('.ft-icon')?.classList || []].find(x => x.startsWith('ft-'))
})).slice(0, 8)`)
await shot('icons-05-search')
await js(`document.querySelector('.sp-close, .sp-phone .sp-cancel')?.click()`)
await sleep(300)
await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
await sleep(400)

/* ---------- 云存储：同一批类型 ---------- */
await js(`(() => {
  const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('阿里云存储'))
  if (b) b.click(); return !!b
})()`)
await sleep(2400)
report.云端图标 = await js(`[...document.querySelectorAll('.file-item')].map(c => ({
  name: (c.querySelector('.file-name')?.textContent || '').trim(),
  variant: [...c.querySelector('.ft-icon')?.classList || []].find(x => x.startsWith('ft-')),
  label: (c.querySelector('.ft-svg text')?.textContent || '').trim()
})).slice(0, 10)`)
report.云端文件夹用统一folder图标 = await js(`(() => {
  const dirs = [...document.querySelectorAll('.file-item')].filter(c => (c.querySelector('.file-meta')?.textContent || '').includes('文件夹'))
  return dirs.every(c => c.querySelector('.ft-folder'))
})()`)
await shot('icons-06-cloud')

/* ---------- 深色主题 ---------- */
await js(`(() => { const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('深色模式')); if (b) b.click(); return !!b })()`)
await sleep(900)
await shot('icons-07-cloud-dark')
await js(`(() => { const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('本地存储')); if (b) b.click(); return !!b })()`)
await sleep(1200)
await js(`(() => {
  const c = [...document.querySelectorAll('.file-item')].find(x => (x.querySelector('.file-name')?.textContent || '').includes('图表示例'))
  if (c) { c.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true }
  return false
})()`)
await sleep(1600)
await shot('icons-08-local-dark')
await js(`(() => { const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('浅色模式')); if (b) b.click(); return !!b })()`)
await sleep(600)

/* ---------- 手机 ---------- */
await viewport(390, 844, { mobile: true })
await sleep(900)
await shot('icons-09-phone')
report.手机横向溢出 = await js(`document.documentElement.scrollWidth - window.innerWidth`)

console.log('\n===== 验证结果 =====')
console.log(JSON.stringify(report, null, 1))
ws.close()
chrome.kill()
