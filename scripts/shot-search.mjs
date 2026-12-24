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

async function clearSearchPanel() {
  await js(`(() => { const b = document.querySelector('.sp-close'); if (b) b.click(); return true })()`)
  await sleep(250)
}

console.log('打开页面并登录…')
await viewport(1440, 900)
await send('Page.navigate', { url: BASE })
await sleep(1200)
await login()
await sleep(600)

const results = []

/* ---------- 桌面 ---------- */
console.log('桌面 1440×900')
await viewport(1440, 900)
await sleep(300)
await shot('search-01-desktop-idle')
await js(`document.querySelector('.search-kbd').click()`)
await waitFor(`document.querySelector('.sp-input')`, '搜索面板打开')
await sleep(400)
await shot('search-02-desktop-hint')

await js(`(() => {
  const el = document.querySelector('.sp-input')
  el.value = ${JSON.stringify(KEYWORD)}
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
await waitFor(`document.querySelectorAll('.sp-row').length > 0`, '搜索结果出现')
await sleep(500)
await shot('search-03-desktop-results')
results.push({ view: 'desktop', rows: await js(`document.querySelectorAll('.sp-row').length`), overflow: await js(`document.documentElement.scrollWidth > window.innerWidth`) })

// 键盘下移三行，验证高亮跟随
await js(`(() => {
  const el = document.querySelector('.sp-input')
  for (let i = 0; i < 3; i++) el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  return true
})()`)
await sleep(300)
await shot('search-04-desktop-keyboard')

// 空结果
await js(`(() => {
  const el = document.querySelector('.sp-input')
  el.value = 'zzzzzzzz'
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
await sleep(900)
await shot('search-05-desktop-empty')

await clearSearchPanel()

/* ---------- 点击结果跳转 ---------- */
console.log('验证点击结果跳转')
await js(`document.querySelector('.search-kbd').click()`)
await waitFor(`document.querySelector('.sp-input')`, '搜索面板重新打开')
await js(`(() => {
  const el = document.querySelector('.sp-input')
  el.value = 'docker'
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
await waitFor(`document.querySelectorAll('.sp-row').length > 0`, '结果出现')
const firstRow = await js(`(() => {
  const r = document.querySelector('.sp-row')
  return {
    name: r.querySelector('.sp-row-name')?.textContent || '',
    path: r.querySelector('.sp-row-path')?.textContent || '（当前目录组，不显示路径）'
  }
})()`)
await js(`document.querySelector('.sp-row').click()`)
await sleep(1200)
const afterNav = await js(`({
  panelClosed: !document.querySelector('.sp-panel'),
  title: document.querySelector('.content-title')?.textContent?.trim() || '',
  path: document.querySelector('.crumb-path')?.textContent?.trim() || ''
})`)
results.push({ action: 'open-first-result', clicked: firstRow, after: afterNav })

/* ---------- 点击文件结果：应跳到所在目录并打开预览 ---------- */
console.log('验证点击文件结果')
await js(`document.querySelector('.search-kbd').click()`)
await waitFor(`document.querySelector('.sp-input')`, '搜索面板再次打开')
await js(`(() => {
  const el = document.querySelector('.sp-input')
  el.value = 'docker-compose.yml'
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
await waitFor(`document.querySelectorAll('.sp-row').length > 0`, '文件结果出现')
await js(`document.querySelector('.sp-row').click()`)
await sleep(1800)
results.push({
  action: 'open-file-result',
  after: await js(`({
    panelClosed: !document.querySelector('.sp-panel'),
    drawerOpen: !!document.querySelector('.drawer'),
    drawerTitle: document.querySelector('.drawer-title')?.textContent?.trim() || '',
    crumb: document.querySelector('.crumb-path')?.textContent?.trim() || ''
  })`)
})
await shot('search-05b-file-preview')
await js(`(() => { const b = document.querySelector('.drawer-backdrop'); b && b.click(); return true })()`)
await sleep(400)

/* ---------- 平板 ---------- */
console.log('平板 820×1180')
await viewport(820, 1180)
await sleep(400)
await js(`(() => { const el = document.querySelector('.search-kbd') || document.querySelector('.search-toggle'); el && el.click(); return true })()`)
await waitFor(`document.querySelector('.sp-input')`, '平板搜索面板打开')
await js(`(() => {
  const el = document.querySelector('.sp-input')
  el.value = ${JSON.stringify(KEYWORD)}
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
await waitFor(`document.querySelectorAll('.sp-row').length > 0`, '平板结果出现')
await sleep(400)
await shot('search-06-tablet-results')
results.push({ view: 'tablet', overflow: await js(`document.documentElement.scrollWidth > window.innerWidth`) })
await clearSearchPanel()

/* ---------- 手机 ---------- */
console.log('手机 390×844')
await viewport(390, 844, { mobile: true })
await sleep(400)
await shot('search-07-phone-home')
await js(`(() => { const el = document.querySelector('.search-kbd') || document.querySelector('.search-toggle'); el && el.click(); return true })()`)
await waitFor(`document.querySelector('.sp-input')`, '手机搜索面板打开')
await sleep(400)
await shot('search-08-phone-hint')
await js(`(() => {
  const el = document.querySelector('.sp-input')
  el.value = ${JSON.stringify(KEYWORD)}
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
await waitFor(`document.querySelectorAll('.sp-row').length > 0`, '手机结果出现')
await sleep(500)
await shot('search-09-phone-results')
results.push({
  view: 'phone',
  rows: await js(`document.querySelectorAll('.sp-row').length`),
  overflow: await js(`document.documentElement.scrollWidth > window.innerWidth`),
  panelFullHeight: await js(`(() => { const p = document.querySelector('.sp-panel'); return p ? Math.round(p.getBoundingClientRect().height) : 0 })()`)
})
await clearSearchPanel()
await sleep(300)
await shot('search-10-phone-after-close')

/* ---------- 深色主题 ---------- */
console.log('深色主题 1440×900')
await viewport(1440, 900)
await sleep(400)
await js(`(() => {
  const btn = [...document.querySelectorAll('button[title]')].find(b => b.title.includes('深色模式'))
  if (btn) btn.click()
  return document.documentElement.dataset.theme
})()`)
await sleep(500)
await js(`(() => { const el = document.querySelector('.search-kbd') || document.querySelector('.search-toggle'); el && el.click(); return true })()`)
await waitFor(`document.querySelector('.sp-input')`, '深色搜索面板打开')
await js(`(() => {
  const el = document.querySelector('.sp-input')
  el.value = ${JSON.stringify(KEYWORD)}
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
await waitFor(`document.querySelectorAll('.sp-row').length > 0`, '深色结果出现')
await sleep(500)
await shot('search-11-desktop-dark')
results.push({ view: 'desktop-dark', theme: await js(`document.documentElement.dataset.theme`) })
await clearSearchPanel()

/* ---------- 当前目录无匹配时的全局搜索引导 ---------- */
console.log('当前目录筛选无匹配时的引导')
await js(`(() => {
  const el = document.querySelector('.search-box input')
  el.value = 'zzznotexist'
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
await sleep(400)
const inline = await js(`(() => {
  const b = document.querySelector('.inline-link')
  return b ? b.textContent.trim() : null
})()`)
results.push({ action: 'inline-global-link', text: inline })
await shot('search-12-inline-link')
await js(`(() => {
  const el = document.querySelector('.search-box input')
  el.value = ''
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)

// 运行期异常收集
const errors = await js(`window.__cdErrors || []`)
console.log('\n结果:', JSON.stringify(results, null, 1))
if (errors.length) console.log('运行期异常:', errors)

ws.close()
chrome.kill()
await fs.rm(profile, { recursive: true, force: true }).catch(() => {})
process.exit(0)
