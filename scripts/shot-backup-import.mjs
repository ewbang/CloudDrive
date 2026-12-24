/**
 * 备份导入控件的样式截图（未选择 / 已选择 两态）。
 *
 * 用法：node scripts/shot-backup-import.mjs [baseUrl] [备份文件绝对路径]
 * 前置：NODE_ENV=development 的实例。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'

const BASE = (process.argv[2] || 'http://127.0.0.1:5093').replace(/\/+$/, '')
const FIXTURE = process.argv[3] || ''
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const CDP = 9391
const OUT = path.resolve('shots')
const sleep = ms => new Promise(r => setTimeout(r, ms))

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'bi-shot-'))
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
await send('DOM.enable')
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
await sleep(600)

await js(`(() => { const b=[...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x=>x.textContent.includes('站点设置')); b?.click(); return !!b })()`)
await waitFor(`document.querySelector('.settings-layout')`, '设置面板')
await js(`(() => { const b=[...document.querySelectorAll('.settings-nav-item')].find(x=>x.textContent.includes('备份')); b?.click(); return !!b })()`)
await waitFor(`document.querySelector('.file-pick')`, '导入控件')
await sleep(400)

async function shotCard(name) {
  const rect = await js(`(() => {
    const card = [...document.querySelectorAll('.settings-card')].find(c => c.textContent.includes('导入备份'));
    const r = card.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
  })()`)
  const { data } = await send('Page.captureScreenshot', {
    format: 'png',
    clip: { ...rect, scale: 2 }
  })
  await fs.mkdir(OUT, { recursive: true })
  await fs.writeFile(path.join(OUT, name), Buffer.from(data, 'base64'))
  console.log('截图 →', name, JSON.stringify(rect))
}

console.log('未选择态：', await js(`document.querySelector('.file-pick-name')?.textContent.trim()`))
await shotCard('backup-file-pick-empty.png')

if (FIXTURE) {
  const { root } = await send('DOM.getDocument', { depth: -1 })
  const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '.file-pick-input' })
  await send('DOM.setFileInputFiles', { nodeId, files: [FIXTURE] })
  // CDP 设置文件后不一定会派发 change，手动补一次
  await js(`(() => { const el = document.querySelector('.file-pick-input'); el.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
  await sleep(900)
  console.log('已选择态：', await js(`document.querySelector('.file-pick-name')?.textContent.trim()`))
  console.log('按钮文案：', await js(`document.querySelector('.file-pick .btn')?.textContent.trim()`))
  console.log('input.files.length：', await js(`document.querySelector('.file-pick-input')?.files?.length`))
  console.log('是否出现摘要：', await js(`!!document.querySelector('.backup-preview')`))
  console.log('提示文本：', await js(`(document.querySelector('.notice, .share-error, .oss-notice')||{}).textContent || '(无)'`))
  await shotCard('backup-file-pick-selected.png')
  const full = await send('Page.captureScreenshot', { format: 'png' })
  await fs.writeFile(path.join(OUT, 'backup-import-full.png'), Buffer.from(full.data, 'base64'))
  console.log('截图 → backup-import-full.png')
}

ws.close()
chrome.kill()
await sleep(300)
await fs.rm(profile, { recursive: true, force: true }).catch(() => {})
