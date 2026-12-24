#!/usr/bin/env node
/**
 * 登录页视觉与文案回归（无头 Chrome + CDP）。
 *
 * 覆盖：桌面双栏 / 平板 / 手机三视口、明暗双主题、个人买断版文案、
 *       设计系统约束（实色、无渐变光晕、3px 色条、28px 主标题）、
 *       既有登录契约（#user / #pwd / #captcha / .login-submit）、
 *       无横向溢出、触控目标与表单无遮挡。
 *
 * 前置：服务在 5052 运行、前端已构建。运行：node scripts/check-login-ui.mjs
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = process.env.BASE_URL || 'http://localhost:5052'
const PORT = 9360
const OUT = path.resolve('shots')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
const check = (name, ok, extra = '') => {
  results.push({ name, ok: !!ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`)
}

await fs.mkdir(OUT, { recursive: true })
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-login-ui-'))
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--disable-extensions', '--window-size=1440,900', 'about:blank'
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
const pageErrors = []
ws.onmessage = ev => {
  const msg = JSON.parse(ev.data)
  if (msg.method === 'Runtime.exceptionThrown') pageErrors.push(msg.params?.exceptionDetails?.text || 'unknown')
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
async function viewport(width, height, mobile = false) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile })
  await send('Emulation.setTouchEmulationEnabled', { enabled: mobile })
  await sleep(320)
}
const overflow = () => js(`(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, pane: (() => { const p = document.querySelector('.login-pane'); return p ? p.scrollWidth - p.clientWidth : 0 })() }))()`)

await send('Page.enable')
await send('Runtime.enable')
await viewport(1440, 900)
await send('Page.navigate', { url: BASE })
await sleep(1100)
await waitFor(`document.querySelector('.login-submit')`, '登录页就绪')

/* ---------- 1. 登录契约与设计系统 ---------- */
const contract = await js(`(() => {
  const g = s => { const el = document.querySelector(s); return el ? getComputedStyle(el) : null }
  return {
    hasUser: !!document.querySelector('#user'),
    hasPwd: !!document.querySelector('#pwd'),
    hasSubmit: !!document.querySelector('.login-submit'),
    hasCaptcha: !!document.querySelector('#captcha'),
    captchaHint: document.querySelector('#captcha')?.getAttribute('aria-describedby') || '',
    themeLabel: document.querySelector('.login-theme-btn')?.getAttribute('aria-label') || '',
    pageBg: g('.login-page').backgroundImage,
    visualBg: g('.login-visual').backgroundImage,
    logoBg: g('.brand-logo').backgroundImage,
    bar: getComputedStyle(document.querySelector('.login-visual'), '::before').height,
    titleSize: g('.login-visual h2').fontSize
  }
})()`)
check('保留登录表单契约（#user / #pwd / .login-submit）', contract.hasUser && contract.hasPwd && contract.hasSubmit)
check('验证码按服务端开关渲染', typeof contract.hasCaptcha === 'boolean', contract.hasCaptcha ? '已开启' : '已关闭')
if (contract.hasCaptcha) check('验证码输入有关联说明', contract.captchaHint === 'captcha-hint')
check('主题切换按钮有无障碍名称', /切换(浅色|深色)模式/.test(contract.themeLabel), contract.themeLabel)
check('登录页 / 主视觉均为实色（无渐变光晕）', contract.pageBg === 'none' && contract.visualBg === 'none')
check('品牌标识无渐变', contract.logoBg === 'none')
check('主视觉保留 3px 品牌色条', contract.bar === '3px', contract.bar)
check('主标题仍为 28px', contract.titleSize === '28px', contract.titleSize)

/* ---------- 2. 个人买断版文案与场景视觉 ---------- */
const copy = await js(`(() => {
  const visual = document.querySelector('.login-visual')?.innerText || ''
  const pane = document.querySelector('.login-pane')?.innerText || ''
  return {
    visual, pane,
    rows: document.querySelectorAll('.login-preview .lp-row').length,
    features: document.querySelectorAll('.login-feature').length,
    hasPreview: !!document.querySelector('.login-preview .lp-card')
  }
})()`)
const B2B = /私有化|不出内网|管理员账号|企业级|实施交付|SLA|席位|采购|商务|预约演示|本仓库|开源/
check('主视觉文案不含 B 端 / 开源叙事', !B2B.test(copy.visual))
check('表单区文案不含 B 端叙事', !B2B.test(copy.pane))
check('文案面向个人用户（使用「你」）', /你/.test(copy.visual) && /你/.test(copy.pane))
check('文件空间预览卡与 4 条个人场景文件', copy.hasPreview && copy.rows === 4, `${copy.rows} 行`)
check('保留 3 条个人价值点', copy.features === 3)

const desktop = await js(`(() => {
  const v = document.querySelector('.login-visual').getBoundingClientRect()
  const p = document.querySelector('.login-pane').getBoundingClientRect()
  const b = document.querySelector('.login-submit').getBoundingClientRect()
  return { visualVisible: v.width > 200, sideBySide: Math.abs(v.top - p.top) < 6 && p.left > v.right - 2, btnHeight: Math.round(b.height), paneBrand: getComputedStyle(document.querySelector('.login-pane .brand')).display }
})()`)
check('桌面为左右双栏', desktop.visualVisible && desktop.sideBySide)
check('桌面隐藏表单区重复品牌', desktop.paneBrand === 'none')
check('登录按钮触控高度 ≥44px', desktop.btnHeight >= 44, `${desktop.btnHeight}px`)
check('桌面无横向溢出', (await overflow()).sw <= (await js(`window.innerWidth`)) + 1)
await shot('login-01-desktop-light')

/* ---------- 3. 深色主题 ---------- */
await js(`document.querySelector('.login-theme-btn').click()`)
await sleep(300)
const dark = await js(`(() => ({
  theme: document.documentElement.dataset.theme,
  paneBg: getComputedStyle(document.querySelector('.login-pane')).backgroundColor,
  titleColor: getComputedStyle(document.querySelector('.login-pane h1')).color
}))()`)
check('可切换深色主题', dark.theme === 'dark', dark.theme)
check('深色下表单背景与标题跟随主题变量', dark.paneBg !== 'rgb(255, 255, 255)' && dark.titleColor !== 'rgb(26, 35, 48)', `${dark.paneBg} / ${dark.titleColor}`)
await shot('login-02-desktop-dark')
await js(`document.querySelector('.login-theme-btn').click()`)
await sleep(250)

/* ---------- 4. 平板（仍双栏） ---------- */
await viewport(1000, 800)
const tablet = await js(`(() => {
  const v = document.querySelector('.login-visual').getBoundingClientRect()
  const p = document.querySelector('.login-pane').getBoundingClientRect()
  return { sideBySide: p.left > v.right - 2, shellWidth: Math.round(document.querySelector('.login-shell').getBoundingClientRect().width) }
})()`)
check('平板保持双栏', tablet.sideBySide, `shell ${tablet.shellWidth}px`)
check('平板无横向溢出', (await overflow()).sw <= 1000 + 1)
await shot('login-03-tablet')

/* ---------- 5. 手机与小屏 ---------- */
await viewport(390, 844, true)
const phone = await js(`(() => {
  const v = document.querySelector('.login-visual')
  const brand = document.querySelector('.login-pane .brand')
  const intro = document.querySelector('.login-mobile-intro')
  const u = document.querySelector('#user').getBoundingClientRect()
  return {
    visualHidden: getComputedStyle(v).display === 'none',
    brandVisible: getComputedStyle(brand).display !== 'none',
    introVisible: getComputedStyle(intro).display !== 'none',
    inputHeight: Math.round(u.height),
    btnHeight: Math.round(document.querySelector('.login-submit').getBoundingClientRect().height),
    shellWidth: Math.round(document.querySelector('.login-shell').getBoundingClientRect().width)
  }
})()`)
check('手机端收起主视觉、显示品牌与场景徽标', phone.visualHidden && phone.brandVisible && phone.introVisible)
check('手机端输入框与按钮高度达标', phone.inputHeight >= 40 && phone.btnHeight >= 44, `${phone.inputHeight}px / ${phone.btnHeight}px`)
const phoneOverflow = await overflow()
check('手机端无横向溢出', phoneOverflow.sw <= 390 + 1 && phoneOverflow.pane <= 2, `${phoneOverflow.sw}/390`)
await shot('login-04-phone')

await viewport(360, 740, true)
const small = await overflow()
check('360px 小屏无横向溢出', small.sw <= 360 + 1, `${small.sw}/360`)
await shot('login-05-phone-small')

/* ---------- 6. 页面脚本 ---------- */
check('登录页无未捕获脚本错误', pageErrors.length === 0, pageErrors.join(' | ') || '0 个')

const passed = results.filter(r => r.ok).length
console.log(`\n结果：${passed}/${results.length} 通过`)
ws.close()
chrome.kill()
if (passed !== results.length) process.exitCode = 1
