#!/usr/bin/env node
/**
 * 站点设置 P0 + P1 回归（无头 Chrome + CDP）。
 *
 * 覆盖：部署体检接口与字段脱敏、revision 冲突 409、旧请求兼容、
 *       三组导航与部署状态卡、服务商切换、设置项搜索跳转、
 *       保存全部更改语义、未保存离开确认、手机端分组下拉与无横向溢出。
 *
 * 前置：服务在 5052 运行、前端已构建。运行：node scripts/check-settings-deploy.mjs
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = process.env.BASE_URL || 'http://localhost:5052'
const PORT = 9357
const OUT = path.resolve('shots')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
const check = (name, ok, extra = '') => {
  results.push({ name, ok: !!ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`)
}

async function apiLogin() {
  const cap = await fetch(BASE + '/api/auth/captcha').then(r => r.json())
  const body = { username: 'admin', password: 'admin123' }
  if (cap.required && cap.devAnswer) { body.captchaId = cap.id; body.captchaCode = cap.devAnswer }
  const login = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  }).then(r => r.json())
  if (!login.accessToken) throw new Error('登录失败：' + JSON.stringify(login))
  return 'Bearer ' + login.accessToken
}
let AUTH = null
try { AUTH = await apiLogin() } catch (err) { console.log('WARN  Node 侧登录失败：' + err.message) }

/* ---------- 1. 部署体检接口（只读、脱敏） ---------- */
const dep = AUTH ? await fetch(BASE + '/api/config/deployment', { headers: { Authorization: AUTH } }).then(r => r.json()) : null
check('部署体检接口返回 revision 与体检项', !!dep && Number.isFinite(dep.revision) && Array.isArray(dep.checks) && dep.checks.length >= 8, `${dep?.checks?.length || 0} 项`)
const depIds = new Set((dep?.checks || []).map(c => c.id))
check('体检覆盖协议 / 代理 / 地址 / 模式 / 密码 / 密钥 / 挂载 / 组件 / 备份',
  ['transport', 'trustProxy', 'host', 'nodeEnv', 'password', 'secrets', 'mounts', 'sdkOss', 'sdkCos', 'backup'].every(id => depIds.has(id)))
check('每项都有等级、标题、说明与处理建议', (dep?.checks || []).every(c => ['ok', 'warn', 'error'].includes(c.level) && c.title && c.detail && c.fix))
const depJson = JSON.stringify(dep || {})
check('响应不含密钥值 / 密码哈希 / AccessKey', !/"(?:accessKeySecret|passwordHash|jwtSecret|shareSecret|hash)"/i.test(depJson) && !/admin123/.test(depJson))
check('部署体检接口禁止缓存', (await fetch(BASE + '/api/config/deployment', { headers: { Authorization: AUTH } })).headers.get('cache-control')?.includes('no-store') === true)

/* ---------- 2. revision 冲突与旧请求兼容 ---------- */
if (AUTH) {
  const all = await fetch(BASE + '/api/config/all', { headers: { Authorization: AUTH } }).then(r => r.json())
  const stale = String((all.revision || 0) + 999)
  const bad = await fetch(BASE + '/api/config/all', {
    method: 'PUT',
    headers: { Authorization: AUTH, 'Content-Type': 'application/json', 'If-Match': stale },
    body: JSON.stringify({ values: {} })
  })
  const badBody = await bad.json()
  check('过期配置版本保存返回 409 SETTINGS_CONFLICT', bad.status === 409 && badBody?.error?.code === 'SETTINGS_CONFLICT', `status ${bad.status}`)
  const old = await fetch(BASE + '/api/config/all', {
    method: 'PUT', headers: { Authorization: AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ values: {} })
  })
  check('不带版本号的旧请求仍可正常保存', old.status === 200, `status ${old.status}`)
}

/* ---------- 3. 浏览器端 ---------- */
await fs.mkdir(OUT, { recursive: true })
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-settings-deploy-'))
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
  await fs.writeFile(path.join(OUT, `${name}.png`), Buffer.from(data, 'base64'))
  console.log('  截图 →', path.join(OUT, `${name}.png`))
}
const clickNav = label => js(`(() => {
  const b = [...document.querySelectorAll('.settings-nav-item')].find(x => x.textContent.includes(${JSON.stringify(label)}))
  if (!b) return false
  b.click(); return true
})()`)
const modalText = () => js(`(() => {
  const m = [...document.querySelectorAll('.modal')].find(x => x.textContent.includes('站点设置'))
  return m ? m.textContent.replace(/\\s+/g, ' ').trim() : ''
})()`)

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
console.log('打开页面并登录…')
await send('Page.navigate', { url: BASE })
await sleep(1200)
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
await waitFor(`document.querySelector('.app-shell')`, '登录完成', 25000)
await sleep(500)

await js(`(() => { const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('站点设置')); b?.click(); return !!b })()`)
await waitFor(`document.querySelector('.settings-layout')`, '站点设置打开')

/* ---------- 4. 信息架构 ---------- */
const groups = await js(`[...document.querySelectorAll('.settings-nav-group')].map(x => x.textContent.trim())`)
check('导航分成常用 / 存储空间 / 系统三组', groups.length === 3 && groups.join('/') === '常用/存储空间/系统', groups.join(' / '))
check('系统组含部署状态入口', await js(`[...document.querySelectorAll('.settings-nav-item')].some(x => x.textContent.trim() === '部署状态')`))
check('搜索框出现在设置面板顶部', await js(`!!document.querySelector('.settings-toolbar .settings-search input')`))
check('保存按钮文案说明会保存全部分组', await js(`[...document.querySelectorAll('.modal-footer button')].some(b => b.textContent.includes('保存全部更改'))`))
check('导航项标注当前分组（aria-current）', await js(`document.querySelectorAll('.settings-nav-item[aria-current="page"]').length === 1`))
check('导航触控目标 ≥44px', await js(`(() => { const b = document.querySelector('.settings-nav-item'); return b && b.getBoundingClientRect().height >= 43.5 })()`))
await shot('settings-deploy-01-nav')

/* ---------- 5. 部署状态卡 ---------- */
check('可切到部署状态', await clickNav('部署状态'))
await waitFor(`document.querySelectorAll('.dep-item').length >= 8`, '部署体检卡渲染')
check('体检卡显示访问地址 / 运行模式 / 配置版本', await js(`document.querySelectorAll('.dep-metric').length === 3`))
check('体检项按等级展示状态标签', await js(`[...document.querySelectorAll('.dep-item')].every(x => x.className.includes('ok') || x.className.includes('warn') || x.className.includes('error'))`))
check('处理建议可以展开并复制', await js(`(() => {
  const b = [...document.querySelectorAll('.dep-item button')].find(x => x.textContent.includes('处理建议'))
  if (!b) return false
  b.click(); return true
})()`))
await sleep(250)
check('展开后能看到具体修复建议文本', await js(`!!document.querySelector('.dep-fix pre')?.textContent.trim()`))
await shot('settings-deploy-02-deployment')

/* ---------- 6. 服务商切换与搜索 ---------- */
check('可切到阿里云 OSS', await clickNav('阿里云 OSS'))
await waitFor(`document.querySelectorAll('.provider-tab').length === 4`, '服务商切换条出现')
check('服务商切换条高亮当前厂商', await js(`document.querySelector('.provider-tab.active')?.textContent.includes('阿里云')`))
check('OSS 表单按连接 / 挂载 / 高级分节', await js(`document.querySelectorAll('.settings-subhead').length >= 3`))
check('密钥框有显示切换', await js(`!!document.querySelector('.secret-row .btn')`))
await js(`(() => { const el = document.querySelector('.settings-search input'); el.focus(); el.value = '验证码'; el.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
await sleep(350)
check('搜索「验证码」命中设置项', await js(`[...document.querySelectorAll('.settings-search-result')].some(x => x.textContent.includes('验证码'))`))
await js(`(() => { const b = document.querySelector('.settings-search-result'); b?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); return !!b })()`)
await sleep(500)
check('点搜索结果跳到「安全」分组', await js(`document.querySelector('.settings-nav-item.active')?.textContent.includes('安全')`))
check('命中的设置项被高亮定位', await js(`!!document.querySelector('.sf-highlight')`))
await shot('settings-deploy-03-search')

/* ---------- 7. 保存语义与未保存离开拦截（不落库） ---------- */
await js(`(() => { const wrap = document.getElementById('field-security.captchaEnabled'); const el = wrap?.querySelector('.sf-toggle input'); if (el) el.click(); return !!el })()`)
await sleep(300)
check('改动后底部列出将保存的分组', (await modalText()).includes('将保存：安全'))
check('导航出现「未保存」文字提示（不只靠颜色）', await js(`[...document.querySelectorAll('.settings-dirty')].some(x => x.textContent.includes('未保存'))`))
check('导航项 aria-label 读出未保存状态', await js(`[...document.querySelectorAll('.settings-nav-item')].some(x => (x.getAttribute('aria-label') || '').includes('未保存'))`))
await js(`document.querySelector('.modal-header .icon-btn')?.click()`)
await sleep(250)
check('有未保存改动时关闭会先确认', (await modalText()).includes('还有没保存的改动'))
check('确认条提供「继续编辑」', await js(`[...document.querySelectorAll('.settings-leave-bar button')].some(b => b.textContent.includes('继续编辑'))`))
await js(`(() => { const b = [...document.querySelectorAll('.settings-leave-bar button')].find(x => x.textContent.includes('继续编辑')); b?.click(); return !!b })()`)
await sleep(200)
check('继续编辑后面板仍在、确认条消失', await js(`!!document.querySelector('.settings-layout') && !document.querySelector('.settings-leave-bar')`))
await js(`document.querySelector('.modal-header .icon-btn')?.click()`)
await sleep(200)
await js(`(() => { const b = [...document.querySelectorAll('.settings-leave-bar button')].find(x => x.textContent.includes('放弃并关闭')); b?.click(); return !!b })()`)
await sleep(300)
check('放弃并关闭后对话框关闭', await js(`![...document.querySelectorAll('.modal')].some(m => m.textContent.includes('站点设置'))`))
await shot('settings-deploy-04-leave-guard')

/* ---------- 8. 手机视口 ---------- */
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
await sleep(400)
await js(`(() => { const b = [...document.querySelectorAll('.tab-item, .sidebar-scroll .nav-item')].find(x => x.textContent.includes('设置') || x.textContent.includes('站点设置')); b?.click(); return !!b })()`)
await sleep(700)
if (await js(`!!document.querySelector('.settings-layout')`)) {
  check('手机端显示分组下拉', await js(`(() => { const s = document.querySelector('.settings-nav-select'); return s && getComputedStyle(s).display !== 'none' && s.querySelectorAll('option').length >= 10 })()`))
  check('手机端隐藏桌面导航', await js(`getComputedStyle(document.querySelector('.settings-nav')).display === 'none'`))
  check('手机端无横向溢出', await js(`document.documentElement.scrollWidth - window.innerWidth <= 1`), `${await js(`document.documentElement.scrollWidth - window.innerWidth`)}px`)
  await shot('settings-deploy-05-phone')
} else {
  console.log('SKIP  手机视口（未重新打开设置面板）')
}

const pass = results.filter(r => r.ok).length
console.log(`\n${pass}/${results.length} 通过`)
ws.close()
chrome.kill()
if (pass !== results.length) {
  console.log('失败项：' + results.filter(r => !r.ok).map(r => r.name).join('、'))
  process.exitCode = 1
}
