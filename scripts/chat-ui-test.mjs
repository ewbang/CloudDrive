import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

import { SettingsService } from '../server/features/site/settings.service.js'
import express from 'express'
import assert from 'node:assert/strict'
export async function checkUI({ BASE, app, a, reply }) {
const PORT = Number(process.env.CDP_PORT) || 9367
const OUT = path.resolve('shots')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-chat-ui-'))
await fs.mkdir(OUT, { recursive: true })
const settings = new SettingsService({ router: { async rebuild(config) { this.config = config } } })
app.get('/api/config/all',(req,res)=>res.json(settings.get()))
app.put('/api/config/all',(req,res,next)=>settings.save(req.body).then(data=>res.json(data)).catch(next))
app.post('/api/auth/refresh',(req,res)=>res.json({accessToken:'test-only'}))
app.get('/api/auth/me',(req,res)=>res.json({user:{name:'测试客服'}}))
app.get('/api/files',(req,res)=>res.json({entries:[],path:'/',mounts:[{path:'/',name:'本地存储',type:'local',available:true}]}))
app.get('/api/config/site',(req,res)=>res.json({security:{},upload:{},gallery:{},storage:{mounts:[]}}))
app.get('/api/config/stream',(req,res)=>res.sendStatus(204))
app.use(express.static('dist'))
app.get('/chat',(req,res)=>res.sendFile(path.resolve('dist/index.html')))
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--disable-extensions', '--window-size=1440,900', 'about:blank'
], { stdio: 'ignore', windowsHide: true })

async function waitDevtools() {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok) return } catch { /* 等 */ }
    await sleep(200)
  }
  throw new Error('Chrome DevTools 未就绪')
}
try {
await waitDevtools()
const pageTarget = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find(t => t.type === 'page')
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
async function waitFor(expr, label, timeout = 6000) {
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
  await send('Emulation.setTouchEmulationEnabled', mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false })
}

await send('Page.enable')
await send('Runtime.enable')
await send('DOM.enable')
await send('Network.enable')

await viewport(390,190)
await js(`document.body.innerHTML = '<div style="padding:8px;font:14px sans-serif"><b>安装向导</b><hr style="border:1px solid #eee"><p style="color:#994100">目标磁盘可用空间不足</p>请选择其他安装位置后重试。<p style="text-align:right"><button style="padding:4px 18px">选择位置</button></p></div>';true`)
const fixture = (await send('Page.captureScreenshot', { format: 'png' })).data
await viewport(390,844)
await send('Page.navigate',{url:BASE+'/chat'})
await waitFor("document.body.innerText.includes('请使用客服发送的专属链接')",'invite required')
assert(!await js("document.querySelector('.editor') !== null"))
await send('Page.navigate',{url:BASE+'/chat#'+a.token})
await waitFor("document.querySelector('.editor textarea')",'guest')
assert.equal(await js('document.title'), '临时会话')
await js(`(()=>{const data = new DataTransfer(); data.items.add(new File([Uint8Array.from(atob('${fixture}'),c=>c.charCodeAt(0))],'安装截图.png',{type:'image/png'})); document.querySelector('.editor textarea').dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));})()`)
await waitFor("document.querySelector('.picture img')?.naturalWidth>0",'clipboard image')
await reply()
await waitFor("document.querySelector('.history').innerText.includes('guide.txt')",'live admin reply')
await js(`(()=>{const el=document.querySelector('.editor textarea'); el.value='已经收到，谢谢！'; el.dispatchEvent(new Event('input'));})()`)
await js("document.querySelector('.send-row button').click()")
await waitFor("document.querySelector('.history').innerText.includes('已经收到')",'message')
await viewport(390,844)
await sleep(300)
assert(await js("document.querySelector('.chat-shell').scrollWidth<=390"))
assert(await js("!document.querySelector('.picture').closest('article').querySelector('.file-links,.attachment') && !!document.querySelector('.attachment .file-links')"))
await js("document.querySelector('.picture').click()")
await waitFor("document.querySelector('.zoom:modal img')",'image zoom')
assert(await js("document.querySelector('.zoom').clientHeight === innerHeight && document.querySelector('.zoom').clientWidth === innerWidth"))
await js("document.querySelector('.zoom').click()")
assert.equal(await js("document.querySelector('.mine .visitor').innerText.trim()"), '访客 ' + a.id.slice(0,6).toUpperCase())
assert(await js("!!document.querySelector('.mine .visitor svg')"))
await js("document.querySelector('.nickname').click()")
await waitFor("document.querySelector('.modal input')",'nickname input')
await js(`(()=>{const el=document.querySelector('.modal input');el.value='小林';el.dispatchEvent(new Event('input'))})()`)
await js("document.querySelector('.modal .btn-primary').click()")
await waitFor("document.querySelector('.mine .visitor').innerText.trim()==='小林'",'guest nickname')
assert(await js("document.querySelectorAll('.tools input[type=file]').length === 2 && document.querySelector('.tools input[accept]').accept.includes('image/png') && !!document.querySelector('.tools input:not([accept])')"))
await shot('chat-guest')
await viewport(1280,850)
await send('Page.navigate',{url:BASE})
await waitFor("document.querySelector('.chat-trigger')",'admin')
await js("document.querySelector('.chat-trigger').click()")
await waitFor("document.querySelector('.history')?.innerText.includes('已经收到')",'admin received')
await waitFor("document.querySelector('.picture img')?.naturalWidth>0",'admin image')
await sleep(350)
assert(await js("!document.querySelector('.picture').closest('article').querySelector('.file-links,.attachment')"))
assert.match(await js("document.querySelector('.visitor').innerText.trim()"),/客户 01 · 软件安装.*小林/s)
assert(await js("!!document.querySelector('.visitor svg')"))
await shot('chat-admin')
await js("document.querySelector('.picture').click()")
await waitFor("document.querySelector('.zoom:modal img')?.naturalWidth > 0",'admin zoom')
assert(await js("document.querySelector('.zoom img').clientWidth === innerWidth && document.querySelector('.zoom img').clientHeight === innerHeight && !document.querySelector('.chat-layer .zoom')"))
await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
await waitFor("!document.querySelector('.zoom:modal') && document.querySelector('.chat-shell')",'escape closes only preview')
await js("document.querySelector('.chat-shell .profile').click()")
await waitFor("document.querySelector('.avatar-editor input')",'avatar field')
await js(`(()=>{const data = new DataTransfer(); data.items.add(new File([Uint8Array.from(atob('${fixture}'),c=>c.charCodeAt(0))],'avatar.png',{type:'image/png'}));const input=document.querySelector('.avatar-editor input');input.files=data.files;input.dispatchEvent(new Event('change'));const name=document.getElementById('field-chat.name').querySelector('input');name.value='在线技术顾问';name.dispatchEvent(new Event('input'))})()`)
await waitFor("document.querySelector('.avatar-editor img')?.naturalWidth === 160",'photo crop')
await js("document.querySelector('.settings-savebar .btn-primary').click()")
await waitFor("!document.querySelector('.settings-savebar')",'profile save')
await js("document.querySelector('.chat-trigger').click()")
await waitFor("document.querySelector('.profile img')?.naturalWidth === 160 && document.querySelector('.profile').innerText.includes('在线技术顾问')",'live profile')
await send('Page.navigate',{url:BASE+'/chat#'+a.token})
await waitFor("document.querySelector('header .face img')?.naturalWidth === 160 && document.querySelector('header').innerText.includes('在线技术顾问')",'guest profile')
ws.close()
} finally {
  chrome.kill()
  await sleep(400)
  await fs.rm(profile,{recursive:true,force:true,maxRetries:4})
}
}
