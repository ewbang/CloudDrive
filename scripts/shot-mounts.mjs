/**
 * 存储空间双挂载验证（无头 Chrome + CDP，无第三方依赖）。
 * 断言：启用云存储后，侧边栏同时出现「本地存储」与「阿里云存储」，本地文件不被隐藏，
 *       云端目录可进入，设置面板给出挂载路径调整提示。
 * 运行：node scripts/shot-mounts.mjs（需先启动服务）
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = 'http://localhost:5052'
const PORT = 9337
const OUT = path.resolve('shots')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-mount-'))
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
console.log('打开页面并登录…')
await viewport(1440, 900)
await send('Page.navigate', { url: BASE })
await sleep(1200)
await login()
await sleep(1200)

/* ---------- 侧边栏「存储空间」 ---------- */
report.侧栏存储空间 = await js(`[...document.querySelectorAll('.sidebar-scroll .nav-item')].map(e => (e.querySelector('.nav-label')?.textContent || '').trim()).filter(t => t)`)
report.有本地存储 = await js(`[...document.querySelectorAll('.sidebar-scroll .nav-label')].some(e => e.textContent.includes('本地存储'))`)
report.有阿里云存储 = await js(`[...document.querySelectorAll('.sidebar-scroll .nav-label')].some(e => e.textContent.includes('阿里云存储'))`)
report.根目录条目 = await js(`[...document.querySelectorAll('.file-name')].map(e => e.textContent.trim()).slice(0, 8)`)
report.根目录不含挂载目录 = await js(`![...document.querySelectorAll('.file-name')].some(e => e.textContent.trim() === 'oss' || e.textContent.trim() === '阿里云存储')`)
await shot('mounts-01-desktop-root')

/* ---------- 进入阿里云存储 ---------- */
await js(`(() => {
  const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('阿里云存储'))
  if (b) b.click(); return !!b
})()`)
await sleep(2200)
report.云端路径 = await js(`location.hash || decodeURIComponent(document.querySelector('.crumb-current, .breadcrumb')?.textContent?.trim() || '')`)
report.云端标题 = await js(`document.querySelector('.toolbar h2, .page-title')?.textContent?.trim() || ''`)
report.云端条目 = await js(`[...document.querySelectorAll('.file-name')].map(e => e.textContent.trim()).slice(0, 8)`)
await shot('mounts-02-desktop-oss')

/* ---------- 回到本地存储 ---------- */
await js(`(() => {
  const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('本地存储'))
  if (b) b.click(); return !!b
})()`)
await sleep(1500)
report.回到本地条目 = await js(`[...document.querySelectorAll('.file-name')].map(e => e.textContent.trim()).slice(0, 6)`)
await shot('mounts-03-desktop-local')

/* ---------- 设置面板 · 云存储页签 ---------- */
await js(`(() => {
  const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('站点设置'))
  if (b) b.click(); return !!b
})()`)
await waitFor(`document.querySelector('.settings-layout')`, '站点设置打开')
await sleep(400)
await js(`(() => {
  const b = [...document.querySelectorAll('.settings-nav-item')].find(x => x.textContent.includes('云存储'))
  if (b) b.click(); return !!b
})()`)
await sleep(700)
report.挂载行 = await js(`[...document.querySelectorAll('.oss-mount-row')].map(e => e.textContent.replace(/\\s+/g, ' ').trim())`)
report.挂载调整提示 = await js(`[...document.querySelectorAll('.oss-warn')].map(e => e.textContent.replace(/\\s+/g, ' ').trim().slice(0, 90))`)
report.挂载路径输入框 = await js(`document.querySelector('.settings-pane input[placeholder="/oss"]')?.value || ''`)
await shot('mounts-04-settings-oss')
await js(`document.querySelector('button[aria-label="关闭"]').click()`)
await sleep(500)

/* ---------- 移动到：目录选择器要能选到云端 ---------- */
await js(`(() => {
  const c = document.querySelector('.file-item')
  if (!c) return false
  c.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 300, clientY: 300 }))
  return true
})()`)
await sleep(500)
const openedMove = await js(`(() => {
  const b = [...document.querySelectorAll('.context-menu .menu-item, .context-menu button')].find(x => x.textContent.includes('移动到'))
  if (b) b.click(); return true
})()`)
await sleep(1200)
report.打开移动对话框 = !!openedMove
report.选择器首层行 = await js(`[...document.querySelectorAll('.dir-tree .dir-row')].map(e => e.textContent.replace(/\\s+/g, ' ').trim())`)
await shot('mounts-07-move-picker')
// 点进云端确认能继续浏览
await js(`(() => {
  const b = [...document.querySelectorAll('.dir-tree .dir-row')].find(x => x.textContent.includes('阿里云存储'))
  if (b) b.click(); return !!b
})()`)
await sleep(1500)
report.选择器云端内行 = await js(`[...document.querySelectorAll('.dir-tree .dir-row')].map(e => e.textContent.replace(/\\s+/g, ' ').trim())`)
report.选择器目标路径 = await js(`document.querySelector('.modal .hint strong')?.textContent?.trim() || ''`)
await shot('mounts-08-move-picker-oss')
await js(`document.querySelector('button[aria-label="关闭"]')?.click()`)
await sleep(400)

/* ---------- 手机 / 平板 ---------- */
await viewport(390, 844, { mobile: true })
await sleep(900)
await js(`(() => { const b = document.querySelector('.sidebar-toggle, .mobile-menu, button[aria-label="打开菜单"]'); if (b) b.click(); return !!b })()`)
await sleep(700)
report.手机抽屉存储空间 = await js(`[...document.querySelectorAll('.sidebar .nav-label')].map(e => e.textContent.trim()).filter(t => t)`)
await shot('mounts-05-phone-sidebar')
report.手机横向溢出 = await js(`document.documentElement.scrollWidth - window.innerWidth`)

await viewport(820, 1180, { mobile: true })
await sleep(700)
await shot('mounts-06-tablet')
report.平板横向溢出 = await js(`document.documentElement.scrollWidth - window.innerWidth`)

console.log('\n===== 验证结果 =====')
console.log(JSON.stringify(report, null, 1))
ws.close()
chrome.kill()
