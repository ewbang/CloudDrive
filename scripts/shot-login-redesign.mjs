/**
 * 登录页重设计视觉回归
 * 运行：node scripts/shot-login-redesign.mjs（需先启动服务，端口 5052）
 *
 * 目标：左侧品牌视觉区收敛为「品牌 + 主标语 + 一句承诺」三层，
 *       验证四种视口无溢出、层级正确、明暗双主题、功能契约完整。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = 'http://localhost:5052'
const PORT = 9361
const OUT = path.resolve('shots')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-login-'))
await fs.mkdir(OUT, { recursive: true })

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--disable-extensions', '--no-proxy-server', '--window-size=1440,900', 'about:blank'
], { stdio: 'ignore' })

async function waitDevtools() {
  for (let i = 0; i < 80; i++) {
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
async function viewport(width, height, { mobile = false } = {}) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile })
  await send('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: mobile ? 5 : 1 })
}
async function shot(name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  await fs.writeFile(path.join(OUT, `${name}.png`), Buffer.from(data, 'base64'))
  console.log('  截图 →', `${name}.png`)
}

const fails = []
let n = 0
const check = (ok, label, extra = '') => {
  n++
  console.log(`${ok ? '  ✓' : '  ✗'} ${label}${extra ? ' · ' + extra : ''}`)
  if (!ok) fails.push(label)
}

await send('Page.enable')
await send('Runtime.enable')

async function openLogin() {
  await send('Page.navigate', { url: BASE })
  for (let i = 0; i < 100; i++) {
    if (await js(`!!document.querySelector('.login-submit')`)) break
    await sleep(120)
  }
  await sleep(500)
}

/* ---------- 1. 桌面亮色 ---------- */
await viewport(1440, 900)
await openLogin()
const desk = await js(`(() => {
  const q = s => document.querySelector(s)
  const g = s => { const e = q(s); return e ? getComputedStyle(e) : null }
  const foot = q('.login-visual-foot')
  return {
    hasVisual: !!q('.login-visual'),
    hasMain: !!q('.login-visual-main h2'),
    title: q('.login-visual-main h2')?.textContent.replace(/\\s+/g, ''),
    titleSize: g('.login-visual-main h2')?.fontSize,
    // 旧繁琐结构必须彻底移除
    leftovers: ['.login-eyebrow','.login-preview','.lp-card','.login-features','.lp-float'].filter(s => q(s)).join(',') || '',
    footText: foot?.textContent.replace(/\\s+/g, '').trim(),
    footBorder: g('.login-visual-foot')?.borderTopWidth,
    // 功能契约
    fields: ['#user','#pwd','#captcha','.login-submit','.login-theme-btn'].filter(s => q(s)).length,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    visualBgImage: g('.login-visual')?.backgroundImage
  }
})()`)
check(desk.hasVisual && desk.hasMain, '桌面显示品牌视觉区与主标语')
check(desk.title === '你的文件，只在你自己的空间', '主标语为收敛后的短句', desk.title)
check(desk.titleSize === '28px', '主标语保持 28px 回归契约', desk.titleSize)
check(desk.leftovers === '', '旧繁琐结构已移除', desk.leftovers || '无残留')
check(desk.footText?.includes('一次买断'), '脚注保留一句承诺', desk.footText)
check(desk.footBorder === '1px', '脚注有细分隔线', desk.footBorder)
check(desk.fields === 5, '登录功能契约完整（用户/密码/验证码/提交/主题）', `${desk.fields}/5`)
check(desk.overflow <= 0, '桌面无横向溢出', `${desk.overflow}px`)
check(desk.visualBgImage === 'none', '主视觉为实色无渐变')
await shot('login-redesign-light')

/* ---------- 2. 桌面暗色 ---------- */
await js(`(() => { const b = document.querySelector('.login-theme-btn'); if (b) b.click(); return true })()`)
await sleep(400)
const dark = await js(`(() => ({
  theme: document.documentElement.getAttribute('data-theme'),
  visualBg: getComputedStyle(document.querySelector('.login-visual')).backgroundColor,
  titleColor: getComputedStyle(document.querySelector('.login-visual-main h2')).color
}))()`)
check(dark.theme === 'dark', '可切换暗色主题', dark.theme)
check(dark.titleColor === 'rgb(255, 255, 255)', '暗色下主标语仍为高对比白字', dark.titleColor)
await shot('login-redesign-dark')

/* ---------- 3. 平板 ---------- */
await js(`(() => { const b = document.querySelector('.login-theme-btn'); if (b) b.click(); return true })()`)
await viewport(820, 1180)
await openLogin()
const tab = await js(`(() => ({
  hasVisual: !!document.querySelector('.login-visual'),
  overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
}))()`)
check(tab.hasVisual, '平板宽度仍显示品牌视觉区')
check(tab.overflow <= 0, '平板无横向溢出', `${tab.overflow}px`)
await shot('login-redesign-tablet')

/* ---------- 4. 手机 ---------- */
await viewport(390, 844, { mobile: true })
await openLogin()
const mob = await js(`(() => ({
  visualHidden: !document.querySelector('.login-visual') || getComputedStyle(document.querySelector('.login-visual')).display === 'none',
  mobileBrand: getComputedStyle(document.querySelector('.login-pane .brand')).display,
  fields: ['#user','#pwd','#captcha','.login-submit'].filter(s => document.querySelector(s)).length,
  overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
}))()`)
check(mob.visualHidden, '手机端隐藏左侧视觉区')
check(mob.mobileBrand === 'flex', '手机端显示内联品牌')
check(mob.fields === 4, '手机端表单字段完整', `${mob.fields}/4`)
check(mob.overflow <= 0, '手机无横向溢出', `${mob.overflow}px`)
await shot('login-redesign-mobile')

console.log(`\n结果：${n - fails.length}/${n} 通过`)
if (fails.length) { console.log('失败：', fails.join(' / ')); process.exitCode = 1 }

ws.close()
chrome.kill()
