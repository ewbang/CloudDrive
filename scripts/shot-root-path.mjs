/**
 * 「根路径」选择器的三端视觉与交互验证（无头 Chrome + CDP，无第三方依赖）。
 *
 * 验证四件事：
 *   1. 四个云存储面板都出现「根路径」字段与「浏览选择」按钮；
 *   2. 点开选择器能真实列出云端目录（走服务端 /api/config/<provider>/browse）；
 *   3. 面包屑能进子目录 / 回上层，选中后写回输入框且不自动保存；
 *   4. 桌面与手机视口都不横向溢出。
 *
 * 前置：服务已在本机 5052 端口运行，且至少配置了一个云存储（读真实目录）。
 * 运行：node scripts/shot-root-path.mjs
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = 'http://localhost:5052'
const PORT = 9334
const OUT = path.resolve('shots')

const sleep = ms => new Promise(r => setTimeout(r, ms))

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-root-shot-'))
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
async function viewport(width, height, { mobile = false } = {}) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile })
  if (mobile) await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
  else await send('Emulation.setTouchEmulationEnabled', { enabled: false })
}

await send('Page.enable')
await send('Runtime.enable')
// 记录验证码答案（仅 127.0.0.1 回显）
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
  // 验证码是否出现取决于站点安全设置（captchaEnabled / captchaAfterFailures），两种都要支持
  await waitFor(`document.querySelector('.login-submit')`, '登录页就绪', 25000)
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
  await waitFor(`document.querySelector('.app-shell')`, '登录完成', 20000)
}

/** 打开站点设置并切到指定云存储页签 */
async function openSettings(tabText) {
  await js(`(() => {
    const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('站点设置'))
    if (b) b.click(); return !!b
  })()`)
  await waitFor(`document.querySelector('.settings-layout')`, '站点设置打开', 15000)
  await sleep(400)
  await js(`(() => {
    const b = [...document.querySelectorAll('.settings-nav-item')].find(x => x.textContent.includes(${JSON.stringify(tabText)}))
    if (b) b.click(); return !!b
  })()`)
  await sleep(700)
}

async function closeSettings() {
  await js(`document.querySelector('.modal-header button[aria-label="关闭"]')?.click()`)
  await sleep(400)
}

const report = {}

/** 把「根路径」字段滚到视口中间，截图才看得到（面板很长） */
async function scrollRootFieldIntoView() {
  await js(`(() => {
    const f = [...document.querySelectorAll('.field')].find(x => (x.querySelector('label')?.textContent || '').includes('根路径'))
    f?.scrollIntoView({ block: 'center' })
    return !!f
  })()`)
  await sleep(400)
}

console.log('打开页面并登录…')
await viewport(1440, 900)
await send('Page.navigate', { url: BASE })
await sleep(1200)
await login()
await sleep(800)

/* ---------- 1. 四个面板都有「根路径」 ---------- */
for (const [tab, label] of [
  ['阿里云 OSS', 'OSS'], ['腾讯云 COS', 'COS'], ['七牛云 KODO', 'KODO'], ['又拍云 USS', 'USS']
]) {
  await openSettings(tab)
  const row = await js(`(() => {
    const fields = [...document.querySelectorAll('.field')]
    const f = fields.find(x => (x.querySelector('label')?.textContent || '').includes('根路径'))
    if (!f) return null
    return {
      label: f.querySelector('label').textContent.trim(),
      placeholder: f.querySelector('input')?.getAttribute('placeholder') || '',
      buttons: [...f.querySelectorAll('button')].map(b => b.textContent.trim()),
      disabled: [...f.querySelectorAll('button')].some(b => b.disabled)
    }
  })()`)
  report[`${label} 根路径字段`] = row
  if (label === 'OSS') { await scrollRootFieldIntoView(); await shot('root-01-oss-field') }
  if (label === 'USS') { await scrollRootFieldIntoView(); await shot('root-02-uss-field') }
  await closeSettings()
}

/* ---------- 2. 真实浏览云端目录 ---------- */
await openSettings('阿里云 OSS')
await js(`(() => {
  const f = [...document.querySelectorAll('.field')].find(x => (x.querySelector('label')?.textContent || '').includes('根路径'))
  const b = [...f.querySelectorAll('button')].find(x => x.textContent.includes('浏览'))
  if (b) b.click(); return !!b
})()`)
try {
  await waitFor(`document.querySelector('.rp-list')`, '目录列表出现', 20000)
  await sleep(600)
  report.选择器已打开 = true
  report.面包屑 = await js(`[...document.querySelectorAll('.rp-crumb')].map(e => e.textContent.trim()).join(' / ')`)
  report.子目录 = await js(`[...document.querySelectorAll('.rp-item .rp-name')].map(e => e.textContent.trim()).slice(0, 8)`)
  report.空态文案 = await js(`document.querySelector('.rp-state')?.textContent?.trim().slice(0, 60) || ''`)
  await shot('root-03-picker')

  // 进入第一个子目录
  if (await js(`document.querySelectorAll('.rp-item').length > 0`)) {
    await js(`document.querySelector('.rp-item .rp-name').click()`)
    await sleep(1200)
    report.进入后面包屑 = await js(`[...document.querySelectorAll('.rp-crumb')].map(e => e.textContent.trim()).join(' / ')`)
    await shot('root-04-picker-inside')

    // 用当前文件夹
    await js(`[...document.querySelectorAll('.modal-footer button')].find(b => b.textContent.includes('用「'))?.click()`)
    await sleep(500)
    report.选中后输入框 = await js(`(() => {
      const f = [...document.querySelectorAll('.field')].find(x => (x.querySelector('label')?.textContent || '').includes('根路径'))
      return f?.querySelector('input')?.value || ''
    })()`)
    report.是否标记未保存 = await js(`document.querySelector('.settings-foot-hint')?.textContent?.trim() || ''`)
  }
} catch (err) {
  report.选择器错误 = err.message
  await shot('root-03-picker-error')
}

/* ---------- 3. 手机视口 ---------- */
await viewport(390, 844, { mobile: true })
await sleep(700)
await js(`(() => {
  const f = [...document.querySelectorAll('.field')].find(x => (x.querySelector('label')?.textContent || '').includes('根路径'))
  const b = [...f?.querySelectorAll('button') || []].find(x => x.textContent.includes('浏览'))
  if (b) b.click(); return !!b
})()`)
await sleep(1500)
await shot('root-05-picker-phone')
report.手机横向溢出 = await js(`document.documentElement.scrollWidth - window.innerWidth`)
report.手机选择器宽度 = await js(`document.querySelector('.rp-list')?.getBoundingClientRect().width || 0`)

console.log('\n===== 验证结果 =====')
console.log(JSON.stringify(report, null, 1))
ws.close()
chrome.kill()
