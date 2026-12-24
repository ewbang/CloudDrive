/**
 * 分享记录分页验证：造 23 条记录，检查页码、翻页、全选作用域、筛选/排序回到第一页、手机端排版。
 * 运行：BASE_URL=http://127.0.0.1:5303 node scripts/shot-share-pager.mjs
 * 建议跑在隔离实例上（共享 data 目录，但数据库独立，测完删 db 即可）。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = process.env.BASE_URL || 'http://localhost:5052'
const PORT = 9351
const OUT = path.resolve('shots')
const MAKING = 23

const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-pager-'))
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

/* ---------------- Node 侧接口封装（访问令牌只在页面内存里，脚本自己登录） ---------------- */
let token = ''
async function api(pathname, opts = {}) {
  const res = await fetch(BASE + pathname, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(opts.headers || {}) }
  })
  const text = await res.text()
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = text }
  return { status: res.status, data }
}
async function loginApi() {
  const cap = await api('/api/auth/captcha')
  const body = { username: 'admin', password: 'admin123' }
  if (cap.data?.required && cap.data?.devAnswer) { body.captchaId = cap.data.id; body.captchaCode = cap.data.devAnswer }
  const r = await api('/api/auth/login', { method: 'POST', body: JSON.stringify(body) })
  if (!r.data?.accessToken) throw new Error('接口登录失败：' + JSON.stringify(r.data).slice(0, 200))
  token = r.data.accessToken
}
await loginApi()

/* ---------------- 准备数据：23 条分享 ---------------- */
await viewport(1440, 900)
await send('Page.navigate', { url: BASE })
await sleep(1200)
await login()
await waitFor(`document.querySelectorAll('.file-item').length > 0 || document.querySelector('.empty-state')`, '文件列表就绪', 25000)
await sleep(400)

const fileList = await api('/api/files?path=/&showHidden=1')
const files = (fileList.data?.entries || []).filter(e => !e.isDir).slice(0, 6)
if (!files.length) { console.error('根目录没有文件，无法造分享'); process.exit(1) }

/* 重复运行时先清掉上一轮遗留的测试记录（提取码统一为 p000 形式，便于识别） */
const stale = await api('/api/shares?pageSize=200')
let staleRemoved = 0
for (const it of stale.data?.items || []) {
  if (/^p\d{3}$/.test(it.code || '')) {
    if ((await api('/api/shares/' + encodeURIComponent(it.id), { method: 'DELETE' })).status === 200) staleRemoved++
  }
}
if (staleRemoved) console.log(`  清理上一轮遗留测试分享 ${staleRemoved} 条`)

const made = []
for (let i = 0; i < MAKING; i++) {
  const f = files[i % files.length]
  const res = await api('/api/shares', {
    method: 'POST',
    body: JSON.stringify({ path: f.path, code: 'p' + String(i).padStart(3, '0'), expireMode: 'days', expireDays: 7 })
  })
  if (res.status === 201) made.push(res.data.id)
}
check(made.length === MAKING, '准备分享数据', `${made.length} 条`)

/* ---------------- 进入分享记录页 ---------------- */
async function openShares() {
  await js(`(() => {
    const btn = [...document.querySelectorAll('.nav-item')].find(b => /分享记录/.test(b.textContent));
    btn.click(); return true;
  })()`)
  await waitFor(`document.querySelector('.share-table') || document.querySelector('.share-empty')`, '分享记录加载')
  await sleep(500)
}
await openShares()

const p1 = await js(`(() => {
  const pager = document.querySelector('.share-pager');
  return {
    rows: document.querySelectorAll('.share-tr:not(.share-th)').length,
    head: document.querySelector('.share-count')?.textContent.replace(/\\s+/g, ' ').trim(),
    info: pager?.querySelector('.share-pager-info')?.textContent.replace(/\\s+/g, ' ').trim(),
    nums: [...document.querySelectorAll('.pager-num')].map(b => b.textContent.trim()),
    active: document.querySelector('.pager-num.active')?.textContent.trim(),
    prevDisabled: document.querySelector('.share-pager-btns .pager-btn')?.disabled,
    nextDisabled: [...document.querySelectorAll('.share-pager-btns .pager-btn')].pop()?.disabled,
    pagerBottom: pager ? pager.getBoundingClientRect().bottom : 0,
    viewportH: window.innerHeight,
    scrollLeft: pager?.querySelector('.share-pager-btns')?.scrollWidth - pager?.querySelector('.share-pager-btns')?.clientWidth
  };
})()`)
check(p1.rows === 10, '首页最多显示 10 条', `${p1.rows} 行`)
check(/共\s*23\s*个/.test(p1.head || ''), '表头显示总数而非当前页数量', p1.head)
check(/共\s*23\s*条/.test(p1.info || '') && /1\s*\/\s*3/.test(p1.info || ''), '分页条显示总数与页码', p1.info)
check(p1.nums.join(',') === '1,2,3', '页码按钮为 1 / 2 / 3', p1.nums.join(','))
check(p1.active === '1', '当前页高亮第 1 页', p1.active)
check(p1.prevDisabled === true && p1.nextDisabled === false, '首页：上一页禁用、下一页可用')
check(p1.scrollLeft <= 0, '桌面端分页按钮无横向溢出', `Δ${p1.scrollLeft}px`)

/* 表格较长时需要滚动，分页条应紧接表格之后、滚到底能完整看到 */
await js(`(() => { const el = document.querySelector('.share-page'); el.scrollTop = el.scrollHeight; return true })()`)
await sleep(400)
const pagerBox = await js(`(() => {
  const p = document.querySelector('.share-pager');
  const t = document.querySelector('.share-table');
  if (!p || !t) return null;
  const pr = p.getBoundingClientRect(), tr = t.getBoundingClientRect();
  return { top: pr.top, bottom: pr.bottom, tableBottom: tr.bottom, vh: window.innerHeight };
})()`)
check(!!pagerBox && pagerBox.bottom <= pagerBox.vh + 1 && pagerBox.top > 0, '滚动到底后分页条完整可见', pagerBox ? `bottom=${Math.round(pagerBox.bottom)} vh=${pagerBox.vh}` : '未找到')
check(!!pagerBox && pagerBox.top >= pagerBox.tableBottom - 1, '分页条紧接表格之后', pagerBox ? `Δ${Math.round(pagerBox.top - pagerBox.tableBottom)}px` : '未找到')
await js(`(() => { const el = document.querySelector('.share-page'); el.scrollTop = 0; return true })()`)
await sleep(300)
await shot('shares-pager-page1')

/* ---------------- 翻到末页（23 条 / 每页 10 条 = 3 页） ---------------- */
await js(`(() => {
  const nums = [...document.querySelectorAll('.pager-num')];
  nums.find(b => b.textContent.trim() === '3').click(); return true;
})()`)
await sleep(700)
const p2 = await js(`(() => ({
  rows: document.querySelectorAll('.share-tr:not(.share-th)').length,
  info: document.querySelector('.share-pager-info')?.textContent.replace(/\\s+/g, ' ').trim(),
  active: document.querySelector('.pager-num.active')?.textContent.trim(),
  prevDisabled: document.querySelector('.share-pager-btns .pager-btn')?.disabled,
  nextDisabled: [...document.querySelectorAll('.share-pager-btns .pager-btn')].pop()?.disabled,
  first: document.querySelector('.share-tr:not(.share-th) .share-name-path')?.textContent.trim()
}))()`)
check(p2.rows === 3, '末页只显示剩余 3 条', `${p2.rows} 行`)
check(/3\s*\/\s*3/.test(p2.info || ''), '末页页码正确', p2.info)
check(p2.active === '3', '当前页高亮第 3 页', p2.active)
check(p2.prevDisabled === false && p2.nextDisabled === true, '末页：上一页可用、下一页禁用')
await shot('shares-pager-page2')

/* ---------------- 全选只作用于当前页，翻页清空 ---------------- */
await js(`(() => { document.querySelector('.share-th .share-check input').click(); return true })()`)
await sleep(300)
const bulk = await js(`(() => {
  const bar = document.querySelector('.share-bulkbar');
  return { text: bar?.querySelector('.selection-label')?.textContent.replace(/\\s+/g, ' ').trim() };
})()`)
check(/已选\s*3\s*条/.test(bulk.text || ''), '末页全选 = 3 条（不跨页）', bulk.text)

await js(`(() => { document.querySelector('.share-pager-btns .pager-btn').click(); return true })()`)
await sleep(700)
const afterTurn = await js(`(() => ({
  rows: document.querySelectorAll('.share-tr:not(.share-th)').length,
  picked: document.querySelectorAll('.share-tr.picked').length,
  bulk: !!document.querySelector('.share-bulkbar'),
  info: document.querySelector('.share-pager-info')?.textContent.replace(/\\s+/g, ' ').trim()
}))()`)
check(afterTurn.rows === 10 && /2\s*\/\s*3/.test(afterTurn.info || ''), '点「上一页」回到第 2 页', afterTurn.info)
check(afterTurn.picked === 0 && !afterTurn.bulk, '翻页后清空选中，避免跨页误删')

/* ---------------- 搜索 / 排序后回到第 1 页 ---------------- */
await js(`(() => {
  const nums = [...document.querySelectorAll('.pager-num')];
  nums.find(b => b.textContent.trim() === '2').click(); return true;
})()`)
await sleep(600)
await js(`(() => {
  const el = document.querySelector('.share-search input');
  el.value = 'p00'; el.dispatchEvent(new Event('input', { bubbles: true })); return true;
})()`)
await sleep(900)
const searched = await js(`(() => ({
  info: document.querySelector('.share-pager-info')?.textContent.replace(/\\s+/g, ' ').trim() || '',
  rows: document.querySelectorAll('.share-tr:not(.share-th)').length,
  pager: !!document.querySelector('.share-pager')
}))()`)
check(!searched.pager || /1\s*\/\s*1/.test(searched.info), '搜索后回到第 1 页（结果不足一页则隐藏分页条）', searched.info || '无分页条')

await js(`(() => {
  const btn = document.querySelector('.share-search .search-clear');
  if (btn) { btn.click(); return true; }
  const el = document.querySelector('.share-search input');
  el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); return true;
})()`)
await waitFor(`[...document.querySelectorAll('.pager-num')].some(b => b.textContent.trim() === '3')`, '清空搜索后分页条恢复', 10000)
await js(`(() => {
  const nums = [...document.querySelectorAll('.pager-num')];
  nums.find(b => b.textContent.trim() === '2').click(); return true;
})()`)
await sleep(600)
await js(`(() => {
  const th = [...document.querySelectorAll('.share-th .share-col-sort')].find(b => /分享时间/.test(b.textContent));
  th.click(); return true;
})()`)
await sleep(800)
const sorted = await js(`(() => ({
  info: document.querySelector('.share-pager-info')?.textContent.replace(/\\s+/g, ' ').trim(),
  active: document.querySelector('.pager-num.active')?.textContent.trim()
}))()`)
check(/1\s*\/\s*3/.test(sorted.info || '') && sorted.active === '1', '切换排序后回到第 1 页', sorted.info)

/* ---------------- 手机端 ---------------- */
await viewport(390, 844, { mobile: true })
await sleep(700)
const phone = await js(`(() => {
  const pager = document.querySelector('.share-pager');
  const btns = document.querySelector('.share-pager-btns');
  const word = document.querySelector('.pager-word');
  return {
    visible: !!pager,
    overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    btnOverflow: btns ? btns.scrollWidth - btns.clientWidth : -1,
    wordHidden: word ? getComputedStyle(word).display === 'none' : null,
    info: pager?.querySelector('.share-pager-info')?.textContent.replace(/\\s+/g, ' ').trim(),
    pageInside: pager ? pager.getBoundingClientRect().right <= window.innerWidth + 1 : null
  };
})()`)
check(phone.visible, '手机端显示分页条')
check(phone.overflowX <= 0, '手机端整页无横向溢出', `Δ${phone.overflowX}px`)
check(phone.btnOverflow <= 0, '手机端分页按钮不溢出', `Δ${phone.btnOverflow}px`)
check(phone.wordHidden === true, '手机端「上一页/下一页」只留箭头', `display:none=${phone.wordHidden}`)
check(phone.pageInside === true, '分页条未超出视口')
await shot('shares-pager-phone')

/* 手机端滚到底，看分页条实际观感 */
await js(`(() => { const el = document.querySelector('.share-page'); el.scrollTop = el.scrollHeight; return true })()`)
await sleep(500)
await shot('shares-pager-phone-bottom')
await js(`(() => { const el = document.querySelector('.share-page'); el.scrollTop = 0; return true })()`)
await sleep(300)

/* ---------------- 深色主题 ---------------- */
await viewport(1440, 900)
await sleep(400)
await js(`(() => {
  const btn = [...document.querySelectorAll('.topbar .icon-btn')].find(b => /深色模式|浅色模式/.test(b.title));
  if (btn) btn.click(); return true;
})()`)
await sleep(600)
const dark = await js(`(() => {
  const num = document.querySelector('.pager-num.active');
  const s = num ? getComputedStyle(num) : null;
  return { active: !!num, bg: s?.backgroundColor || '', color: s?.color || '' };
})()`)
check(dark.active, '深色主题下分页条渲染正常')
await shot('shares-pager-dark')

/* ---------------- 末页记录被删光后自动退回上一页 ---------------- */
await waitFor(`[...document.querySelectorAll('.pager-num')].some(b => b.textContent.trim() === '3')`, '分页条就绪', 10000)
await js(`(() => {
  const nums = [...document.querySelectorAll('.pager-num')];
  nums.find(b => b.textContent.trim() === '3').click(); return true;
})()`)
await sleep(700)
const lastPage = await api('/api/shares?page=3&pageSize=10')
let removedLastPage = 0
for (const it of lastPage.data?.items || []) {
  if ((await api('/api/shares/' + encodeURIComponent(it.id), { method: 'DELETE' })).status === 200) removedLastPage++
}
check(removedLastPage === 3, '通过接口删掉末页 3 条', `${removedLastPage} 条`)

await js(`(() => {
  const btn = document.querySelector('.share-head-tools .icon-btn');
  btn.click(); return true;
})()`)
await sleep(900)
const afterDelete = await js(`(() => ({
  rows: document.querySelectorAll('.share-tr:not(.share-th)').length,
  head: document.querySelector('.share-count')?.textContent.replace(/\\s+/g, ' ').trim(),
  pager: !!document.querySelector('.share-pager')
}))()`)
check(afterDelete.rows === 10 && /共\s*20\s*个/.test(afterDelete.head || ''), '删空末页后回到上一页', `${afterDelete.rows} 行 · ${afterDelete.head}`)
check(!!afterDelete.pager, '剩 2 页时仍显示分页条')

const errs = await js(`window.__errs || []`)
check(errs.length === 0, '控制台无异常', errs.slice(0, 2).join(' | '))

/* ---------------- 清理 ---------------- */
let cleared = 0
for (const id of made) {
  const r = await api('/api/shares/' + encodeURIComponent(id), { method: 'DELETE' })
  if (r.status === 200) cleared++
}
const left = await api('/api/shares?pageSize=1')
console.log(`  已清理测试分享 ${cleared}/${MAKING} 条，剩余 ${left.data?.total ?? '?'} 条`)

ws.close()
chrome.kill()
await fs.rm(profile, { recursive: true, force: true }).catch(() => {})

console.log('')
if (fails.length) {
  console.log(`✗ ${fails.length} 项未通过：${fails.join(' / ')}`)
  process.exit(1)
}
console.log('全部通过')
