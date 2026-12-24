/**
 * 浏览方式改造验证：左侧菜单不再出现，右侧顶栏以三个图标常驻；
 * 覆盖桌面亮/暗主题、三种视图切换、非文件页隐藏、手机视口。
 * 运行：node scripts/shot-view-switch.mjs（需先启动服务，端口 5052）
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = 'http://localhost:5052'
const PORT = 9366
const OUT = path.resolve('shots')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-view-'))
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
const clickView = label => js(`(() => { const b = [...document.querySelectorAll('.view-switch button')].find(x => x.title === ${JSON.stringify(label)}); if (b) b.click(); return !!b })()`)
const clickNav = label => js(`(() => { const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes(${JSON.stringify(label)})); if (b) b.click(); return !!b })()`)

await send('Page.enable')
await send('Runtime.enable')
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `
    window.__cap = {};
    window.__filesCalls = 0;
    (function () {
      const orig = window.fetch;
      window.fetch = function (...args) {
        return orig.apply(this, args).then(res => {
          try {
            const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
            if (url.indexOf('/api/auth/captcha') >= 0 && res.ok) {
              res.clone().json().then(d => { if (d && d.devAnswer) window.__cap[d.id] = d.devAnswer; }).catch(() => {});
            }
            if (url.indexOf('/api/files') >= 0) window.__filesCalls = (window.__filesCalls || 0) + 1;
          } catch (e) {}
          return res;
        });
      };
    })();
  `
})

let passed = 0
const fails = []
const check = (ok, label, extra = '') => {
  console.log(`${ok ? '  ✓' : '  ✗'} ${label}${extra ? ' · ' + extra : ''}`)
  if (ok) passed++; else fails.push(label)
}

/* ---------- 登录 ---------- */
await viewport(1440, 900)
await send('Page.navigate', { url: BASE })
await sleep(1200)
await waitFor(`document.querySelector('.login-submit') || document.querySelector('.app-shell')`, '登录页就绪')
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
await sleep(500)

/* ---------- 1. 结构：左侧无、右侧有 ---------- */
const structure = await js(`(() => {
  const side = [...document.querySelectorAll('.sidebar-scroll .nav-item')].map(b => b.textContent.trim());
  const titles = [...document.querySelectorAll('.sidebar-scroll .nav-section-title')].map(t => t.textContent.trim());
  const group = document.querySelector('.topbar-actions .view-switch');
  const btns = group ? [...group.querySelectorAll('button')] : [];
  return {
    titles,
    sideViews: side.filter(t => /网格视图|列表视图|图片画廊/.test(t)),
    inTopbar: !!group,
    inActionbar: !!document.querySelector('.actionbar .segmented'),
    labels: btns.map(b => b.title),
    visible: btns.length ? btns.every(b => b.getBoundingClientRect().width > 0 && getComputedStyle(b).visibility !== 'hidden') : false,
    active: btns.filter(b => b.classList.contains('active')).length,
    topbarOverflow: (() => { const t = document.querySelector('.topbar'); return t.scrollWidth - t.clientWidth })()
  };
})()`)
check(structure.titles.join('|') === '存储空间|分享|管理', '侧栏分区不再含「浏览方式」', structure.titles.join(' / '))
check(structure.sideViews.length === 0, '侧栏无任何视图切换文字项')
check(structure.inTopbar, '视图切换组位于右侧顶栏')
check(!structure.inActionbar, '操作栏不再重复放置视图切换')
check(structure.labels.join('|') === '网格视图|列表视图|图片画廊', '三个图标齐全', structure.labels.join(' / '))
check(structure.visible, '三个图标均可见')
check(structure.active === 1, '有且仅有一个视图处于激活态')
check(structure.topbarOverflow <= 1, '桌面顶栏无横向溢出', `${structure.topbarOverflow}px`)
check(await js(`!!document.querySelector('.file-list') && !document.querySelector('.file-grid')`), '默认渲染列表视图')
check(await js(`document.querySelectorAll('.view-switch button')[1].classList.contains('active')`), '默认激活的是列表图标')
await shot('viewswitch-desktop-default')

/* ---------- 1b. 刷新目录快捷图标 ---------- */
const refreshBtn = await js(`(() => {
  const b = document.querySelector('.topbar-actions .refresh-btn');
  return b
    ? { exists: true, label: b.title, aria: b.getAttribute('aria-label'), visible: b.getBoundingClientRect().width > 0 }
    : { exists: false };
})()`)
check(refreshBtn.exists && refreshBtn.visible, '右侧顶栏有常驻刷新快捷图标')
check(refreshBtn.label === '刷新目录' && refreshBtn.aria === '刷新目录', '图标有明确文案与无障碍标签', refreshBtn.label)
const callsBefore = await js(`window.__filesCalls || 0`)
await js(`document.querySelector('.topbar-actions .refresh-btn').click()`)
await sleep(700)
const callsAfter = await js(`window.__filesCalls || 0`)
check(callsAfter > callsBefore, '点击图标会重新拉取目录', `${callsBefore} → ${callsAfter} 次请求`)

/* ---------- 2. 三个图标都能真正切换视图 ---------- */
await clickView('列表视图')
await sleep(500)
check(await js(`!!document.querySelector('.list-head')`), '点击列表图标 → 列表视图')
check(await js(`document.querySelectorAll('.view-switch button.active').length === 1 && document.querySelectorAll('.view-switch button')[1].classList.contains('active')`), '列表图标为激活态')
await shot('viewswitch-desktop-list')

await clickView('图片画廊')
await sleep(500)
check(await js(`!!document.querySelector('.gallery-grid')`), '点击画廊图标 → 图片画廊')
check(await js(`document.querySelectorAll('.view-switch button.active').length === 1 && document.querySelectorAll('.view-switch button')[2].classList.contains('active')`), '画廊图标为激活态')
await shot('viewswitch-desktop-gallery')

await clickView('网格视图')
await sleep(450)
check(await js(`!!document.querySelector('.file-grid') && !document.querySelector('.list-head')`), '点击网格图标 → 恢复网格视图')
check(await js(`document.querySelectorAll('.view-switch button')[0].classList.contains('active')`), '网格图标为激活态')

/* ---------- 3. 非文件页不显示 ---------- */
await clickNav('分享记录')
await sleep(500)
check(!(await js(`!!document.querySelector('.topbar-actions .view-switch')`)), '分享记录页隐藏视图图标')
await clickNav('登录日志')
await sleep(500)
check(!(await js(`!!document.querySelector('.topbar-actions .view-switch')`)), '登录日志页隐藏视图图标')
await clickNav('本地存储')
await sleep(500)
check(await js(`!!document.querySelector('.topbar-actions .view-switch')`), '返回文件页后图标恢复显示')

/* ---------- 4. 暗色主题 ---------- */
await js(`(() => { const b = [...document.querySelectorAll('.topbar .icon-btn')].find(x => /深色模式|浅色模式/.test(x.title)); if (b) b.click(); return true })()`)
await sleep(450)
const dark = await js(`(() => {
  const btns = [...document.querySelectorAll('.view-switch button')];
  const active = btns.find(b => b.classList.contains('active'));
  return {
    theme: document.documentElement.dataset.theme,
    count: btns.length,
    activeBg: active ? getComputedStyle(active).backgroundColor : '',
    activeColor: active ? getComputedStyle(active).color : ''
  };
})()`)
check(dark.theme === 'dark' && dark.count === 3, '暗色主题下三个图标仍在')
check(dark.activeBg !== 'rgba(0, 0, 0, 0)' && !!dark.activeColor, '暗色下激活态有可辨识配色', `${dark.activeBg} / ${dark.activeColor}`)
await shot('viewswitch-desktop-dark')
await js(`(() => { const b = [...document.querySelectorAll('.topbar .icon-btn')].find(x => /深色模式|浅色模式/.test(x.title)); if (b) b.click(); return true })()`)
await sleep(350)

/* ---------- 5. 手机视口 ---------- */
await viewport(390, 844, { mobile: true })
await sleep(600)
const mobile = await js(`(() => {
  const group = document.querySelector('.topbar-actions .view-switch');
  const btns = group ? [...group.querySelectorAll('button')] : [];
  return {
    exists: !!group,
    display: group ? getComputedStyle(group).display : 'none',
    count: btns.length,
    allVisible: btns.length === 3 && btns.every(b => b.getBoundingClientRect().width >= 24),
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    topbarOverflow: (() => { const t = document.querySelector('.topbar'); return t.scrollWidth - t.clientWidth })(),
    refreshVisible: (() => { const b = document.querySelector('.refresh-btn'); return !!b && getComputedStyle(b).display !== 'none' && b.getBoundingClientRect().width >= 24 })(),
    themeHidden: getComputedStyle(document.querySelector('.theme-btn')).display === 'none'
  };
})()`)
check(mobile.exists && mobile.display !== 'none', '手机顶栏仍显示视图切换组', mobile.display)
check(mobile.allVisible, '手机上三个图标均可点击', `${mobile.count} 个`)
check(mobile.overflow <= 0, '手机页面无横向溢出', `${mobile.overflow}px`)
check(mobile.topbarOverflow <= 1, '手机顶栏无横向溢出', `${mobile.topbarOverflow}px`)
check(mobile.refreshVisible && mobile.themeHidden, '手机端常驻刷新图标，主题收进更多操作')
await clickView('列表视图')
await sleep(500)
check(await js(`!!document.querySelector('.list-head')`), '手机端点击列表图标可切换视图')
await shot('viewswitch-phone')

const mobileCallsBefore = await js(`window.__filesCalls || 0`)
await js(`document.querySelector('.topbar-actions .refresh-btn').click()`)
await sleep(700)
check((await js(`window.__filesCalls || 0`)) > mobileCallsBefore, '手机端点击刷新图标同样生效')

/* 手机上被收起的主题切换，仍可在「更多操作」找到 */
await js(`(() => { const b = [...document.querySelectorAll('.topbar .icon-btn')].find(x => x.title === '更多操作'); if (b) b.click(); return true })()`)
await sleep(400)
const more = await js(`[...document.querySelectorAll('.more-menu .popover-item')].map(b => b.textContent.trim())`)
check(more.some(t => t.includes('刷新目录')) && more.some(t => /浅色模式|深色模式/.test(t)), '更多操作仍保留刷新与主题切换', more.join(' / '))
await js(`document.querySelector('.pop-scrim')?.click()`)

ws.close()
chrome.kill()
await fs.rm(profile, { recursive: true, force: true }).catch(() => {})

console.log(`\n结果：${passed} 项通过${fails.length ? `，${fails.length} 项失败` : '，全部通过'}`)
if (fails.length) { fails.forEach(f => console.log('  - ' + f)); process.exit(1) }
