/**
 * PDF 预览端到端验证（有头 Chrome）：
 * 多页渲染、滚动按需加载、跳页定位、缩放自适应、手机布局、深色主题。
 *
 * 运行：node scripts/shot-pdf.mjs
 * 需要根目录存在 data/multipage-test.pdf；缺失时脚本会先用
 * scripts/make-test-pdf.mjs 生成，结束后删除，不会留在网盘里。
 */
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = 'http://localhost:5052'
const PORT = 9350
const OUT = path.resolve('shots')
const TARGET = 'multipage-test.pdf'
const TEST_PDF = path.resolve('data', TARGET)
const sleep = ms => new Promise(r => setTimeout(r, ms))

let createdTestPdf = false
try {
  await fs.access(TEST_PDF)
} catch {
  execFileSync('node', ['scripts/make-test-pdf.mjs', TEST_PDF], { stdio: 'inherit' })
  createdTestPdf = true
}

await fs.mkdir(OUT, { recursive: true })
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-pdf-'))
const chrome = spawn(CHROME, [
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-extensions',
  '--window-size=1440,900', '--window-position=-2400,-2400', 'about:blank'
], { stdio: 'ignore' })

for (let i = 0; i < 80; i++) {
  try { if ((await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok) break } catch { }
  await sleep(250)
}
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = targets.find(t => t.type === 'page')
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })

let seq = 0
const pending = new Map()
const logs = []
ws.onmessage = ev => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id)
    pending.delete(m.id)
    m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result)
    return
  }
  if (m.method === 'Runtime.exceptionThrown') logs.push('[EXC] ' + (m.params.exceptionDetails.exception?.description || '').slice(0, 200))
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    logs.push('[console.error] ' + (m.params.args || []).map(a => a.value ?? a.description).join(' ').slice(0, 200))
  }
}
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq
  pending.set(id, { resolve, reject })
  ws.send(JSON.stringify({ id, method, params }))
})
const js = async expr => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
  return r.result.value
}
const waitFor = async (expr, label, timeout = 25000) => {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) { if (await js(`!!(${expr})`)) return true; await sleep(200) }
  throw new Error('等待超时: ' + label)
}
const shot = async name => {
  const { data } = await send('Page.captureScreenshot', { format: 'png' })
  await fs.writeFile(path.join(OUT, name + '.png'), Buffer.from(data, 'base64'))
  console.log('  截图 →', name + '.png')
}
const viewport = async (w, h, mobile = false) => {
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: mobile ? 2 : 1, mobile })
  await send('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: 5 })
}

await send('Page.enable'); await send('Runtime.enable')
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `window.__cap={};(function(){const o=window.fetch;window.fetch=function(...a){return o.apply(this,a).then(r=>{try{const u=typeof a[0]==='string'?a[0]:(a[0]&&a[0].url)||'';if(u.indexOf('/api/auth/captcha')>=0&&r.ok)r.clone().json().then(d=>{if(d&&d.devAnswer)window.__cap[d.id]=d.devAnswer}).catch(()=>{})}catch(e){}return r})}})();`
})

/* ---------- 接口层校验 ---------- */
const api = async (u, o) => {
  const r = await fetch(BASE + u, o)
  return { s: r.status, h: r.headers, d: await r.json().catch(() => null) }
}
const cap = await api('/api/auth/captcha')
const login = await api('/api/auth/login', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'admin', password: 'admin123', captchaId: cap.d.id, captchaCode: cap.d.devAnswer })
})
const auth = { Authorization: 'Bearer ' + login.d.accessToken }
const targetPath = '/' + TARGET
const inlineRes = await fetch(BASE + `/api/raw?path=${encodeURIComponent(targetPath)}&inline=1`, { headers: auth })
const normRes = await fetch(BASE + `/api/raw?path=${encodeURIComponent(targetPath)}`, { headers: auth })
console.log('inline=1 :', inlineRes.status, '| CD:', inlineRes.headers.get('content-disposition') || '(无)', '| bytes:', (await inlineRes.arrayBuffer()).byteLength)
console.log('普通 raw :', normRes.status, '| CD:', (normRes.headers.get('content-disposition') || '').slice(0, 24))
await normRes.arrayBuffer()

/* ---------- 桌面 ---------- */
await viewport(1440, 900)
await send('Page.navigate', { url: BASE })
await sleep(2000)
await waitFor(`Object.keys(window.__cap||{}).length>0 && document.querySelector('#captcha')`, '验证码就绪')
const answer = await js(`(()=>{const k=Object.keys(window.__cap);return window.__cap[k[k.length-1]]})()`)
await js(`(()=>{const set=(s,v)=>{const e=document.querySelector(s);e.value=v;e.dispatchEvent(new Event('input',{bubbles:true}))}
  set('#user','admin');set('#pwd','admin123');set('#captcha',${JSON.stringify(answer)});return true})()`)
await sleep(200)
await js(`document.querySelector('.login-submit').click()`)
await waitFor(`document.querySelector('.app-shell')`, '登录完成')
await sleep(1200)

const openPdf = async () => js(`(() => {
  const el = [...document.querySelectorAll('[data-path]')].find(e => (e.dataset.path || '').endsWith(${JSON.stringify(TARGET)}))
  if (!el) return false
  el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
  return true
})()`)
console.log('打开 PDF:', await openPdf())
try {
  await waitFor(`document.querySelector('.drawer .pdf-page canvas') && document.querySelector('.drawer .pdf-page canvas').width > 300`, '首页渲染')
} catch (err) {
  const diag = await js(`(() => {
    const d = document.querySelector('.drawer')
    return {
      抽屉: !!d,
      文本: d?.innerText?.slice(0, 400) || '',
      canvas数: document.querySelectorAll('.drawer canvas').length,
      尺寸: [...document.querySelectorAll('.drawer canvas')].map(c => c.width + 'x' + c.height),
      页面块: document.querySelectorAll('.drawer .pdf-page').length,
      错误块: document.querySelector('.drawer .empty-state')?.innerText?.slice(0, 200) || ''
    }
  })()`)
  console.log('首页渲染诊断:', JSON.stringify(diag, null, 1))
  console.log('控制台:', logs.length ? logs.join('\n') : '(无)')
  await shot('pdf-00-timeout')
  ws.close(); chrome.kill()
  process.exit(1)
}
await sleep(600)

const report = {}
report.总页数文本 = await js(`document.querySelector('.pdf-hint, .pdf-bar')?.parentElement?.innerText?.match(/\\/\\s*\\d+\\s*页/)?.[0] || document.querySelector('.pdf-bar')?.innerText?.replace(/\\n/g,' ')`)
report.已渲染页数 = await js(`[...document.querySelectorAll('.drawer .pdf-page canvas')].filter(c => c.width > 300).length`)
report.页面总数 = await js(`document.querySelectorAll('.drawer .pdf-page').length`)
report.首屏canvas尺寸 = await js(`(()=>{const c=document.querySelector('.drawer .pdf-page canvas');return c ? c.width+'x'+c.height : '-'})()`)
report.画布有内容 = await js(`(()=>{const c=document.querySelector('.drawer .pdf-page canvas');if(!c)return null;const d=c.getContext('2d').getImageData(0,0,60,60).data;let n=0;for(let i=3;i<d.length;i+=4)if(d[i])n++;return n})()`)
await shot('pdf-01-desktop-first')

// 滚动到底部，触发后续页按需渲染
report.滚动诊断 = await js(`(() => {
  const s = document.querySelector('.pdf-page-wrap')
  const body = document.querySelector('.drawer-body')
  const before = s.scrollTop
  s.scrollTop = s.scrollHeight
  return {
    warn: s.scrollTop === before ? 'scrollTop 设置无效' : 'ok',
    scrollTop: s.scrollTop, scrollHeight: s.scrollHeight, clientHeight: s.clientHeight,
    bodyScrollTop: body.scrollTop, bodyScrollHeight: body.scrollHeight, bodyClientHeight: body.clientHeight
  }
})()`)
await sleep(1000)
// 显式派发一次 scroll，排除合成事件差异
await js(`document.querySelector('.pdf-page-wrap').dispatchEvent(new Event('scroll'))`)
await sleep(1600)
report.滚到底后渲染页数 = await js(`[...document.querySelectorAll('.drawer .pdf-page canvas')].filter(c => c.width > 300).length`)
report.滚动后scrollTop = await js(`document.querySelector('.pdf-page-wrap').scrollTop`)

// 跳页
await js(`(()=>{const i=document.querySelector('.pdf-jump');i.value='5';i.dispatchEvent(new Event('input',{bubbles:true}));return true})()`)
await sleep(200)
await js(`[...document.querySelectorAll('.pdf-bar .btn')].find(b=>b.textContent.includes('跳转')).click()`)
await sleep(1800)
report.跳页后当前页码 = await js(`document.querySelector('.pdf-jump')?.value`)
report.跳页后5号canvas宽 = await js(`(()=>{const c=document.querySelectorAll('.drawer .pdf-page canvas')[4];return c?c.width:'-'})()`)
report.跳页对齐误差px = await js(`(() => {
  const box = document.querySelector('.pdf-page-wrap')
  const el = box.querySelector('[data-page="5"]')
  return Math.round(el.getBoundingClientRect().top - box.getBoundingClientRect().top)
})()`)
await shot('pdf-02-desktop-page5')

// 缩放
const beforePct = await js(`document.querySelector('.pdf-pct')?.textContent`)
await js(`document.querySelector('.pdf-bar .btn[title="放大"]').click()`)
await sleep(1500)
report.缩放变化 = beforePct + ' → ' + (await js(`document.querySelector('.pdf-pct')?.textContent`))

/* ---------- 手机 ---------- */
await viewport(390, 844, true)
await sleep(1000)
// 手机上重新打开：初始缩放应自适应容器宽度
await js(`document.querySelector('.drawer .icon-btn[title^="关闭"]')?.click()`)
await sleep(600)
console.log('手机端重新打开 PDF:', await openPdf())
await waitFor(`(()=>{const c=document.querySelector('.drawer .pdf-page canvas');return c && c.width > 300})()`, '手机首页渲染')
await sleep(800)
report.手机缩放比例 = await js(`document.querySelector('.pdf-pct')?.textContent`)
report.手机canvas显示宽 = await js(`document.querySelector('.drawer .pdf-page canvas')?.style.width`)
report.手机容器宽 = await js(`document.querySelector('.pdf-page-wrap')?.clientWidth`)
report.手机页面块宽 = await js(`document.querySelector('.drawer .pdf-page')?.getBoundingClientRect().width`)
report.手机横向溢出 = await js(`document.documentElement.scrollWidth - window.innerWidth`)
report.手机工具栏换行 = await js(`(()=>{const b=document.querySelector('.pdf-bar');return b ? b.getBoundingClientRect().height > 56 : '-'})()`)
await shot('pdf-03-phone')

/* ---------- 深色 ---------- */
await viewport(1440, 900)
await sleep(600)
await js(`(()=>{const b=[...document.querySelectorAll('.sidebar-scroll .nav-item, .nav-item')].find(x=>x.textContent.includes('深色'));if(b)b.click();return !!b})()`)
await sleep(900)
await shot('pdf-04-dark')

console.log('\n===== 验证结果 =====')
console.log(JSON.stringify(report, null, 1))
console.log('\n运行时异常:', logs.length ? logs.join('\n') : '(无)')

ws.close(); chrome.kill()
// 自动生成的多页测试文件不留在网盘里
if (createdTestPdf) await fs.rm(TEST_PDF, { force: true }).catch(() => { })
