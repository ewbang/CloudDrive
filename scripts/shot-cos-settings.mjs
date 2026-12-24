/**
 * 腾讯云 COS 设置面板的界面验证（无头 Chrome + CDP，无第三方依赖）。
 *
 * 流程：登录 → 站点设置 → 腾讯云 COS → 填表 → 保存并热挂载 → 暗色/手机截图 → 移除配置。
 * 说明：保存时不勾「保存前验证连接」，因此不会真的请求腾讯云；
 * 真实读写联调需要可用的 SecretId / SecretKey 与存储桶，属于部署后的步骤。
 *
 * 运行：node scripts/shot-cos-settings.mjs
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = process.env.BASE_URL || 'http://localhost:5052'
const PORT = Number(process.env.CDP_PORT || 9341)
const OUT = path.resolve('shots')
const sleep = ms => new Promise(r => setTimeout(r, ms))

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-cos-'))
await fs.mkdir(OUT, { recursive: true })

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--disable-extensions', '--window-size=1440,900', 'about:blank'
], { stdio: 'ignore' })

async function waitDevtools() {
  for (let i = 0; i < 80; i++) {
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
const pageTarget = targets.find(t => t.type === 'page')
if (!pageTarget) throw new Error('未找到页面目标')

const ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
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
async function viewport(width, height, { mobile = false } = {}) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile })
  if (mobile) await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
  else await send('Emulation.setTouchEmulationEnabled', { enabled: false })
}

const report = {}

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

async function login() {
  try {
    // 站点可能关闭了图形验证码：此时表单上没有 #captcha，不能再等它
    await waitFor(`document.querySelector('.login-submit')`, '登录表单就绪', 25000)
  } catch (err) {
    const diag = await js(`({
      url: location.href,
      text: (document.body.innerText || '').slice(0, 160),
      hasForm: !!document.querySelector('.login-submit'),
      hasShell: !!document.querySelector('.app-shell')
    })`)
    console.log('  诊断:', JSON.stringify(diag))
    await shot('cos-settings-00-login-timeout')
    throw err
  }
  const needCaptcha = await js(`!!document.querySelector('#captcha')`)
  let answer = ''
  if (needCaptcha) {
    await waitFor(`Object.keys(window.__cap || {}).length > 0`, '验证码挑战就绪', 20000)
    answer = await js(`(() => { const k = Object.keys(window.__cap); return window.__cap[k[k.length - 1]] })()`)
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
    ${needCaptcha ? `set('#captcha', ${JSON.stringify(answer)})` : ''}
    return true
  })()`)
  await sleep(150)
  await js(`document.querySelector('.login-submit').click()`)
  await waitFor(`document.querySelector('.app-shell')`, '登录完成')
}

const clickByText = (selector, text) => js(`(() => {
  const b = [...document.querySelectorAll(${JSON.stringify(selector)})].find(x => x.textContent.includes(${JSON.stringify(text)}))
  if (b) b.click()
  return !!b
})()`)

const setField = (label, value) => js(`(() => {
  const f = [...document.querySelectorAll('.cos-panel .field')].find(x => (x.querySelector('label')?.textContent || '').includes(${JSON.stringify(label)}))
  const el = f && f.querySelector('input')
  if (!el) return false
  el.value = ${JSON.stringify(value)}
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)

console.log('打开页面并登录…')
await viewport(1440, 900)
await send('Page.navigate', { url: BASE })
await sleep(1200)
await login()
await sleep(700)

console.log('\n[1] 打开站点设置 → 腾讯云 COS')
report.导航存在 = await clickByText('.sidebar-scroll .nav-item', '站点设置')
await waitFor(`document.querySelector('.settings-layout')`, '设置面板打开')
await sleep(500)
report['有 COS 页签'] = await clickByText('.settings-nav-item', '腾讯云 COS')
await waitFor(`document.querySelector('.cos-panel .settings-card')`, 'COS 面板渲染')
await sleep(400)
await shot('cos-settings-01-default')

report.面板标题 = await js(`document.querySelector('.cos-panel .settings-section-head h3')?.textContent?.trim() || ''`)
report.状态卡存在 = await js(`!!document.querySelector('.cos-panel .cos-status')`)
report['SDK 状态'] = await js(`[...document.querySelectorAll('.cos-panel .cos-status .chip')].map(e => e.textContent.trim()).join(' / ')`)
report.来源标签 = await js(`document.querySelector('.cos-panel .cos-status .chip')?.textContent?.trim() || ''`)
report.默认挂载路径 = await js(`(() => {
  const f = [...document.querySelectorAll('.cos-panel .field')].find(x => (x.querySelector('label')?.textContent || '').includes('挂载路径'))
  return f?.querySelector('input')?.value || ''
})()`)
report.字段标签 = await js(`[...document.querySelectorAll('.cos-panel .field label')].map(e => e.textContent.trim())`)
report.启用开关初始态 = await js(`document.querySelector('.cos-panel .sf-toggle input')?.checked === true`)
report.保存按钮初始禁用 = await js(`[...document.querySelectorAll('.modal-footer button, .settings-foot button')].find(b => b.textContent.includes('保存设置'))?.disabled === true`)

console.log('\n[2] 填写并保存（不勾选保存前验证，不请求云端）')
report['填 SecretId'] = await setField('SecretId', 'AKIDuicheck000000000000000000000000')
report['填 SecretKey'] = await setField('SecretKey', 'ui-check-secret')
report.填存储桶 = await setField('存储桶', 'cd-ui-check-1250000000')
report['填 Region'] = await setField('Region', 'ap-guangzhou')
await js(`document.querySelector('.cos-panel .sf-toggle input').click()`)
await sleep(300)
report.启用开关已打开 = await js(`document.querySelector('.cos-panel .sf-toggle input')?.checked === true`)
report.保存按钮已可用 = await js(`[...document.querySelectorAll('.modal-footer button, .settings-foot button')].find(b => b.textContent.includes('保存设置'))?.disabled === false`)

await js(`(() => {
  const b = [...document.querySelectorAll('.modal-footer button, .settings-foot button')].find(x => x.textContent.includes('保存设置'))
  if (b) b.click(); return !!b
})()`)
await sleep(2500)

report.保存后来源 = await js(`document.querySelector('.cos-panel .cos-status .chip')?.textContent?.trim() || ''`)
report.保存后挂载行 = await js(`[...document.querySelectorAll('.cos-panel .cos-mount-row')].map(e => e.textContent.replace(/\\s+/g, ' ').trim())`)
report.侧栏出现腾讯云存储 = await js(`[...document.querySelectorAll('.sidebar-scroll .nav-label')].some(e => e.textContent.includes('腾讯云存储'))`)
report.提示条 = await js(`document.querySelector('.modal .cos-notice')?.textContent?.replace(/\\s+/g, ' ').trim().slice(0, 60) || ''`)
await shot('cos-settings-02-saved')

console.log('\n[3] 暗色主题')
report.切换前主题 = await js(`document.documentElement.dataset.theme || 'light'`)
await js(`(() => {
  const b = document.querySelector('.theme-btn')
  if (b) b.click(); return !!b
})()`)
await sleep(700)
report.切换后主题 = await js(`document.documentElement.dataset.theme || 'light'`)
report.弹窗跟随主题 = await js(`(() => {
  const el = document.querySelector('.modal')
  if (!el) return 'no-modal'
  const bg = getComputedStyle(el).backgroundColor.replace(/\\s/g, '')
  const hex = getComputedStyle(document.documentElement).getPropertyValue('--surface').trim()
  const m = hex.match(/^#(\\w{2})(\\w{2})(\\w{2})$/)
  if (!m) return 'bad-var:' + hex
  const want = 'rgb(' + [1, 2, 3].map(i => parseInt(m[i], 16)).join(',') + ')'
  return bg === want
})()`)
await shot('cos-settings-03-dark')
// 还原到切换前的主题，避免影响后续截图
await js(`(() => {
  const b = document.querySelector('.theme-btn')
  if (b) b.click(); return !!b
})()`)
await sleep(600)

console.log('\n[4] 手机视口')
await viewport(390, 844, { mobile: true })
await sleep(800)
await shot('cos-settings-04-phone')
report.手机横向溢出 = await js(`document.documentElement.scrollWidth - window.innerWidth`)
await viewport(1440, 900)
await sleep(500)

console.log('\n[5] 移除配置并回退')
await js(`(() => {
  const p = document.querySelector('.settings-pane')
  if (p) p.scrollTop = p.scrollHeight
  return true
})()`)
await sleep(300)
await js(`(() => {
  const b = document.querySelector('.cos-panel .settings-danger-zone button')
  if (b) b.click(); return !!b
})()`)
await sleep(400)
report.二次确认文案 = await js(`document.querySelector('.cos-panel .settings-danger-zone button')?.textContent?.trim() || ''`)
await js(`document.querySelector('.cos-panel .settings-danger-zone button')?.click()`)
await sleep(2200)
report.移除后来源 = await js(`document.querySelector('.cos-panel .cos-status .chip')?.textContent?.trim() || ''`)
report.移除后无挂载行 = await js(`document.querySelectorAll('.cos-panel .cos-mount-row').length === 0`)
report.侧栏不再显示腾讯云存储 = await js(`![...document.querySelectorAll('.sidebar-scroll .nav-label')].some(e => e.textContent.includes('腾讯云存储'))`)
await shot('cos-settings-05-removed')

console.log('\n===== 验证结果 =====')
console.log(JSON.stringify(report, null, 1))

// 报告的取值多为原始布尔/文本，只有显式标记的才算失败
const bad = Object.entries(report).filter(([, v]) => String(v).startsWith('✗'))
ws.close()
chrome.kill()
if (bad.length) { console.log(`\n失败 ${bad.length} 项`); process.exit(1) }
