/**
 * 选中态验证：批量操作已从「底部浮坞」移到「顶部工具栏」，页面不再出现浮动遮挡条。
 * 运行：node scripts/shot-selection.mjs（需先启动服务，端口 5052）
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = 'http://localhost:5052'
const PORT = 9347
const OUT = path.resolve('shots')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-sel-'))
await fs.mkdir(OUT, { recursive: true })

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--disable-extensions', '--window-size=1440,900', 'about:blank'
], { stdio: 'ignore' })

async function waitDevtools() {
  for (let i = 0; i < 60; i++) {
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
async function waitFor(expr, label, timeout = 20000) {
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
  console.log('  截图 →', path.basename(file))
}
async function viewport(width, height, { mobile = false } = {}) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile })
  await send('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: mobile ? 5 : 1 })
}

await send('Page.enable')
await send('Runtime.enable')
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `
    window.__cap = {}; window.__errs = [];
    window.addEventListener('error', e => window.__errs.push('error: ' + (e.message || '')));
    window.addEventListener('unhandledrejection', e => window.__errs.push('reject: ' + (e.reason && e.reason.message || '')));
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

async function login() {
  await waitFor(`document.querySelector('.login-submit') || document.querySelector('.app-shell')`, '登录页就绪', 25000)
  if (await js(`!!document.querySelector('.app-shell')`)) return
  if (await js(`!!document.querySelector('#captcha')`)) {
    await waitFor(`Object.keys(window.__cap || {}).length > 0`, '验证码', 20000)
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

const fails = []
const check = (ok, label, extra = '') => {
  console.log(`${ok ? '  ✓' : '  ✗'} ${label}${extra ? ' · ' + extra : ''}`)
  if (!ok) fails.push(label)
}

await viewport(1440, 900)
await send('Page.navigate', { url: BASE })
await sleep(1200)
await login()
await waitFor(`document.querySelectorAll('.file-item').length > 0 || document.querySelector('.empty-state')`, '文件列表就绪', 25000)
await sleep(600)

/* ---------- 1. 选中 1 项：底部无浮坞，顶部切换为批量条 ---------- */
const picked = await js(`(() => {
  const chk = document.querySelector('.file-check');
  if (!chk) return false;
  chk.click();
  return true;
})()`)
check(picked, '存在可选中的文件项')
await sleep(500)

const state1 = await js(`(() => {
  const bar = document.querySelector('.selection-bar');
  const ab = document.querySelector('.actionbar');
  const sel = document.querySelector('.actionbar.is-selection');
  return {
    dockCount: document.querySelectorAll('.selection-bar').length,
    dockVisible: !!bar,
    barVisible: !!sel,
    barRect: sel ? sel.getBoundingClientRect().toJSON() : null,
    contentTop: document.querySelector('.content-scroll')?.getBoundingClientRect().top,
    label: sel ? sel.querySelector('.selection-label')?.textContent.replace(/\\s+/g, ' ').trim() : '',
    actions: sel ? [...sel.querySelectorAll('.sel-btn')].map(b => b.textContent.trim()) : [],
    viewportH: window.innerHeight
  };
})()`)

check(state1.dockCount === 0, '底部浮动操作坞已移除', `selection-bar 数量 ${state1.dockCount}`)
check(state1.barVisible, '顶部工具栏进入选中态')
check(/已选\s*1\s*项/.test(state1.label), '显示已选数量', state1.label)
check(state1.actions.length >= 10, '批量操作按钮齐全', `${state1.actions.length} 项: ${state1.actions.join('/')}`)
check(state1.barRect && state1.barRect.bottom <= 130, '工具栏位于页面顶部', `bottom=${Math.round(state1.barRect?.bottom ?? -1)}px`)
check(state1.barRect && state1.barRect.height <= 70, '工具栏高度与常态一致', `h=${Math.round(state1.barRect?.height ?? -1)}px`)

// 底部区域不再有浮层遮挡（检查底部 120px 内没有 fixed 定位的操作条）
const overlap = await js(`(() => {
  const nodes = [...document.querySelectorAll('body *')].filter(el => {
    const s = getComputedStyle(el);
    if (s.position !== 'fixed' && s.position !== 'sticky') return false;
    if (s.display === 'none' || s.visibility === 'hidden' || +s.opacity === 0) return false;
    const r = el.getBoundingClientRect();
    if (r.height < 20 || r.width < 120) return false;
    return r.bottom > window.innerHeight - 120 && r.top > window.innerHeight * 0.55;
  });
  return nodes.map(el => el.className.toString());
})()`)
check(overlap.length === 0, '底部无悬浮操作条遮挡内容', overlap.join(',') || '无')

await shot('selection-desktop-grid')

/* ---------- 2. 多选（3 项）状态 ---------- */
await js(`(() => { const cs = document.querySelectorAll('.file-check'); for (let i = 1; i < Math.min(3, cs.length); i++) cs[i].click(); return true })()`)
await sleep(400)
const state2 = await js(`(() => {
  const sel = document.querySelector('.actionbar.is-selection');
  const scroll = document.querySelector('.actionbar-scroll');
  return {
    label: sel?.querySelector('.selection-label')?.textContent.replace(/\\s+/g, ' ').trim(),
    disabled: [...sel.querySelectorAll('.sel-btn')].filter(b => b.disabled).map(b => b.textContent.trim()),
    overflowX: scroll ? scroll.scrollWidth - scroll.clientWidth : -1
  };
})()`)
check(/已选\s*3\s*项/.test(state2.label || ''), '多选数量正确', state2.label)
await shot('selection-desktop-multi')

/* ---------- 3. 取消选择后恢复常态工具栏 ---------- */
await js(`(() => { const b = document.querySelector('.selection-exit'); if (b) b.click(); return true })()`)
await sleep(400)
const back = await js(`(() => {
  const ab = document.querySelector('.actionbar');
  return {
    isSel: !!document.querySelector('.actionbar.is-selection'),
    hasCreate: !!ab?.querySelector('.btn-primary'),
    hasView: !!document.querySelector('.topbar-actions .view-switch')
  };
})()`)
check(!back.isSel && back.hasCreate && back.hasView, '取消选择后恢复新建按钮与顶栏视图图标')

/* ---------- 4. 列表视图下的选中态 ---------- */
await js(`(() => { document.querySelector('.segmented button:nth-child(2)')?.click(); return true })()`)
await sleep(500)
await js(`(() => { document.querySelector('.file-check')?.click(); return true })()`)
await sleep(400)
const listState = await js(`(() => {
  const sel = document.querySelector('.actionbar.is-selection');
  const head = document.querySelector('.list-head');
  return {
    barVisible: !!sel,
    dock: document.querySelectorAll('.selection-bar').length,
    headTop: head ? Math.round(head.getBoundingClientRect().top) : null
  };
})()`)
check(listState.barVisible && listState.dock === 0, '列表视图同样不出现浮坞')
await shot('selection-desktop-list')

/* ---------- 5. 手机端：选中态工具栏可见且不溢出 ---------- */
await js(`(() => { document.querySelector('.selection-exit')?.click(); return true })()`)
await sleep(300)
await viewport(390, 844, { mobile: true })
await sleep(700)
await js(`(() => { document.querySelector('.file-check')?.click(); return true })()`)
await sleep(500)
const mobile = await js(`(() => {
  const sel = document.querySelector('.actionbar.is-selection');
  const scroll = document.querySelector('.actionbar-scroll');
  return {
    visible: !!sel,
    dock: document.querySelectorAll('.selection-bar').length,
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    scrollable: scroll ? scroll.scrollWidth > scroll.clientWidth : false,
    rect: sel ? sel.getBoundingClientRect().toJSON() : null
  };
})()`)
check(mobile.visible, '手机端选中后出现批量工具栏')
check(mobile.dock === 0, '手机端无浮动坞')
check(mobile.docOverflow <= 0, '手机端无横向溢出', `overflow=${mobile.docOverflow}px`)
await shot('selection-phone')

await viewport(820, 1180)
await sleep(600)
const tablet = await js(`(() => {
  const sel = document.querySelector('.actionbar.is-selection');
  const scroll = document.querySelector('.actionbar-scroll');
  return {
    visible: !!sel,
    overflow: scroll ? scroll.scrollWidth - scroll.clientWidth : -1,
    lastVisible: (() => {
      const btns = [...(scroll?.querySelectorAll('.sel-btn') || [])];
      const b = btns[btns.length - 1];
      if (!b || !scroll) return false;
      return b.getBoundingClientRect().right <= scroll.getBoundingClientRect().right + 1;
    })()
  };
})()`)
check(tablet.visible, '平板端选中态工具栏可见')
check(tablet.overflow <= 0, '平板端无需横向滚动即可看到全部操作', `overflow=${tablet.overflow}px`)
await shot('selection-tablet')

/* ---------- 6. 分享记录页：批量条内联，不再浮动 ---------- */
await viewport(1440, 900)
await sleep(400)
// 页面内登录态用的是内存 Bearer token，这里在 Node 侧独立登录后造数据 / 收尾清理
const cap = await (await fetch(`${BASE}/api/auth/captcha`)).json()
const lg = await (await fetch(`${BASE}/api/auth/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'admin', password: 'admin123', captchaId: cap.id, captchaCode: cap.devAnswer })
})).json()
const hdrs = { 'Content-Type': 'application/json', Authorization: `Bearer ${lg.accessToken}` }
const listRes = await (await fetch(`${BASE}/api/files?path=/&showHidden=0`, { headers: hdrs })).json()
const files = (listRes.entries || []).filter(e => !e.isDir).slice(0, 2)
const ids = []
for (const f of files) {
  const res = await fetch(`${BASE}/api/shares`, {
    method: 'POST', headers: hdrs,
    body: JSON.stringify({ path: f.path, code: 'ab12', expireMode: 'days', expireDays: 7 })
  })
  if (res.ok) ids.push((await res.json()).id)
}
check(ids.length >= 2, '准备分享记录数据', `${ids.length} 条`)

await js(`(() => {
  const b = [...document.querySelectorAll('.nav-item')].find(x => x.textContent.includes('分享记录'));
  if (b) b.click();
  return !!b;
})()`)
await waitFor(`document.querySelectorAll('.share-tr:not(.share-th)').length >= 2`, '分享记录渲染', 15000)
await sleep(400)
await js(`(() => {
  const cb = document.querySelectorAll('.share-tr:not(.share-th) .share-check input');
  if (cb[0]) cb[0].click();
  if (cb[1]) cb[1].click();
  return true;
})()`)
await sleep(400)
const shareBulk = await js(`(() => {
  const bar = document.querySelector('.share-bulkbar');
  const table = document.querySelector('.share-table');
  return {
    dock: document.querySelectorAll('.selection-bar').length,
    bar: !!bar,
    label: bar ? bar.querySelector('.selection-label').textContent.replace(/\\s+/g, ' ').trim() : '',
    pos: bar ? getComputedStyle(bar).position : '',
    above: bar && table ? bar.getBoundingClientRect().bottom <= table.getBoundingClientRect().top + 2 : false
  };
})()`)
check(shareBulk.dock === 0, '分享页无浮动批量条')
check(shareBulk.bar && shareBulk.pos !== 'fixed', '分享页批量操作改为内联', shareBulk.pos)
check(/已选\s*2\s*条/.test(shareBulk.label), '分享页批量数量正确', shareBulk.label)
check(shareBulk.above, '批量条位于表格上方，不遮挡记录')
await shot('selection-share-records')

for (const id of ids) {
  await fetch(`${BASE}/api/shares/${id}`, { method: 'DELETE', headers: hdrs }).catch(() => {})
}
console.log('  已清理测试分享', ids.length, '条')

const errs = await js(`window.__errs`)
check(!errs || errs.length === 0, '控制台无异常', (errs || []).join(' | '))

console.log(`\n${fails.length ? '✗ 失败 ' + fails.length + ' 项' : '✓ 全部通过'}`)
ws.close()
chrome.kill()
await fs.rm(profile, { recursive: true, force: true }).catch(() => {})
process.exit(fails.length ? 1 : 0)
