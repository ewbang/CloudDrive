/**
 * 站点设置「常规」分组截图，用于确认设置项位置。
 *
 * 用法：node scripts/shot-settings-general.mjs [baseUrl]
 * 前置：NODE_ENV=development 的实例（验证码答案需要回显）。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'

const BASE = (process.argv[2] || 'http://127.0.0.1:5052').replace(/\/+$/, '')
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const CDP = 9397
const OUT = path.resolve('shots')
const sleep = ms => new Promise(r => setTimeout(r, ms))

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'sg-shot-'))
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${CDP}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--disable-gpu', '--hide-scrollbars', '--window-size=1440,980',
  '--no-proxy-server', '--proxy-bypass-list=*', 'about:blank'
], { stdio: 'ignore' })

const httpGet = p => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: CDP, path: p, timeout: 5000 }, res => {
    let b = ''
    res.on('data', d => { b += d })
    res.on('end', () => resolve(b))
  })
  req.on('error', reject); req.end()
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
async function waitFor(expr, label, timeout = 25000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await js(expr)) return true
    await sleep(200)
  }
  throw new Error('等待超时：' + label)
}

await send('Page.enable')
await send('Runtime.enable')
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 980, deviceScaleFactor: 2, mobile: false })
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

// 站点可能关闭了图形验证码，此时输入框不存在，直接不填
if (await js(`!!document.querySelector('#captcha')`)) {
  await waitFor(`Object.keys(window.__cap || {}).length > 0`, '验证码答案')
  const answer = await js(`(() => { const k = Object.keys(window.__cap); return window.__cap[k[k.length - 1]] })()`)
  await js(`(function(){const el=document.querySelector('#captcha');el.value='';el.dispatchEvent(new Event('input',{bubbles:true}));el.focus()})()`)
  await send('Input.insertText', { text: answer })
}

async function typeInto(sel, text) {
  await js(`(function(){const el=document.querySelector(${JSON.stringify(sel)});el.value='';el.dispatchEvent(new Event('input',{bubbles:true}));el.focus()})()`)
  await send('Input.insertText', { text })
  await sleep(60)
}
await typeInto('#user', process.env.ADMIN_USERNAME || 'admin')
await typeInto('#pwd', process.env.ADMIN_PASSWORD || '')
await js(`document.querySelector('.login-submit').click()`)
await waitFor(`document.querySelector('.app-shell')`, '登录完成', 30000)
await sleep(600)

await js(`(() => { const b=[...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x=>x.textContent.includes('站点设置')); b?.click(); return !!b })()`)
await waitFor(`document.querySelector('.settings-layout, .settings-nav')`, '设置面板')
await sleep(800)

console.log('当前分组：', await js(`document.querySelector('.settings-nav-item.active, .settings-nav-item.is-active')?.textContent.trim()`))
console.log('可见设置项：', await js(`[...document.querySelectorAll('.sf-label, .settings-field label')].map(e=>e.textContent.trim()).slice(0,8).join(' / ')`))

const rect = await js(`(() => {
  const r = document.querySelector('.settings-dialog, .settings-layout').getBoundingClientRect();
  return { x: Math.max(0, Math.round(r.x)), y: Math.max(0, Math.round(r.y)), width: Math.round(r.width), height: Math.round(r.height) };
})()`)
const { data } = await send('Page.captureScreenshot', { format: 'png', clip: { ...rect, scale: 2 } })
await fs.mkdir(OUT, { recursive: true })
await fs.writeFile(path.join(OUT, 'settings-general.png'), Buffer.from(data, 'base64'))
console.log('截图 → settings-general.png')

ws.close()
chrome.kill()
await sleep(300)
await fs.rm(profile, { recursive: true, force: true }).catch(() => {})
