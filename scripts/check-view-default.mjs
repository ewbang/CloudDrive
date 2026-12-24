/**
 * 文件列表「默认列表视图」回归（无头 Chrome + CDP）。
 *
 * 验证三件事：
 *   1. 全新浏览器（无任何本地偏好）打开就是列表视图，不是网格；
 *   2. 用户手动切到网格后，刷新（重开）仍然保持网格——默认值只影响「没选过」的人；
 *   3. 清掉 cd-view 偏好后回到列表。
 *
 * 前置：服务在 5052 运行（前端产物已构建）。
 * 运行：node scripts/check-view-default.mjs
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = 'http://localhost:5052'
const PORT = 9338

const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
const check = (name, ok, extra = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`)
}

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-view-'))
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--disable-extensions', '--window-size=1440,900', 'about:blank'
], { stdio: 'ignore' })

async function waitDevtools() {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok) return } catch { /* 还没起来 */ }
    await sleep(200)
  }
  throw new Error('Chrome DevTools 未就绪')
}
await waitDevtools()
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = targets.find(t => t.type === 'page')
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
async function waitFor(expr, label, timeout = 25000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (await js(`!!(${expr})`)) return true
    await sleep(150)
  }
  throw new Error(`等待超时: ${label}`)
}

await send('Page.enable')
await send('Runtime.enable')
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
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

async function login() {
  await waitFor(`document.querySelector('.login-submit')`, '登录页就绪')
  const hasCaptcha = await js(`!!document.querySelector('#captcha')`)
  let answer = ''
  if (hasCaptcha) {
    await waitFor(`Object.keys(window.__cap || {}).length > 0`, '验证码挑战就绪', 20000)
    answer = await js(`(() => { const k = Object.keys(window.__cap); return window.__cap[k[k.length - 1]] })()`)
  }
  await js(`(() => {
    const set = (sel, v) => { const el = document.querySelector(sel); if (!el) return; el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })) }
    set('#user', 'admin'); set('#pwd', 'admin123'); set('#captcha', ${JSON.stringify(answer)}); return true
  })()`)
  await sleep(150)
  await js(`document.querySelector('.login-submit').click()`)
  await waitFor(`document.querySelector('.app-shell')`, '登录完成')
}

/** 当前生效的视图 + 工具栏高亮状态 + 本地偏好 */
async function viewState() {
  return js(`(() => {
    const list = !!document.querySelector('.file-list')
    const grid = !!document.querySelector('.file-grid')
    const btn = sel => document.querySelector(\`button[aria-label="\${sel}"]\`)
    return {
      kind: list ? 'list' : grid ? 'grid' : 'none',
      listActive: !!btn('列表视图')?.classList.contains('active'),
      gridActive: !!btn('网格视图')?.classList.contains('active'),
      pref: localStorage.getItem('cd-view'),
      rows: document.querySelectorAll('.file-list > *').length
    }
  })()`)
}

console.log('全新浏览器配置打开首页…')
await send('Page.navigate', { url: BASE })
await sleep(1200)
await login()
await sleep(1000)

const first = await viewState()
console.log('  首次进入：', JSON.stringify(first))
check('默认就是列表视图', first.kind === 'list', `kind=${first.kind}`)
check('工具栏「列表视图」处于选中态', first.listActive === true)
check('默认不写入本地偏好（没选过就不落盘）', first.pref === null, `pref=${first.pref}`)

/* ---------- 手动切到网格 → 刷新应保持 ---------- */
await js(`document.querySelector('button[aria-label="网格视图"]')?.click()`)
await sleep(600)
const afterGrid = await viewState()
check('点击网格后切到网格视图', afterGrid.kind === 'grid', `kind=${afterGrid.kind}`)
check('网格选择被写入本地偏好', afterGrid.pref === 'grid', `pref=${afterGrid.pref}`)

await send('Page.reload')
await sleep(1500)
await waitFor(`document.querySelector('.file-grid, .file-list')`, '刷新后文件区就绪')
const afterReload = await viewState()
console.log('  刷新后：', JSON.stringify(afterReload))
check('刷新后仍保持网格（尊重用户选择）', afterReload.kind === 'grid', `kind=${afterReload.kind}`)

/* ---------- 清掉偏好 → 回到默认列表 ---------- */
await js(`localStorage.removeItem('cd-view'); true`)
await send('Page.reload')
await sleep(1500)
await waitFor(`document.querySelector('.file-grid, .file-list')`, '再次刷新后文件区就绪')
const backToDefault = await viewState()
console.log('  清除偏好后：', JSON.stringify(backToDefault))
check('清除偏好后回到列表（默认值生效）', backToDefault.kind === 'list', `kind=${backToDefault.kind}`)

/* ---------- 手机视口：列表默认不能把页面撑出横向滚动 ---------- */
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
await send('Page.reload')
await sleep(1500)
await waitFor(`document.querySelector('.file-grid, .file-list')`, '手机视口文件区就绪')
const mobile = await js(`(() => ({
  overflow: document.documentElement.scrollWidth - window.innerWidth,
  kind: document.querySelector('.file-list') ? 'list' : 'grid',
  headVisible: (() => { const h = document.querySelector('.list-head'); return !!h && h.getBoundingClientRect().width > 0 })()
}))()`)
console.log('  手机视口：', JSON.stringify(mobile))
check('手机视口也是列表视图', mobile.kind === 'list')
check('手机视口无横向溢出', mobile.overflow <= 0, `overflow=${mobile.overflow}px`)
await fs.mkdir(path.resolve('shots'), { recursive: true })
const { data } = await send('Page.captureScreenshot', { format: 'png' })
const file = path.resolve('shots', 'view-default-mobile.png')
await fs.writeFile(file, Buffer.from(data, 'base64'))
console.log('  截图 →', file)

ws.close()
chrome.kill()
const failedCount = results.filter(r => !r.ok).length
console.log(`\n${results.length - failedCount}/${results.length} 通过`)
process.exit(failedCount ? 1 : 0)
