/**
 * 字体排版检查：登录页 / 列表 / 网格 / 搜索 / 设置 / 属性 / 深色 / 手机。
 * 同时量一组关键文本的 computed 字体，确认字号阶梯与字重生效。
 * 运行：node scripts/shot-type.mjs（需先启动服务）
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = 'http://localhost:5052'
const PORT = 9345
const OUT = path.resolve('shots')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-type-'))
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
await sleep(1500)

/* ---------- 登录页 ---------- */
await waitFor(`document.querySelector('.login-submit')`, '登录表单')
report.登录页字体 = await js(`(() => {
  const pick = sel => {
    const el = document.querySelector(sel); if (!el) return null
    const s = getComputedStyle(el)
    return { 字号: s.fontSize, 字重: s.fontWeight, 行高: s.lineHeight, 字族: s.fontFamily.split(',')[0] }
  }
  return { 标题: pick('.login-pane h1'), 说明: pick('.login-pane p'), 输入框: pick('.login-form input') || pick('input') }
})()`)
await shot('type-01-login')

await login()
await sleep(1500)

/* ---------- 文件区 ---------- */
report.主要文本 = await js(`(() => {
  const pick = sel => {
    const el = document.querySelector(sel); if (!el) return null
    const s = getComputedStyle(el)
    return { 字号: s.fontSize, 字重: s.fontWeight, 行高: s.lineHeight, 数字对齐: s.fontVariantNumeric }
  }
  return {
    页面标题: pick('.content-title'),
    副标题: pick('.content-sub'),
    文件名: pick('.file-name'),
    元信息: pick('.file-meta'),
    侧栏项: pick('.sidebar-scroll .nav-item'),
    侧栏分组: pick('.nav-section-title'),
    状态栏: pick('.status-bar'),
    按钮: pick('.btn'),
    HTML基础字号: getComputedStyle(document.documentElement).fontSize,
    正文字族: getComputedStyle(document.body).fontFamily.split(',')[0]
  }
})()`)
await shot('type-02-grid')

await js(`(() => { const b = [...document.querySelectorAll(".view-switch button")].find(x => (x.title || "").includes("列表视图")); if (b) b.click(); return !!b })()`)
await sleep(900)
report.列表文本 = await js(`(() => {
  const pick = sel => { const el = document.querySelector(sel); if (!el) return null; const s = getComputedStyle(el); return s.fontSize + ' / ' + s.fontWeight + ' / ' + s.fontVariantNumeric }
  return { 表头: pick('.list-head .lh-sort'), 大小: pick('.file-list .file-meta'), 时间: pick('.file-list .file-date') }
})()`)
report.列表列宽对齐 = await js(`(() => {
  const box = sel => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return Math.round(r.right) }
  return { 表头大小右: box('.list-head .lh-size'), 行大小右: box('.file-list .file-meta'), 表头时间右: box('.list-head .lh-mtime'), 行时间右: box('.file-list .file-date') }
})()`)
report.文字是否被裁 = await js(`[...document.querySelectorAll('.file-list .file-name')].map(e => e.scrollWidth - e.clientWidth).filter(v => v > 0).length`)
await shot('type-03-list')

/* ---------- 搜索面板 ---------- */
await js(`(() => { const b = document.querySelector('.search-kbd') || document.querySelector('.search-toggle'); if (b) b.click(); return !!b })()`)
await sleep(700)
await js(`(() => {
  const i = document.querySelector('.sp-input'); if (!i) return false
  i.value = 'pdf'; i.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
await sleep(1400)
report.搜索字体 = await js(`(() => {
  const n = document.querySelector('.sp-row-name'), p = document.querySelector('.sp-row-path')
  return { 名称: n ? getComputedStyle(n).fontSize + ' / ' + getComputedStyle(n).fontWeight : null, 路径: p ? getComputedStyle(p).fontSize : null }
})()`)
await shot('type-04-search')
await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
await sleep(500)

/* ---------- 设置弹窗 ---------- */
await js(`(() => { const b = [...document.querySelectorAll('.nav-item')].find(x => x.textContent.includes('站点设置')); if (b) b.click(); return !!b })()`)
await sleep(1300)
report.设置字体 = await js(`(() => {
  const h = document.querySelector('.settings-section-head h3'), l = document.querySelector('.settings-field-head label, .sf-label')
  return { 小标题: h ? getComputedStyle(h).fontSize + ' / ' + getComputedStyle(h).fontWeight : null, 字段名: l ? getComputedStyle(l).fontSize + ' / ' + getComputedStyle(l).fontWeight : null }
})()`)
await shot('type-05-settings')
await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
await sleep(600)

/* ---------- 深色 ---------- */
await js(`document.documentElement.dataset.theme = 'dark'`)
await sleep(500)
await shot('type-06-list-dark')
await js(`document.documentElement.dataset.theme = 'light'`)
await sleep(300)

/* ---------- 手机 ---------- */
await viewport(390, 844, { mobile: true })
await sleep(900)
report.手机 = await js(`(() => {
  const el = document.querySelector('.content-title')
  return {
    标题: el ? getComputedStyle(el).fontSize : null,
    横向溢出: document.documentElement.scrollWidth - window.innerWidth,
    行高: el ? getComputedStyle(el).lineHeight : null
  }
})()`)
await shot('type-07-phone')

report.控制台问题 = await js(`(window.__errs || []).slice(0, 5)`)
console.log(JSON.stringify(report, null, 2))
ws.close()
chrome.kill()
