/**
 * 侧栏精简验证：左侧菜单不再有「显示隐藏文件」「深色/浅色模式」，
 * 但顶栏与「更多操作」弹层里仍可切换（功能不丢）。
 * 运行：node scripts/shot-sidebar.mjs（需先启动服务，端口 5052）
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = 'http://localhost:5052'
const PORT = 9351
const OUT = path.resolve('shots')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-side-'))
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

const fails = []
const check = (ok, label, extra = '') => {
  console.log(`${ok ? '  ✓' : '  ✗'} ${label}${extra ? ' · ' + extra : ''}`)
  if (!ok) fails.push(label)
}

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

/* ---------- 1. 侧栏不再有这两项 ---------- */
const sidebar = await js(`(() => {
  const items = [...document.querySelectorAll('.sidebar-scroll .nav-item')].map(b => b.textContent.trim());
  const titles = [...document.querySelectorAll('.sidebar-scroll .nav-section-title')].map(t => t.textContent.trim());
  return {
    items, titles,
    hasHidden: items.some(t => t.includes('隐藏文件')),
    hasTheme: items.some(t => /浅色模式|深色模式|切换主题/.test(t)),
    sections: titles.length
  };
})()`)
check(!sidebar.hasHidden, '侧栏无「显示隐藏文件」')
check(!sidebar.hasTheme, '侧栏无深浅模式切换')
check(sidebar.titles.join('|') === '存储空间|分享|管理', '侧栏分区精简为存储空间/分享/管理', sidebar.titles.join(' / '))
check(!sidebar.items.some(t => /网格视图|列表视图|图片画廊/.test(t)) && sidebar.items.includes('登录日志'), '侧栏不再显示浏览方式，其它入口未受影响', sidebar.items.join(' / '))

/* ---------- 2. 顶栏入口仍在 ---------- */
const topbar = await js(`(() => {
  const top = [...document.querySelectorAll('.topbar .icon-btn')];
  const bar = [...document.querySelectorAll('.actionbar .icon-btn')];
  return {
    theme: top.some(b => /浅色模式|深色模式/.test(b.title)),
    hidden: bar.some(b => /隐藏文件/.test(b.title))
  };
})()`)
check(topbar.theme, '顶栏仍有主题切换按钮')
check(topbar.hidden, '顶栏仍有隐藏文件按钮')

/* ---------- 2b. 浏览方式只以图标形式出现在右侧顶栏 ---------- */
const viewSwitch = await js(`(() => {
  const group = document.querySelector('.topbar-actions .view-switch');
  const btns = group ? [...group.querySelectorAll('button')] : [];
  return {
    inTopbar: !!group,
    inSidebar: [...document.querySelectorAll('.sidebar-scroll .nav-item')].some(b => /网格视图|列表视图|图片画廊/.test(b.textContent)),
    labels: btns.map(b => b.title),
    active: btns.filter(b => b.classList.contains('active')).length
  };
})()`)
check(viewSwitch.inTopbar && !viewSwitch.inSidebar, '浏览方式只在右侧顶栏展示')
check(viewSwitch.labels.join('|') === '网格视图|列表视图|图片画廊', '三个视图图标齐全', viewSwitch.labels.join(' / '))
check(viewSwitch.active === 1, '有且仅有一个视图处于激活态')

/* ---------- 3. 顶栏切换仍生效 ---------- */
const before = await js(`document.documentElement.dataset.theme`)
await js(`[...document.querySelectorAll('.topbar .icon-btn')].find(b => /浅色模式|深色模式/.test(b.title)).click(); true`)
await sleep(400)
const after = await js(`document.documentElement.dataset.theme`)
check(before !== after, '点击顶栏按钮可切换主题', `${before} → ${after}`)
// 还原主题，截图统一用浅色
await js(`[...document.querySelectorAll('.topbar .icon-btn')].find(b => /浅色模式|深色模式/.test(b.title)).click(); true`)
await sleep(500)
await shot('sidebar-removed-desktop')

const hiddenBefore = await js(`document.querySelector('.actionbar .icon-btn[title*="隐藏文件"]')?.classList.contains('active')`)
await js(`document.querySelector('.actionbar .icon-btn[title*="隐藏文件"]').click(); true`)
await sleep(500)
const hiddenAfter = await js(`document.querySelector('.actionbar .icon-btn[title*="隐藏文件"]')?.classList.contains('active')`)
check(!!hiddenBefore !== !!hiddenAfter, '隐藏文件开关仍可切换', `${!!hiddenBefore} → ${!!hiddenAfter}`)
// 关掉隐藏文件，恢复默认视图
await js(`document.querySelector('.actionbar .icon-btn[title*="隐藏文件"]').click(); true`)
await sleep(400)

/* ---------- 4. 更多操作弹层仍有这两项 ---------- */
const moreMenu = await js(`(() => {
  const btn = [...document.querySelectorAll('.topbar .icon-btn')].find(b => b.title === '更多操作');
  if (!btn) return { open: false };
  btn.click();
  return { open: true };
})()`)
await sleep(400)
if (moreMenu.open) {
  const items = await js(`[...document.querySelectorAll('.more-menu .popover-item')].map(b => b.textContent.trim())`)
  check(items.some(t => t.includes('隐藏文件')) && items.some(t => /浅色模式|深色模式/.test(t)), '更多操作弹层保留两项')
  await shot('sidebar-removed-more')
  await js(`document.querySelector('.pop-scrim')?.click(); true`)
  await sleep(300)
} else {
  check(false, '找到「更多操作」按钮')
}

/* ---------- 5. 手机端：侧栏抽屉与底部导航 ---------- */
await viewport(390, 844, { mobile: true })
await sleep(500)
await js(`(() => { const b = [...document.querySelectorAll('.mobile-tabbar .tab-item')].find(x => x.textContent.includes('菜单')); b.click(); return true })()`)
await sleep(600)
const drawer = await js(`(() => {
  const items = [...document.querySelectorAll('.sidebar-scroll .nav-item')].map(b => b.textContent.trim());
  const side = document.querySelector('.sidebar');
  return { items, open: side.classList.contains('open'), hasHidden: items.some(t => t.includes('隐藏文件')), hasTheme: items.some(t => /浅色模式|深色模式/.test(t)) };
})()`)
check(drawer.open, '手机端侧栏抽屉可打开')
check(!drawer.hasHidden && !drawer.hasTheme, '手机端侧栏同样无这两项')
const overflow = await js(`document.documentElement.scrollWidth - document.documentElement.clientWidth`)
check(overflow <= 0, '手机端无横向溢出', `${overflow}px`)
await shot('sidebar-removed-phone')

ws.close()
chrome.kill()
await fs.rm(profile, { recursive: true, force: true }).catch(() => {})

console.log(`\n结果：${fails.length ? `${fails.length} 项失败` : '全部通过'}`)
if (fails.length) { fails.forEach(f => console.log('  - ' + f)); process.exit(1) }
