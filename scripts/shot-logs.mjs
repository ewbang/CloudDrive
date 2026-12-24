/**
 * 登录日志页面验证：侧栏入口、指标卡、趋势、筛选、搜索、分页、三端布局。
 * 运行：node scripts/shot-logs.mjs（需先启动服务，默认 http://127.0.0.1:5299）
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = process.env.BASE || 'http://127.0.0.1:5299'
const PORT = 9351
const OUT = path.resolve('shots')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-logs-'))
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
await waitFor(`document.querySelector('.app-shell')`, '主界面', 20000)
await sleep(500)

/* ---------------- 1. 侧栏入口 ---------------- */
const hasEntry = await js(`(() => {
  const b = [...document.querySelectorAll('.nav-item')].find(x => x.textContent.includes('登录日志'));
  if (!b) return false;
  b.click();
  return true;
})()`)
check(hasEntry, '侧栏「管理」下有登录日志入口')
await waitFor(`document.querySelector('.log-page')`, '登录日志页', 15000)
await waitFor(`document.querySelectorAll('.log-tr:not(.log-th)').length > 0`, '日志数据', 20000)
await sleep(600)

const overview = await js(`(() => {
  const kpis = [...document.querySelectorAll('.log-kpi')];
  const rows = document.querySelectorAll('.log-tr:not(.log-th)');
  const th = document.querySelector('.log-th');
  const first = document.querySelector('.log-tr:not(.log-th)');
  const colLeft = sel => {
    const a = th?.querySelector(sel)?.getBoundingClientRect();
    const b = first?.querySelector(sel)?.getBoundingClientRect();
    return a && b ? { dLeft: Math.round(b.left - a.left), dRight: Math.round(b.right - a.right) } : null;
  };
  return {
    kpiCount: kpis.length,
    kpiLabels: kpis.map(k => k.querySelector('.log-kpi-label')?.textContent.trim()),
    hasTrend: !!document.querySelector('.log-trend'),
    trendCols: document.querySelectorAll('.log-trend-col').length,
    rowCount: rows.length,
    ip: colLeft('.log-col-ip'),
    client: colLeft('.log-col-client'),
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    chips: [...document.querySelectorAll('.log-filter .share-filter-chip')].map(c => c.textContent.trim()),
    pager: document.querySelector('.log-pager')?.textContent.replace(/\\s+/g, ' ').trim()
  };
})()`)
check(overview.kpiCount === 4, '四张指标卡', overview.kpiLabels.join(' / '))
check(overview.hasTrend && overview.trendCols === 7, '近 7 天趋势图', `${overview.trendCols} 天`)
check(overview.rowCount > 0, '日志行渲染', `${overview.rowCount} 行`)
check(overview.ip && Math.abs(overview.ip.dLeft) <= 1 && Math.abs(overview.ip.dRight) <= 1, 'IP 列与表头对齐',
  overview.ip ? `Δleft=${overview.ip.dLeft} Δright=${overview.ip.dRight}` : '')
check(overview.client && Math.abs(overview.client.dRight) <= 1, '客户端列右缘对齐',
  overview.client ? `Δright=${overview.client.dRight}` : '')
check(overview.chips.length === 5, '结果筛选包含 5 个选项', overview.chips.join('/'))
check(/共 \d+ 条/.test(overview.pager || ''), '分页信息显示', overview.pager)
check(overview.rowCount <= 10, '每页上限 10 条', `${overview.rowCount} 行`)
const total = Number((overview.pager || '').match(/共 (\d+) 条/)?.[1] || 0)
const pageNo = Number((overview.pager || '').match(/第 (\d+) \/ (\d+) 页/)?.[1] || 0)
const pageCount = Number((overview.pager || '').match(/第 (\d+) \/ (\d+) 页/)?.[2] || 0)
check(total > 10 && pageCount === Math.ceil(total / 10), '按每页 10 条切分页数', `${total} 条 → ${pageCount} 页 (第 ${pageNo} 页)`)
check(overview.overflow <= 0, '桌面无横向溢出', `overflow=${overview.overflow}px`)

/* 时间格式：表格与概览卡都必须是 2026-11-12 21:09:38 */
const timeFmt = await js(`(() => {
  const re = /^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}$/;
  const cells = [...document.querySelectorAll('.log-time-main')];
  const kpi = document.querySelector('.log-kpi-time');
  const clip = el => el ? el.scrollWidth - el.clientWidth : -1;
  return {
    total: cells.length,
    allMatch: cells.every(c => re.test(c.textContent.trim())),
    sample: cells[0]?.textContent.trim(),
    kpi: kpi?.textContent.trim(),
    kpiMatch: !!kpi && re.test(kpi.textContent.trim()),
    kpiClip: clip(kpi),
    cellClip: Math.max(0, ...cells.map(clip))
  };
})()`)
check(timeFmt.allMatch, '表格时间格式 YYYY-MM-DD HH:mm:ss', timeFmt.sample)
check(timeFmt.kpiMatch, '概览卡「最近一次失败」同一格式', timeFmt.kpi)
check(timeFmt.kpiClip <= 0, '概览卡时间未被截断', `clip=${timeFmt.kpiClip}px`)
check(timeFmt.cellClip <= 0, '时间列未被截断', `clip=${timeFmt.cellClip}px`)
await shot('logs-desktop')

/* ---------------- 2. 结果筛选 ---------------- */
await js(`(() => { const b = [...document.querySelectorAll('.log-filter .share-filter-chip')].find(x => x.textContent.trim() === '密码错误'); b && b.click(); return true })()`)
await sleep(700)
const filtered = await js(`(() => {
  const rows = [...document.querySelectorAll('.log-tr:not(.log-th)')];
  return {
    count: rows.length,
    allFailed: rows.every(r => r.classList.contains('is-failed') || r.classList.contains('is-captcha')),
    empty: !!document.querySelector('.log-empty')
  };
})()`)
check(filtered.empty || filtered.allFailed, '按「密码错误」筛选生效', `${filtered.count} 行`)
await shot('logs-filter-failed')

await js(`(() => { const b = [...document.querySelectorAll('.log-filter .share-filter-chip')].find(x => x.textContent.trim() === '全部'); b && b.click(); return true })()`)
await sleep(600)

/* ---------------- 3. 关键词搜索 ---------------- */
await js(`(() => { const el = document.querySelector('.log-search input'); el.value = 'Chrome'; el.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
await sleep(800)
const searched = await js(`(() => {
  const rows = [...document.querySelectorAll('.log-tr:not(.log-th)')];
  return { count: rows.length, empty: !!document.querySelector('.log-empty') };
})()`)
check(searched.count > 0 || searched.empty, '关键词搜索可用', `${searched.count} 行`)
await js(`(() => { const el = document.querySelector('.log-search input'); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
await sleep(700)

/* ---------------- 4. 时间范围 ---------------- */
await js(`(() => { const b = [...document.querySelectorAll('.log-range button')].find(x => x.textContent.includes('24')); b && b.click(); return true })()`)
await sleep(700)
const ranged = await js(`(() => {
  const active = document.querySelector('.log-range button.active')?.textContent.trim();
  return { active, rows: document.querySelectorAll('.log-tr:not(.log-th)').length };
})()`)
check(ranged.active?.includes('24'), '时间范围切换生效', `${ranged.active} · ${ranged.rows} 行`)

/* ---------------- 5. 平板 / 手机 ---------------- */
await viewport(820, 1180)
await sleep(700)
const tablet = await js(`(() => {
  const th = document.querySelector('.log-th');
  const first = document.querySelector('.log-tr:not(.log-th)');
  return {
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    userHidden: first ? getComputedStyle(first.querySelector('.log-col-user')).display === 'none' : null,
    align: th && first ? Math.round(first.querySelector('.log-col-ip').getBoundingClientRect().left - th.querySelector('.log-col-ip').getBoundingClientRect().left) : null,
    trendStacked: (() => {
      const ov = document.querySelector('.log-overview');
      return ov ? getComputedStyle(ov).flexDirection : '';
    })()
  };
})()`)
check(tablet.overflow <= 0, '平板无横向溢出', `overflow=${tablet.overflow}px`)
check(tablet.userHidden === true, '平板收起账号列')
check(tablet.align !== null && Math.abs(tablet.align) <= 1, '平板 IP 列仍对齐', `Δleft=${tablet.align}`)
check(tablet.trendStacked === 'column', '平板趋势图移到卡片下方', tablet.trendStacked)
await shot('logs-tablet')

await viewport(390, 844, { mobile: true })
await sleep(700)
const phone = await js(`(() => {
  const first = document.querySelector('.log-tr:not(.log-th)');
  return {
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    headHidden: getComputedStyle(document.querySelector('.log-th')).display === 'none',
    kpiCols: getComputedStyle(document.querySelector('.log-kpis')).gridTemplateColumns.split(' ').length,
    ipVisible: first ? getComputedStyle(first.querySelector('.log-col-ip')).display !== 'none' : null,
    locVisible: first ? getComputedStyle(first.querySelector('.log-col-loc')).display !== 'none' : null,
    clientVisible: first ? getComputedStyle(first.querySelector('.log-col-client')).display !== 'none' : null
  };
})()`)
check(phone.overflow <= 0, '手机无横向溢出', `overflow=${phone.overflow}px`)
check(phone.headHidden, '手机隐藏表头')
check(phone.kpiCols === 2, '手机指标卡两列', `${phone.kpiCols} 列`)
check(phone.ipVisible && phone.locVisible && phone.clientVisible, '手机保留 IP / 地点 / 客户端')
await shot('logs-phone')

/* ---------------- 6. 深色主题 ---------------- */
await viewport(1440, 900)
await sleep(500)
await js(`(() => {
  document.documentElement.dataset.theme = 'dark';
  localStorage.setItem('cd-theme', 'dark');
  return true;
})()`)
await sleep(500)
await shot('logs-dark')
const dark = await js(`(() => {
  const kpi = document.querySelector('.log-kpi');
  return kpi ? getComputedStyle(kpi).backgroundColor : '';
})()`)
check(!!dark, '深色主题可渲染', dark)
await js(`(() => { document.documentElement.dataset.theme = 'light'; localStorage.setItem('cd-theme', 'light'); return true })()`)

const errs = await js(`window.__errs`)
check(!errs || errs.length === 0, '控制台无异常', (errs || []).join(' | '))

console.log(`\n${fails.length ? '✗ 失败 ' + fails.length + ' 项' : '✓ 全部通过'}`)
ws.close()
chrome.kill()
await fs.rm(profile, { recursive: true, force: true }).catch(() => {})
process.exit(fails.length ? 1 : 0)
