/**
 * Office 预览的 JWT 密钥卡片截图（已配置态）。
 *
 * 用法：node scripts/shot-office-jwt.mjs [baseUrl]
 * 前置：NODE_ENV=development 的实例；脚本会先通过 API 写入一个临时密钥，结束时清除。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'

const BASE = (process.argv[2] || 'http://127.0.0.1:5095').replace(/\/+$/, '')
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const CDP = 9395
const OUT = path.resolve('shots')
const TEMP_SECRET = 'shot-office-jwt-temp-secret'
const sleep = ms => new Promise(r => setTimeout(r, ms))

/* ---------- 先通过接口写入密钥 ---------- */
async function apiLogin() {
  const cap = await fetch(BASE + '/api/auth/captcha').then(r => r.json())
  const body = { username: process.env.ADMIN_USERNAME || 'admin', password: process.env.ADMIN_PASSWORD }
  if (cap.required && cap.devAnswer) { body.captchaId = cap.id; body.captchaCode = cap.devAnswer }
  const r = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  }).then(x => x.json())
  if (!r.accessToken) throw new Error('登录失败：' + JSON.stringify(r))
  return r.accessToken
}
async function setSecret(token, secret) {
  const r = await fetch(BASE + '/api/office/jwt', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ secret })
  })
  if (!r.ok) throw new Error('设置密钥失败：' + (await r.text()).slice(0, 200))
}

const apiToken = await apiLogin()
await setSecret(apiToken, TEMP_SECRET)

/* ---------- 浏览器截图 ---------- */
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-shot-'))
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${CDP}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--disable-gpu', '--hide-scrollbars', '--window-size=1440,900',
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
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false })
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
await waitFor(`Object.keys(window.__cap || {}).length > 0`, '验证码答案')
const answer = await js(`(() => { const k = Object.keys(window.__cap); return window.__cap[k[k.length - 1]] })()`)

async function typeInto(sel, text) {
  await js(`(function(){const el=document.querySelector(${JSON.stringify(sel)});el.value='';el.dispatchEvent(new Event('input',{bubbles:true}));el.focus()})()`)
  await send('Input.insertText', { text })
  await sleep(60)
}
await typeInto('#user', process.env.ADMIN_USERNAME || 'admin')
await typeInto('#pwd', process.env.ADMIN_PASSWORD || '')
await typeInto('#captcha', answer)
await js(`document.querySelector('.login-submit').click()`)
await waitFor(`document.querySelector('.app-shell')`, '登录完成', 30000)
await sleep(600)

await js(`(() => { const b=[...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x=>x.textContent.includes('站点设置')); b?.click(); return !!b })()`)
await waitFor(`document.querySelector('.settings-layout')`, '设置面板')
await js(`(() => { const b=[...document.querySelectorAll('.settings-nav-item')].find(x=>x.textContent.includes('Office 预览')); b?.click(); return !!b })()`)
await waitFor(`document.querySelector('.jwt-setup')`, 'JWT 卡片')
await sleep(500)
console.log('状态行：', await js(`document.querySelector('.office-status-row')?.textContent.replace(/\\s+/g,' ').trim()`))

// 卡片可能超出首屏：先滚动到视野中央再整页截图，比按 rect 裁剪更稳
// （rect 是文档坐标，裁剪时容易截到空白）。
await js(`document.querySelector('.office-card')?.scrollIntoView({ block: 'center' })`)
await sleep(500)
const { data } = await send('Page.captureScreenshot', { format: 'png' })
await fs.mkdir(OUT, { recursive: true })
await fs.writeFile(path.join(OUT, 'office-jwt-card.png'), Buffer.from(data, 'base64'))
console.log('截图 → office-jwt-card.png')

ws.close()
chrome.kill()
await sleep(300)
await fs.rm(profile, { recursive: true, force: true }).catch(() => {})

/* ---------- 清理临时密钥 ---------- */
await setSecret(apiToken, '')
console.log('临时密钥已清除')
