#!/usr/bin/env node
/**
 * 阿里云 OSS 设置表单布局专项回归（无头 Chrome + CDP）。
 *
 * 背景：P1 曾把「测试连接」操作条做成 `position: sticky; bottom: 0` 并放在
 * 滚动内容区内部，结果它浮到可视区底部，用不透明背景盖住正在滚动的表单字段，
 * 表现为「1 · 连接凭据」下面只剩空框、开关被裁掉半截、测试按钮跑到表单中间。
 *
 * 覆盖：操作条与分组标题不悬浮、表单字段完整可见、命中测试确认无遮挡、
 *       操作条排在表单之后、滚到底后按钮完整显示、手机视口无横向溢出。
 *
 * 前置：服务在 5052 运行、前端已构建。运行：node scripts/check-oss-form-layout.mjs
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = process.env.BASE_URL || 'http://localhost:5052'
const PORT = 9359
const OUT = path.resolve('shots')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
const check = (name, ok, extra = '') => {
  results.push({ name, ok: !!ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`)
}

await fs.mkdir(OUT, { recursive: true })
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-oss-layout-'))
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--disable-extensions', '--window-size=1100,1000', 'about:blank'
], { stdio: 'ignore' })

async function waitDevtools() {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok) return } catch {}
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
  const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params }))
})
async function js(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
  return r.result.value
}
async function waitFor(expr, label, timeout = 25000) {
  const start = Date.now()
  while (Date.now() - start < timeout) { if (await js(`!!(${expr})`)) return; await sleep(150) }
  throw new Error('等待超时: ' + label)
}
async function shot(name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' })
  await fs.writeFile(path.join(OUT, `${name}.png`), Buffer.from(data, 'base64'))
  console.log('  截图 →', path.join(OUT, `${name}.png`))
}

await send('Page.enable')
await send('Runtime.enable')
await send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 1000, deviceScaleFactor: 1, mobile: false })
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `window.__cap={};(function(){const o=window.fetch;window.fetch=function(...a){return o.apply(this,a).then(r=>{try{const u=typeof a[0]==='string'?a[0]:(a[0]&&a[0].url)||'';if(u.indexOf('/api/auth/captcha')>=0&&r.ok){r.clone().json().then(d=>{if(d&&d.devAnswer)window.__cap[d.id]=d.devAnswer}).catch(()=>{})}}catch(e){}return r})}})();`
})
await send('Page.navigate', { url: BASE })
await sleep(1200)
await waitFor(`document.querySelector('.login-submit')`, '登录页')
const hasCaptcha = await js(`!!document.querySelector('#captcha')`)
let answer = ''
if (hasCaptcha) {
  await waitFor(`Object.keys(window.__cap||{}).length>0`, '验证码')
  answer = await js(`(() => { const k=Object.keys(window.__cap); return window.__cap[k[k.length-1]] })()`)
}
await js(`(() => { const s=(q,v)=>{const e=document.querySelector(q); if(!e)return; e.value=v; e.dispatchEvent(new Event('input',{bubbles:true}))}; s('#user','admin'); s('#pwd','admin123'); s('#captcha',${JSON.stringify(answer)}); return true })()`)
await sleep(150)
await js(`document.querySelector('.login-submit').click()`)
await waitFor(`document.querySelector('.app-shell')`, '登录完成')
await sleep(400)
await js(`(() => { const b=[...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x=>x.textContent.includes('站点设置')); b?.click(); return !!b })()`)
await waitFor(`document.querySelector('.settings-layout')`, '设置打开')
await js(`(() => { const b=[...document.querySelectorAll('.settings-nav-item')].find(x=>x.textContent.includes('阿里云 OSS')); b?.click(); return !!b })()`)
await waitFor(`document.querySelector('.settings-pane .oss-actions')`, 'OSS 表单渲染')
// 模拟用户往下滚一点：故障版本正是在滚动后由吸底操作条盖住输入框
await js(`(() => { const p = document.querySelector('.settings-pane'); p.scrollTop = 140; return p.scrollTop })()`)
await sleep(250)

/* ---------- 1. 不悬浮、不遮挡 ---------- */
const layout = await js(`(() => {
  const pane = document.querySelector('.settings-pane')
  const sec = [...pane.querySelectorAll(':scope > section')].find(s => getComputedStyle(s).display !== 'none')
  const rect = el => el.getBoundingClientRect()
  const actions = sec.querySelector('.oss-actions')
  const head = sec.querySelector('.settings-section-head')
  const cards = [...sec.querySelectorAll('.settings-card')]
  const fields = [...sec.querySelectorAll('.field')]
  const sizedInputs = fields.filter(f => {
    const inp = f.querySelector('input.input')
    return !!inp && rect(inp).height >= 32
  })
  const paneR = rect(pane)
  // 取视口内第一个可见输入框，用 elementFromPoint 判断它是否被别的操作条盖住
  const visibleInput = fields.map(f => f.querySelector('input.input')).find(inp => {
    if (!inp) return false
    const r = rect(inp)
    return r.height > 20 && r.top > paneR.top && r.bottom < paneR.bottom
  })
  let hit = null
  if (visibleInput) {
    const r = rect(visibleInput)
    const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    hit = { tag: el?.tagName, cls: String(el?.className || ''), isInput: el === visibleInput }
  }
  return {
    actionPosition: getComputedStyle(actions).position,
    headPosition: getComputedStyle(head).position,
    actionTop: Math.round(rect(actions).top),
    lastCardBottom: Math.round(rect(cards[cards.length - 1]).bottom),
    fieldCount: fields.length,
    inputCount: sizedInputs.length,
    hit,
    pane: { top: Math.round(paneR.top), bottom: Math.round(paneR.bottom), scrollHeight: pane.scrollHeight, clientHeight: pane.clientHeight }
  }
})()`)
check('测试连接操作条不使用 sticky/fixed', !['sticky', 'fixed'].includes(layout.actionPosition), layout.actionPosition)
check('分组标题不吸顶遮挡表单', layout.headPosition === 'static', layout.headPosition)
check('操作条排在最后一张表单卡片之后', layout.actionTop > layout.lastCardBottom, `${layout.actionTop} > ${layout.lastCardBottom}`)
check('连接凭据表单字段全部渲染', layout.fieldCount >= 9 && layout.inputCount >= 9, `${layout.inputCount}/${layout.fieldCount} 个输入框`)
check('视口内输入框没有被操作条盖住', layout.hit?.isInput === true, JSON.stringify(layout.hit))
await shot('oss-form-01-top')

/* ---------- 2. 滚到底：操作条是一张完整卡片 ---------- */
await js(`(() => { const p = document.querySelector('.settings-pane'); p.scrollTop = p.scrollHeight; return p.scrollTop })()`)
await sleep(250)
const bottom = await js(`(() => {
  const pane = document.querySelector('.settings-pane')
  const a = document.querySelector('.settings-pane .oss-actions')
  const btn = [...a.querySelectorAll('button')].find(b => b.textContent.includes('测试连接'))
  const pr = pane.getBoundingClientRect(), ar = a.getBoundingClientRect(), br = btn.getBoundingClientRect()
  return {
    actionInside: ar.top >= pr.top - 1 && ar.bottom <= pr.bottom + 1,
    actionHeight: Math.round(ar.height),
    btnInside: br.top >= pr.top - 1 && br.bottom <= pr.bottom + 1,
    btnHeight: Math.round(br.height),
    hasBorder: getComputedStyle(a).borderTopWidth !== '0px',
    text: a.textContent.replace(/\\s+/g, ' ').trim().slice(0, 90)
  }
})()`)
check('滚到底后操作条完整落在可视区', bottom.actionInside, `高 ${bottom.actionHeight}px`)
check('测试连接按钮完整可见且触控高度足够', bottom.btnInside && bottom.btnHeight >= 36, `高 ${bottom.btnHeight}px`)
check('操作条有独立卡片边框', bottom.hasBorder)
check('操作条保留就近提示文案', bottom.text.includes('不需要先保存'))
await shot('oss-form-02-actions')

/* ---------- 3. 手机视口 ---------- */
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
await sleep(350)
const mobile = await js(`(() => {
  const pane = document.querySelector('.settings-pane')
  const a = document.querySelector('.settings-pane .oss-actions')
  return {
    actionPosition: getComputedStyle(a).position,
    noHScroll: pane.scrollWidth <= pane.clientWidth + 2,
    selectVisible: getComputedStyle(document.querySelector('.settings-nav-select')).display !== 'none',
    btnHeight: Math.round(a.querySelector('button').getBoundingClientRect().height)
  }
})()`)
check('手机端操作条同样不悬浮', mobile.actionPosition === 'static', mobile.actionPosition)
check('手机端设置内容无横向溢出', mobile.noHScroll)
check('手机端保留分组下拉', mobile.selectVisible)
check('手机端按钮触控高度 ≥44px', mobile.btnHeight >= 43.5, `${mobile.btnHeight}px`)
await shot('oss-form-03-phone')

const passed = results.filter(r => r.ok).length
console.log(`\n结果：${passed}/${results.length} 通过`)
ws.close()
chrome.kill()
if (passed !== results.length) process.exitCode = 1
