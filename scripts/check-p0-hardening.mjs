/**
 * P0 安全加固验证：robots.txt / X-Robots-Tag / 弱密码告警条。
 * 运行：node scripts/check-p0-hardening.mjs（需先启动服务；BASE 环境变量可改地址）
 * 覆盖：
 *   1. /robots.txt 全站禁止抓取
 *   2. 所有响应带 X-Robots-Tag: noindex
 *   3. 默认密码登录后 /api/auth/password 返回 weak=true
 *   4. 设置面板「账户安全」只渲染一条告警，且不复制到其它分组
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = process.env.BASE || 'http://localhost:5311'
const PORT = Number(process.env.CDP_PORT) || 9371
const OUT = path.resolve('shots')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-p0-'))
await fs.mkdir(OUT, { recursive: true })

const fails = []
const check = (ok, label, extra = '') => {
  console.log(`${ok ? '  ✓' : '  ✗'} ${label}${extra ? ' · ' + extra : ''}`)
  if (!ok) fails.push(label)
}

/* ---------------- 1. HTTP 层：robots 与安全头 ---------------- */
console.log('\n[1] robots.txt 与响应头')
{
  const r = await fetch(`${BASE}/robots.txt`)
  const body = (await r.text()).trim()
  check(r.status === 200, 'robots.txt 可访问', `status ${r.status}`)
  check(/User-agent:\s*\*/i.test(body) && /Disallow:\s*\/\s*$/im.test(body), 'robots.txt 禁止全站抓取', body.replace(/\n/g, ' | '))

  const home = await fetch(`${BASE}/`)
  const tag = home.headers.get('x-robots-tag') || ''
  check(/noindex/i.test(tag), '响应头包含 noindex', tag || '(缺失)')

  const api = await fetch(`${BASE}/api/auth/captcha`)
  const apiTag = api.headers.get('x-robots-tag') || ''
  check(/noindex/i.test(apiTag), 'API 响应同样带 noindex', apiTag || '(缺失)')
}

/* ---------------- 2. 浏览器：登录 + 告警条 ---------------- */
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--disable-extensions', '--window-size=1440,900', 'about:blank'
], { stdio: 'ignore' })

async function waitDevtools() {
  for (let i = 0; i < 80; i++) {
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
async function waitFor(expr, label, timeout = 25000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (await js(`!!(${expr})`)) return true
    await sleep(150)
  }
  throw new Error(`等待超时: ${label}`)
}
async function shot(name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' })
  await fs.writeFile(path.join(OUT, `${name}.png`), Buffer.from(data, 'base64'))
  console.log('  截图 →', `${name}.png`)
}

await send('Page.enable')
await send('Runtime.enable')
// 非生产环境的验证码答案回显由服务端下发，这里拦下 captcha 响应取出答案
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `
    window.__cap = {};
    window.__pw = null;
    (function () {
      const of = window.fetch;
      window.fetch = async function (...args) {
        const res = await of.apply(this, args);
        try {
          const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
          if (url.indexOf('/api/auth/captcha') >= 0 && res.ok) {
            res.clone().json().then(d => { if (d && d.devAnswer) window.__cap[d.id] = d.devAnswer; }).catch(() => {});
          }
          if (url.indexOf('/api/auth/password') >= 0 && res.ok) {
            res.clone().json().then(d => { window.__pw = d }).catch(() => {});
          }
        } catch (e) {}
        return res;
      };
    })();
  `
})

console.log('\n[2] 登录与密码状态')
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
await send('Page.navigate', { url: BASE })
await sleep(1200)
await waitFor(`document.querySelector('.login-submit') || document.querySelector('.app-shell')`, '登录页就绪')
if (!(await js(`!!document.querySelector('.app-shell')`))) {
  if (await js(`!!document.querySelector('#captcha')`)) {
    await waitFor(`Object.keys(window.__cap || {}).length > 0`, '验证码')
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
await waitFor(`document.querySelectorAll('.sidebar-scroll .nav-item').length > 0`, '侧栏就绪')
await sleep(400)

console.log('\n[2] 设置面板告警条')
await js(`(() => {
  const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('站点设置'));
  if (b) b.click();
  return !!b;
})()`)
await waitFor(`document.querySelector('.settings-nav-item')`, '设置面板打开')

const openSecurity = () => js(`(() => {
  const b = [...document.querySelectorAll('.settings-nav-item')].find(x => x.textContent.trim() === '安全');
  if (b) b.click();
  return !!b;
})()`)
await openSecurity()
await sleep(500)
const visibleAlerts = () => js(`[...document.querySelectorAll('.pw-alert')].filter(el => el.offsetParent !== null).length`)

const pw = await js(`window.__pw || null`)
check(pw?.weak === true, '接口识别出当前为弱密码', pw ? JSON.stringify(pw) : '(未捕获到响应)')

const inSecurity = await visibleAlerts()
check(inSecurity === 1, '安全分组显示 1 条弱密码告警', `实际 ${inSecurity} 条`)
const alertText = await js(`(() => { const el = [...document.querySelectorAll('.pw-alert')].find(x => x.offsetParent !== null); return el ? el.textContent.replace(/\\s+/g, ' ').trim() : '' })()`)
check(/默认密码|弱密码/.test(alertText), '告警文案点明风险来源', alertText.slice(0, 46) + '…')
const hasFixBtn = await js(`(() => { const el = [...document.querySelectorAll('.pw-alert')].find(x => x.offsetParent !== null); return !!(el && [...el.querySelectorAll('button')].some(b => b.textContent.includes('立即修改'))) })()`)
check(hasFixBtn, '告警提供「立即修改」入口')
await shot('p0-weak-password-alert')

// 切换回「常用设置」：告警不应跟随出现
await js(`(() => { const b = document.querySelector('.settings-nav-item'); if (b) b.click(); return !!b })()`)
await sleep(400)
const inGeneral = await visibleAlerts()
check(inGeneral === 0, '其它分组不重复渲染告警', `实际 ${inGeneral} 条`)

// 点「立即修改」应展开密码表单
await openSecurity()
await sleep(400)
await js(`(() => { const el = [...document.querySelectorAll('.pw-alert')].find(x => x.offsetParent !== null); const b = el && [...el.querySelectorAll('button')].find(x => x.textContent.includes('立即修改')); if (b) b.click(); return !!b })()`)
await sleep(400)
const formOpen = await js(`!!document.querySelector('.pw-form')`)
check(formOpen, '点击后展开密码修改表单')

try { ws.close() } catch { /* ignore */ }
chrome.kill()
await fs.rm(profile, { recursive: true, force: true }).catch(() => {})

console.log(`\n${fails.length ? `✗ ${fails.length} 项未通过：${fails.join(' / ')}` : '✓ 全部通过'}`)
process.exit(fails.length ? 1 : 0)
