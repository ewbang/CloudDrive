/**
 * Office 预览三种引擎的设置面板截图（需先起一个实例，默认 5091）。
 *
 * 用法：node scripts/shot-office-engines.mjs [baseUrl]
 * 前置：NODE_ENV=development 起的实例（验证码会回显 devAnswer），以及本机 Chrome。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const BASE = (process.argv[2] || 'http://127.0.0.1:5091').replace(/\/+$/, '')
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const CDP = 9387
const OUT = path.resolve('shots')
const sleep = ms => new Promise(r => setTimeout(r, ms))

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'oo-shot-'))
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${CDP}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--disable-gpu', '--hide-scrollbars', '--window-size=1440,900',
  '--no-proxy-server', '--proxy-bypass-list=*', 'about:blank'
], { stdio: 'ignore' })

const httpGet = p => new Promise((resolve, reject) => {
  import('node:http').then(({ default: http }) => {
    const req = http.request({ host: '127.0.0.1', port: CDP, path: p, timeout: 5000 }, res => {
      let b = ''
      res.on('data', d => { b += d })
      res.on('end', () => resolve(b))
    })
    req.on('error', reject); req.end()
  })
})

for (let i = 0; i < 60; i++) {
  try { await httpGet('/json/version'); break } catch { await sleep(200) }
}
const page = JSON.parse(await httpGet('/json/list')).find(t => t.type === 'page')
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((rs, rj) => { ws.onopen = rs; ws.onerror = rj })
let seq = 0
const pend = new Map()
ws.onmessage = e => {
  const m = JSON.parse(e.data)
  if (m.id && pend.has(m.id)) {
    const { resolve, reject } = pend.get(m.id)
    pend.delete(m.id)
    m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result)
  }
}
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq
  pend.set(id, { resolve, reject })
  ws.send(JSON.stringify({ id, method, params }))
})
const js = async expr => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
  return r.result.value
}
async function waitFor(expr, label, timeout = 20000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await js(expr)) return true
    await sleep(200)
  }
  throw new Error('等待超时：' + label)
}

await send('Page.enable')
await send('Runtime.enable')
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
// 前端不再把验证码答案挂在 window 上，这里拦截 /api/auth/captcha 的响应自行收集。
// 必须在页面加载前注入，否则首个挑战拿不到答案。
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `
    window.__cap = {};
    const origFetch = window.fetch;
    window.fetch = async function (...args) {
      const res = await origFetch.apply(this, args);
      try {
        const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
        if (url.indexOf('/api/auth/captcha') >= 0 && res.ok) {
          res.clone().json().then(d => { if (d && d.devAnswer) window.__cap[d.id] = d.devAnswer }).catch(() => {});
        }
      } catch (e) {}
      return res;
    };
  `
})
await send('Page.navigate', { url: BASE + '/' })
await waitFor(`document.querySelector('.login-submit')`, '登录页')

// 验证码要取「当前页面自己那份」：dev 模式前端会把答案挂在 window.__cap 上。
// 外部再请求一次会生成新的 id，与页面持有的 id 不匹配，登录必然失败。
await waitFor(`Object.keys(window.__cap || {}).length > 0`, '验证码答案')
const answer = await js(`(() => { const k = Object.keys(window.__cap); return window.__cap[k[k.length - 1]] })()`)
if (!answer) throw new Error('验证码未回显，需 NODE_ENV=development')

const pwd = process.env.ADMIN_PASSWORD || ''
const user = process.env.ADMIN_USERNAME || 'admin'
if (!pwd) throw new Error('请通过 ADMIN_PASSWORD 环境变量提供管理员密码')

async function typeInto(sel, text) {
  await js(`(function(){const el=document.querySelector(${JSON.stringify(sel)});el.value='';el.dispatchEvent(new Event('input',{bubbles:true}));el.focus()})()`)
  await send('Input.insertText', { text })
  await sleep(60)
}
await typeInto('#user', user)
await typeInto('#pwd', pwd)
await typeInto('#captcha', answer)
await js(`document.querySelector('.login-submit').click()`)
await waitFor(`document.querySelector('.app-shell')`, '登录完成', 30000)
await sleep(500)

await js(`(() => { const b=[...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x=>x.textContent.includes('站点设置')); b?.click(); return !!b })()`)
await waitFor(`document.querySelector('.settings-layout')`, '设置打开')
await js(`(() => { const b=[...document.querySelectorAll('.settings-nav-item')].find(x=>x.textContent.includes('Office 预览')); b?.click(); return !!b })()`)
await waitFor(`document.querySelector('.office-card')`, 'Office 面板')
await sleep(400)

async function shot(name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' })
  await fs.mkdir(OUT, { recursive: true })
  await fs.writeFile(path.join(OUT, name), Buffer.from(data, 'base64'))
  console.log('截图 →', name)
}

/** 按标签文字找到「预览引擎」下拉并切换取值 */
async function setEngine(value) {
  const done = await js(`(() => {
    const sf = [...document.querySelectorAll('.sf')].find(n => (n.querySelector('.sf-label')||{}).textContent?.includes('预览引擎'));
    const sel = sf?.querySelector('select');
    if (!sel) return false;
    sel.value = ${JSON.stringify(value)};
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return sel.value;
  })()`)
  if (!done) throw new Error('找不到预览引擎下拉')
  await sleep(350)
  return js(`(() => {
    const labels = [...document.querySelectorAll('.settings-card .sf-label')].map(n => n.textContent.trim());
    return labels.join(' | ');
  })()`)
}

console.log('ONLYOFFICE 字段：', await setEngine('onlyoffice'))
await setEngine('onlyoffice')
await shot('office-engine-onlyoffice.png')

console.log('kkFileView 字段：', await setEngine('kkfileview'))
await shot('office-engine-kkfileview.png')

console.log('微软 字段：', await setEngine('microsoft'))
await shot('office-engine-microsoft.png')

ws.close()
chrome.kill()
await sleep(300)
await fs.rm(profile, { recursive: true, force: true }).catch(() => {})
