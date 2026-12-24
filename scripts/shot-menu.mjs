/**
 * 全局搜索三端截图验证（无头 Chrome + CDP，无第三方依赖）。
 * 流程：登录 → 唤起搜索面板 → 输入关键词 → 截图（桌面 / 平板 / 手机）。
 * 运行：node scripts/shot-search.mjs
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = 'http://localhost:5052'
const PORT = 9333
const OUT = path.resolve('shots')
const KEYWORD = 'do'

const sleep = ms => new Promise(r => setTimeout(r, ms))

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-shot-'))
await fs.mkdir(OUT, { recursive: true })

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--disable-extensions', '--window-size=1440,900', 'about:blank'
], { stdio: 'ignore' })

async function waitDevtools() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`)
      if (r.ok) return
    } catch { /* 还没起来 */ }
    await sleep(200)
  }
  throw new Error('Chrome DevTools 未就绪')
}

await waitDevtools()
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = targets.find(t => t.type === 'page')
if (!page) throw new Error('未找到页面目标')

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
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++seq
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
}
async function js(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
  return r.result.value
}
async function waitFor(expr, label, timeout = 15000) {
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

// 注入到每个新文档执行：记录验证码挑战的答案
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
  await send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: mobile ? 2 : 1, mobile
  })
  if (mobile) await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
  else await send('Emulation.setTouchEmulationEnabled', { enabled: false })
}

async function login() {
  // 页面 onMounted 会自己申请验证码挑战，答案只回显给 127.0.0.1，
  // 于是拦截 fetch 把 devAnswer 记下来，避免脚本另开挑战导致 id 不匹配。
  try {
    await waitFor(`Object.keys(window.__cap || {}).length > 0 && document.querySelector('#captcha')`, '验证码挑战就绪', 25000)
  } catch (err) {
    const diag = await js(`({
      url: location.href,
      text: (document.body.innerText || '').slice(0, 160),
      capKeys: Object.keys(window.__cap || {}),
      hasForm: !!document.querySelector('.login-submit'),
      hasCaptcha: !!document.querySelector('#captcha'),
      hasShell: !!document.querySelector('.app-shell')
    })`)
    console.log('  诊断:', JSON.stringify(diag))
    await shot('search-00-login-timeout')
    throw err
  }
  const answer = await js(`(() => { const k = Object.keys(window.__cap); return window.__cap[k[k.length - 1]] })()`)
  await js(`(() => {
    const set = (sel, v) => {
      const el = document.querySelector(sel)
      el.value = v
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
    set('#user', 'admin')
    set('#pwd', 'admin123')
    set('#captcha', ${JSON.stringify(answer)})
    return true
  })()`)
  // Vue 的 disabled 依赖 v-model 更新，需等一个 tick 再点击
  await sleep(150)
  await js(`document.querySelector('.login-submit').click()`)
  try {
    await waitFor(`document.querySelector('.app-shell')`, '登录完成')
  } catch (err) {
    const msg = await js(`document.querySelector('.login-error')?.textContent?.trim() || ''`)
    await shot('search-00-login-failed')
    throw new Error(`${err.message}；页面提示：「${msg}」`)
  }
}

/* ---------- 验证「编辑目录说明」已彻底移除 ---------- */
const report = {}

console.log('打开页面并登录…')
await viewport(1440, 900)
await send('Page.navigate', { url: BASE })
await sleep(1200)
await login()
await sleep(800)

console.log('桌面 1440×900')
await viewport(1440, 900)
await sleep(400)
await shot('menu-01-desktop-home')

report.残留文案 = await js(`(document.body.innerText || '').includes('编辑目录说明')`)
report.残留README面板 = await js(`!!document.querySelector('.readme-panel')`)
report.侧栏管理项 = await js(`[...document.querySelectorAll('.sidebar-scroll .nav-item .nav-label')].map(e => e.textContent.trim())`)

// 展开顶栏「更多操作」
await js(`(() => { const b = document.querySelector('button[title="更多操作"]'); if (b) b.click(); return !!b })()`)
await sleep(450)
report.更多菜单项 = await js(`[...document.querySelectorAll('.more-menu .popover-item')].map(e => e.textContent.trim().replace(/\\s+/g, ' '))`)
report.更多菜单含目录说明 = await js(`(document.querySelector('.more-menu')?.innerText || '').includes('目录说明')`)
await shot('menu-02-desktop-more')
await js(`document.querySelector('.pop-scrim')?.click()`)
await sleep(350)

console.log('平板 820×1180')
await viewport(820, 1180)
await sleep(600)
await shot('menu-03-tablet-home')
report.平板横向溢出 = await js(`document.documentElement.scrollWidth - window.innerWidth`)

console.log('手机 390×844')
await viewport(390, 844, { mobile: true })
await sleep(700)
await shot('menu-04-phone-home')
report.手机横向溢出 = await js(`document.documentElement.scrollWidth - window.innerWidth`)
report.手机底部导航 = await js(`[...document.querySelectorAll('.dock-nav button, .bottom-nav button')].map(e => e.textContent.trim()).filter(Boolean)`)

// 手机抽屉里也不应再有该菜单项
await js(`(() => { const b = document.querySelector('.sidebar-toggle') || document.querySelector('button[title="菜单"]'); if (b) b.click(); return !!b })()`)
await sleep(500)
await shot('menu-05-phone-drawer')
report.抽屉含目录说明 = await js(`[...document.querySelectorAll('.sidebar .nav-item, .drawer .nav-item, aside .nav-item')].some(e => e.textContent.includes('目录说明'))`)

console.log('\n===== 验证结果 =====')
console.log(JSON.stringify(report, null, 1))
ws.close()
chrome.kill()
