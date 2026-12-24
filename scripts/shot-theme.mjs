/**
 * 字体 / 配色改版视觉回归
 * 运行：node scripts/shot-theme.mjs（需先启动服务，端口 5052）
 *
 * 覆盖：登录页、文件网格、列表、分享记录、登录日志、暗色主题、手机视口。
 * 断言：无残留渐变/光晕、字号来自统一阶梯、主色正确、无横向溢出。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = 'http://localhost:5052'
const PORT = 9358
const OUT = path.resolve('shots')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-theme-'))
await fs.mkdir(OUT, { recursive: true })

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--disable-extensions', '--window-size=1440,900', 'about:blank'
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
async function waitFor(expr, label, timeout = 25000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (await js(`!!(${expr})`)) return true
    await sleep(150)
  }
  throw new Error(`等待超时: ${label}`)
}
async function shot(name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' })
  await fs.writeFile(path.join(OUT, `${name}.png`), Buffer.from(data, 'base64'))
  console.log('  截图 →', `${name}.png`)
}
async function viewport(width, height, { mobile = false } = {}) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile })
  await send('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: mobile ? 5 : 1 })
}

const fails = []
const total = { n: 0 }
const check = (ok, label, extra = '') => {
  total.n++
  console.log(`${ok ? '  ✓' : '  ✗'} ${label}${extra ? ' · ' + extra : ''}`)
  if (!ok) fails.push(label)
}

/* ---------- 0. 静态检查：样式源码必须全部走令牌 ---------- */
const css = await fs.readFile(path.resolve('web/src/styles/main.css'), 'utf8')
check(!/font-size:\s*[0-9.]+px/.test(css), 'CSS 中无硬编码 font-size')
check(!/font-weight:\s*[0-9]{3}/.test(css), 'CSS 中无硬编码 font-weight')
const sizeVars = [...css.matchAll(/--fs-[a-z0-9-]+:\s*([0-9.]+)px/g)].map(m => m[1])
const allowed = ['11', '12', '13', '14', '16', '18', '22', '28']
check(sizeVars.every(v => allowed.includes(v)), '字号只使用 8 档阶梯', [...new Set(sizeVars)].sort((a, b) => a - b).join(' / '))
check(!/radial-gradient/.test(css), 'CSS 中无径向光晕')
const gradients = (css.match(/linear-gradient/g) || []).length
check(gradients === 4, `仅保留 ${gradients} 处功能性渐变`, '下拉箭头×2 / 骨架屏 / 图片说明遮罩')
check(css.includes('--primary: #1c4fa8'), '亮色主色为收敛后的皇家蓝')

await send('Page.enable')
await send('Runtime.enable')
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `
    window.__cap = {};
    (function () {
      const orig = window.fetch;
      window.fetch = function (...args) {
        return orig.apply(this, args).then(res => {
          try {
            const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
            if (url.indexOf('/api/auth/captcha') >= 0 && res.ok) {
              res.clone().json().then(d => { if (d && d.devAnswer) window.__cap[d.id] = d.devAnswer; }).catch(() => {});
            }
          } catch (e) {}
          return res;
        });
      };
    })();
  `
})

await viewport(1440, 900)
await send('Page.navigate', { url: BASE })
await sleep(1200)
await waitFor(`document.querySelector('.login-submit') || document.querySelector('.app-shell')`, '登录页就绪')

/* ---------- 1. 登录页 ---------- */
if (await js(`!!document.querySelector('.login-visual')`)) {
  const login = await js(`(() => {
    const g = s => getComputedStyle(document.querySelector(s));
    return {
      pageBg: g('.login-page').backgroundImage,
      visualBg: g('.login-visual').backgroundImage,
      logoBg: g('.brand-logo').backgroundImage,
      bar: getComputedStyle(document.querySelector('.login-visual'), '::before').height,
      titleSize: g('.login-visual h2').fontSize
    };
  })()`)
  check(login.pageBg === 'none', '登录页无背景光晕')
  check(login.visualBg === 'none', '登录主视觉为实色')
  check(login.logoBg === 'none', '品牌标识无渐变')
  check(login.bar === '3px', '主视觉仅保留 3px 品牌色条')
  check(login.titleSize === '28px', '登录主标题 28px')
  await shot('theme-login-light')
}

/* ---------- 2. 登录 ---------- */
if (!(await js(`!!document.querySelector('.app-shell')`))) {
  if (await js(`!!document.querySelector('#captcha')`)) {
    await waitFor(`Object.keys(window.__cap || {}).length > 0`, '验证码')
    const answer = await js(`(() => { const k = Object.keys(window.__cap); return window.__cap[k[k.length - 1]] })()`)
    await js(`(() => { const el = document.querySelector('#captcha'); el.value = ${JSON.stringify(answer)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  }
  await js(`(() => {
    const set = (sel, v) => { const el = document.querySelector(sel); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })) }
    set('#user', 'admin'); set('#pwd', 'admin123'); return true
  })()`)
  await sleep(150)
  await js(`document.querySelector('.login-submit').click()`)
  await waitFor(`document.querySelector('.app-shell')`, '登录完成')
}
await waitFor(`document.querySelectorAll('.sidebar-scroll .nav-item').length > 0`, '侧栏就绪')
await sleep(600)

/* ---------- 3. 亮色主界面：排版与实色 ---------- */
const light = await js(`(() => {
  const cs = s => { const el = document.querySelector(s); return el ? getComputedStyle(el) : null };
  const root = getComputedStyle(document.documentElement);
  const body = getComputedStyle(document.body);
  return {
    font: body.fontFamily,
    bodySize: body.fontSize,
    bodyLine: body.lineHeight,
    bodyBgImage: body.backgroundImage,
    sideBgImage: cs('.sidebar').backgroundImage,
    primaryBtnBgImage: cs('.btn-primary') ? cs('.btn-primary').backgroundImage : 'none',
    brandLogo: cs('.brand-logo').backgroundImage,
    brandColor: cs('.brand-logo').backgroundColor,
    quotaBg: cs('.quota-bar > i') ? cs('.quota-bar > i').backgroundImage : 'none',
    primary: root.getPropertyValue('--primary').trim(),
    text: root.getPropertyValue('--text').trim(),
    titleSize: cs('.content-title') ? cs('.content-title').fontSize : '',
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    barOverflow: (() => { const e = document.querySelector('.actionbar'); return e ? e.scrollWidth - e.clientWidth : 0 })()
  };
})()`)
check(light.font.includes('system-ui'), '全局字族以 system-ui 起头')
check(light.bodySize === '14px', '正文基准 14px', light.bodySize)
check(light.bodyLine === '22.4px', '正文行高 1.6', light.bodyLine)
check(light.bodyBgImage === 'none', '页面无背景光晕')
check(light.sideBgImage === 'none', '侧栏为实色')
check(light.primaryBtnBgImage === 'none', '主按钮为实色')
check(light.brandLogo === 'none', '侧栏品牌标识为实色')
check(light.brandColor === 'rgb(28, 79, 168)', '品牌色 = 皇家蓝 #1c4fa8', light.brandColor)
check(light.quotaBg === 'none', '配额条为单色')
check(light.primary === '#1c4fa8', '主色令牌正确', light.primary)
check(light.titleSize === '18px', '内容区标题 18px', light.titleSize)
check(light.overflow <= 0, '桌面无横向溢出', `差值 ${light.overflow}px`)
check(light.barOverflow <= 1, '工具栏无内容溢出', `差值 ${light.barOverflow}px`)
await shot('theme-files-light')

/* ---------- 4. 列表视图 ---------- */
await js(`(() => { const b=[...document.querySelectorAll(".view-switch button")].find(x => (x.title || "").includes("列表视图")); b.click(); return true })()`)
await sleep(700)
const list = await js(`(() => {
  const head = document.querySelector('.list-head'), row = document.querySelector('.file-list .file-item');
  return {
    exists: !!document.querySelector('.file-list'),
    aligned: head && row ? getComputedStyle(head).gridTemplateColumns === getComputedStyle(row).gridTemplateColumns : true,
    nameSize: row ? getComputedStyle(row.querySelector('.file-name')).fontSize : '',
    metaSize: row ? getComputedStyle(row.querySelector('.file-meta')).fontSize : ''
  };
})()`)
check(list.exists, '列表视图渲染正常')
check(list.aligned, '表头与数据行 Grid 列模板一致')
if (list.nameSize) check(list.nameSize === '14px', '列表文件名 14px', list.nameSize)
if (list.metaSize) check(list.metaSize === '13px', '列表辅助信息 13px', list.metaSize)
await shot('theme-list-light')

/* ---------- 5. 分享记录 ---------- */
await js(`(() => { const b=[...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x=>x.textContent.includes('分享记录')); b.click(); return true })()`)
await waitFor(`document.querySelector('.share-page')`, '分享记录页')
await sleep(600)
const shares = await js(`(() => {
  const p = document.querySelector('.share-page');
  return {
    rows: p.querySelectorAll('.share-tr:not(.share-th)').length,
    overflow: p.scrollWidth - p.clientWidth,
    pager: !!p.querySelector('.share-pager')
  };
})()`)
check(shares.overflow <= 1, '分享记录无横向溢出', `差值 ${shares.overflow}px`)
check(shares.rows === 10, '分享记录默认 10 条/页', `${shares.rows} 行`)
console.log(`  · 分享记录分页器 ${shares.pager ? '可见' : '隐藏'}`)
await shot('theme-shares-light')

/* ---------- 6. 登录日志 ---------- */
await js(`(() => { const b=[...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x=>x.textContent.includes('登录日志')); b.click(); return true })()`)
await waitFor(`document.querySelector('.log-page')`, '登录日志页')
await sleep(600)
const logs = await js(`(() => {
  const p = document.querySelector('.log-page');
  return {
    kpi: p.querySelector('.log-kpi-value') ? getComputedStyle(p.querySelector('.log-kpi-value')).fontSize : '',
    overflow: p.scrollWidth - p.clientWidth
  };
})()`)
check(logs.kpi === '22px', 'KPI 数字 22px', logs.kpi)
check(logs.overflow <= 1, '登录日志无横向溢出', `差值 ${logs.overflow}px`)
await shot('theme-logs-light')

/* ---------- 7. 暗色主题 ---------- */
await js(`document.querySelector('.mobile-tabbar .tab-item')?.click(); true`)
await sleep(400)
await js(`[...document.querySelectorAll('.topbar .icon-btn')].find(b => /浅色模式|深色模式/.test(b.title)).click(); true`)
await sleep(500)
const dark = await js(`(() => {
  const root = getComputedStyle(document.documentElement);
  return {
    theme: document.documentElement.dataset.theme,
    bg: root.getPropertyValue('--bg').trim(),
    primary: root.getPropertyValue('--primary').trim(),
    text: root.getPropertyValue('--text').trim(),
    bgImage: getComputedStyle(document.body).backgroundImage,
    sideBgImage: getComputedStyle(document.querySelector('.sidebar')).backgroundImage
  };
})()`)
check(dark.theme === 'dark', '主题切换生效')
check(dark.bg === '#0e131c', '暗色底为中性深灰蓝', dark.bg)
check(dark.primary === '#7aa5eb', '暗色主色提亮', dark.primary)
check(dark.text === '#eef2f7', '暗色正文为浅色')
check(dark.bgImage === 'none' && dark.sideBgImage === 'none', '暗色同样无光晕')
await shot('theme-files-dark')

/* ---------- 8. 手机视口 ---------- */
await js(`[...document.querySelectorAll('.topbar .icon-btn')].find(b => /浅色模式|深色模式/.test(b.title)).click(); true`)
await sleep(400)
await viewport(390, 844, { mobile: true })
await sleep(700)
const mobile = await js(`(() => {
  const bar = document.querySelector('.actionbar');
  const normal = getComputedStyle(bar).display;
  bar.classList.add('is-selection');
  const selecting = getComputedStyle(bar).display;
  bar.classList.remove('is-selection');
  return {
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    tabbar: !!document.querySelector('.mobile-tabbar'),
    normal, selecting,
    bodySize: getComputedStyle(document.body).fontSize,
    nameSize: (() => { const e = document.querySelector('.file-list .file-name'); return e ? getComputedStyle(e).fontSize : '' })(),
    metaSize: (() => { const e = document.querySelector('.file-list .file-meta'); return e ? getComputedStyle(e).fontSize : '' })(),
    tabSize: (() => { const e = document.querySelector('.tab-item'); return e ? getComputedStyle(e).fontSize : '' })()
  };
})()`)
check(mobile.overflow <= 0, '手机无横向溢出', `差值 ${mobile.overflow}px`)
check(mobile.tabbar, '手机底部导航存在')
check(mobile.normal === 'none' && mobile.selecting === 'flex', '手机批量操作栏按设计显隐', `常规 ${mobile.normal} / 选中 ${mobile.selecting}`)
check(mobile.bodySize === '14px', '手机正文仍为 14px')
check(mobile.nameSize === '14px', '手机列表文件名提升到 14px', mobile.nameSize)
check(mobile.metaSize === '12px', '手机列表辅助文字 12px', mobile.metaSize)
check(mobile.tabSize === '12px', '手机底部标签 12px', mobile.tabSize)
await shot('theme-files-mobile')

console.log(`\n结果：${total.n - fails.length}/${total.n} 项通过`)
if (fails.length) { console.log('失败项：\n  - ' + fails.join('\n  - ')); process.exitCode = 1 }
ws.close()
chrome.kill()
