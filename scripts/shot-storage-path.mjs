/**
 * 磁盘路径展示的界面截图：文件「属性」里的磁盘位置 + 部署状态里的本地存储目录。
 *
 * 用法：node scripts/shot-storage-path.mjs [baseUrl]
 * 前置：NODE_ENV=development 的实例，且本地存储里至少有一个文件。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'

const BASE = (process.argv[2] || 'http://127.0.0.1:5092').replace(/\/+$/, '')
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const CDP = 9389
const OUT = path.resolve('shots')
const sleep = ms => new Promise(r => setTimeout(r, ms))

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-shot-'))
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
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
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
const pwd = process.env.ADMIN_PASSWORD
const user = process.env.ADMIN_USERNAME || 'admin'
if (!pwd) throw new Error('请通过 ADMIN_PASSWORD 环境变量提供密码')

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
await sleep(800)

async function shot(name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' })
  await fs.mkdir(OUT, { recursive: true })
  await fs.writeFile(path.join(OUT, name), Buffer.from(data, 'base64'))
  console.log('截图 →', name)
}

/* ---------- 1. 文件属性里的磁盘位置 ---------- */
await waitFor(`document.querySelectorAll('.file-item').length > 0`, '文件列表')
const opened = await js(`(() => {
  const el = document.querySelector('.file-item');
  if (!el) return false;
  const r = el.getBoundingClientRect();
  el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.top + 20 }));
  return true;
})()`)
if (!opened) throw new Error('无法触发右键菜单')
await waitFor(`document.querySelector('.context-menu')`, '右键菜单')
await js(`(() => {
  const btn = [...document.querySelectorAll('.context-menu button')].find(b => b.textContent.includes('属性'));
  btn?.click();
  return !!btn;
})()`)
await waitFor(`document.querySelector('.prop-name')`, '属性弹窗')
await sleep(600)
const realPath = await js(`(() => { const el = document.querySelector('.prop-path code'); return el ? el.textContent : '' })()`)
console.log('属性中的磁盘位置：', realPath || '(未显示)')
await shot('props-disk-path.png')
await js(`(() => { const b=[...document.querySelectorAll('.modal button')].find(x=>x.textContent.trim()==='关闭'); b?.click(); return true })()`)
await sleep(300)

/* ---------- 2. 部署状态里的本地存储目录 ---------- */
await js(`(() => { const b=[...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x=>x.textContent.includes('站点设置')); b?.click(); return !!b })()`)
await waitFor(`document.querySelector('.settings-layout')`, '设置面板')
await js(`(() => { const b=[...document.querySelectorAll('.settings-nav-item')].find(x=>x.textContent.includes('部署状态')); b?.click(); return !!b })()`)
await waitFor(`document.querySelector('.dep-paths')`, '本地存储目录块')
await sleep(500)
const roots = await js(`[...document.querySelectorAll('.dep-path-row code')].map(c => c.textContent).join(' | ')`)
console.log('部署状态里的目录：', roots || '(未显示)')
await shot('deploy-storage-path.png')

ws.close()
chrome.kill()
await sleep(300)
await fs.rm(profile, { recursive: true, force: true }).catch(() => {})
