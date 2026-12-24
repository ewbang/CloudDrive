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
  // 验证码开关可能关闭：只有页面真的渲染了验证码输入框才等 devAnswer，
  // 否则直接提交账号密码。答案只回显给 127.0.0.1，因此拦截 fetch 记录 devAnswer，
  // 避免脚本另开挑战导致 id 不匹配。
  await waitFor(`document.querySelector('.login-submit')`, '登录页就绪', 25000)
  const hasCaptcha = await js(`!!document.querySelector('#captcha')`)
  let answer = ''
  if (hasCaptcha) {
    try {
      await waitFor(`Object.keys(window.__cap || {}).length > 0`, '验证码挑战就绪', 25000)
      answer = await js(`(() => { const k = Object.keys(window.__cap); return window.__cap[k[k.length - 1]] })()`)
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
  }
  await js(`(() => {
    const set = (sel, v) => {
      const el = document.querySelector(sel)
      if (!el) return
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

/* ---------- 站点设置 · 云存储页签验证 ---------- */
console.log('打开页面并登录…')
await viewport(1440, 900)
await send('Page.navigate', { url: BASE })
await sleep(1200)
await login()
await sleep(900)

const report = {}

report.侧栏无云存储入口 = await js(`![...document.querySelectorAll('.sidebar-scroll .nav-label')].some(e => e.textContent.includes('云存储'))`)

// 打开站点设置
await js(`(() => {
  const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('站点设置'))
  if (b) b.click(); return !!b
})()`)
await waitFor(`document.querySelector('.settings-layout')`, '站点设置打开')
await sleep(500)

// 切到云存储页签
await js(`(() => {
  const b = [...document.querySelectorAll('.settings-nav-item')].find(x => x.textContent.includes('云存储'))
  if (b) b.click(); return !!b
})()`)
await sleep(600)
await shot('settings-01-oss-desktop')

report.有状态卡 = await js(`!!document.querySelector('.oss-status')`)
report.来源标签 = await js(`document.querySelector('.oss-status .chip')?.textContent?.trim() || ''`)
report.SDK状态 = await js(`[...document.querySelectorAll('.oss-status .chip')].map(e => e.textContent.trim()).join(' / ')`)
report.挂载行数 = await js(`document.querySelectorAll('.oss-mount-row').length`)
report.警告文案 = await js(`[...document.querySelectorAll('.oss-warn')].map(e => e.textContent.trim().slice(0, 50))`)
report.有移除配置按钮 = await js(`[...document.querySelectorAll('.settings-danger-zone button')].some(b => b.textContent.includes('移除配置'))`)
report.有测试连接 = await js(`[...document.querySelectorAll('.pw-actions button')].some(b => b.textContent.includes('测试连接'))`)
report.字段标签 = await js(`[...document.querySelectorAll('.settings-pane .field label')].map(e => e.textContent.trim()).slice(0, 12)`)

// 展开「更多选项」确认高级字段还在
await js(`(() => { const d = [...document.querySelectorAll('.adv-block')].find(x => x.textContent.includes('更多选项')); if (d) d.open = true; return !!d })()`)
await sleep(400)
await shot('settings-02-oss-advanced')
report.更多选项标签 = await js(`[...document.querySelectorAll('.adv-block')].find(x => x.textContent.includes('更多选项'))?.querySelectorAll('.field label').length || 0`)

/* ---------- 交互：测试连接 / 移除配置二次确认 ---------- */
// 测试连接是只读验证，后端会用已保存的真实凭据替换掩码，不会改动配置
await js(`(() => {
  const sec = [...document.querySelectorAll('.settings-pane section')].find(s => s.textContent.includes('Endpoint'))
  const b = [...(sec?.querySelectorAll('.pw-actions button') || [])].find(x => x.textContent.includes('测试连接'))
  if (b) b.click(); return !!b
})()`)
await sleep(3500)
report.测试连接提示 = await js(`(() => {
  const sec = [...document.querySelectorAll('.settings-pane section')].find(s => s.textContent.includes('Endpoint'))
  return (sec?.querySelector('.test-result')?.textContent || sec?.querySelector('.oss-notice')?.textContent || '无提示').trim().slice(0, 80)
})()`)

await js(`(() => { const b = [...document.querySelectorAll('.settings-danger-zone button')].find(x => x.textContent.includes('移除配置')); if (b) b.click(); return !!b })()`)
await sleep(500)
report.点击一次后的按钮文案 = await js(`document.querySelector('.settings-danger-zone button')?.textContent?.trim() || ''`)
// 滚到底部看危险区与测试连接按钮的完整排版
await js(`(() => { const p = document.querySelector('.settings-pane'); if (p) p.scrollTop = p.scrollHeight; return true })()`)
await sleep(400)
await shot('settings-04-remove-confirm')

// 关闭再打开，确认二次确认状态被重置（不会误触）
await js(`document.querySelector('button[aria-label="关闭"]').click()`)
await sleep(500)
await js(`(() => {
  const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('站点设置'))
  if (b) b.click(); return !!b
})()`)
await sleep(700)
await js(`(() => {
  const b = [...document.querySelectorAll('.settings-nav-item')].find(x => x.textContent.includes('云存储'))
  if (b) b.click(); return !!b
})()`)
await sleep(500)
report.重开后按钮文案 = await js(`document.querySelector('.settings-danger-zone button')?.textContent?.trim() || ''`)

// 手机视口
await viewport(390, 844, { mobile: true })
await sleep(800)
await shot('settings-03-oss-phone')
report.手机横向溢出 = await js(`document.documentElement.scrollWidth - window.innerWidth`)

console.log('\n===== 验证结果 =====')
console.log(JSON.stringify(report, null, 1))
ws.close()
chrome.kill()
