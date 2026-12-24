/**
 * 验证右键菜单在列表底部时的定位：菜单底边必须落在视口内。
 *
 * 用法：node scripts/shot-context-menu-edge.mjs [baseUrl]
 * 前置：NODE_ENV=development 实例，数据目录条目够多，最后一个条目贴近视口底部。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'

const BASE = (process.argv[2] || 'http://127.0.0.1:5055').replace(/\/+$/, '')
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const CDP = 9401
const OUT = path.resolve('shots')
const sleep = ms => new Promise(r => setTimeout(r, ms))

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'ce-shot-'))
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${CDP}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--disable-gpu', '--hide-scrollbars', '--window-size=1280,780',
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
await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 780, deviceScaleFactor: 2, mobile: false })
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
await waitFor(`document.querySelectorAll('.file-item').length >= 5`, '文件列表')
await sleep(700)

// 右键最后一个条目：这才是最容易溢出的位置
const info = await js(`(() => {
  const items = [...document.querySelectorAll('.file-item')];
  const el = items[items.length - 1];
  const r = el.getBoundingClientRect();
  el.dispatchEvent(new MouseEvent('contextmenu', {
    bubbles: true, cancelable: true, button: 2,
    clientX: Math.round(r.left + 60), clientY: Math.round(r.top + 14)
  }));
  return { name: el.dataset.path, itemTop: Math.round(r.top), viewport: window.innerHeight };
})()`)
await waitFor(`document.querySelector('.context-menu')`, '右键菜单')
await sleep(400)

const m = await js(`(() => {
  const el = document.querySelector('.context-menu');
  const r = el.getBoundingClientRect();
  return {
    top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height),
    left: Math.round(r.left), right: Math.round(r.right),
    viewportH: window.innerHeight, viewportW: window.innerWidth,
    scrollable: el.scrollHeight > el.clientHeight
  };
})()`)

console.log('右键条目:', info.name, '| 条目 top:', info.itemTop, '| 视口高:', info.viewport)
console.log('菜单:', JSON.stringify(m))
console.log('底部是否在视口内:', m.bottom <= m.viewportH, '| 余量:', m.viewportH - m.bottom, 'px')
console.log('右侧是否在视口内:', m.right <= m.viewportW, '| 余量:', m.viewportW - m.right, 'px')
console.log('菜单内部滚动:', m.scrollable)

const { data } = await send('Page.captureScreenshot', { format: 'png' })
await fs.mkdir(OUT, { recursive: true })
await fs.writeFile(path.join(OUT, 'context-menu-bottom-edge.png'), Buffer.from(data, 'base64'))
console.log('整窗截图 → context-menu-bottom-edge.png')

ws.close()
chrome.kill()
await sleep(300)
await fs.rm(profile, { recursive: true, force: true }).catch(() => {})
