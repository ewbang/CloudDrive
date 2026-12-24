/**
 * 全站时间格式回归：所有日期/时间展示统一为「2026-11-12 21:09:38」。
 * 覆盖：文件列表修改时间、分享记录的到期/分享时间、登录日志（另见 shot-logs）。
 * 同时检查换成长格式后各列是否被裁切、页面是否出现横向滚动。
 * 运行：BASE=http://127.0.0.1:5052 node scripts/check-datetime.mjs
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = process.env.BASE || 'http://127.0.0.1:5052'
const PORT = 9361
const OUT = path.resolve('shots')
const RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/

const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-datetime-'))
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

/** 读取一组时间节点的文本并统计裁切量 */
const probe = sel => js(`(() => {
  const els = [...document.querySelectorAll(${JSON.stringify(sel)})];
  const re = ${RE.toString()};
  const clip = el => Math.round(el.scrollWidth - el.clientWidth);
  return {
    count: els.length,
    sample: els[0]?.textContent.trim() || '',
    bad: els.filter(e => { const t = e.textContent.trim(); return t !== '—' && !re.test(t) }).map(e => e.textContent.trim()).slice(0, 3),
    maxClip: els.length ? Math.max(...els.map(clip)) : 0,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
  };
})()`)

const navTo = label => js(`(() => {
  const b = [...document.querySelectorAll('.nav-item')].find(x => x.textContent.includes(${JSON.stringify(label)}));
  if (!b) return false; b.click(); return true;
})()`)

await viewport(1440, 900)
await send('Page.navigate', { url: BASE })
await sleep(1200)
await login()
await waitFor(`document.querySelector('.app-shell')`, '主界面', 20000)
await sleep(600)

/* ---------------- 1. 文件列表「修改时间」 ---------------- */
await js(`(() => { const b = document.querySelector('button[aria-label="列表视图"]'); b && b.click(); return true })()`)
await sleep(600)
await waitFor(`document.querySelector('.file-list .file-date')`, '文件列表', 20000).catch(() => {})
const filesList = await probe('.file-list .file-date')
check(filesList.count > 0, '文件列表显示修改时间', `${filesList.count} 项`)
check(filesList.bad.length === 0, '修改时间格式 YYYY-MM-DD HH:mm:ss', filesList.bad.join(' | ') || filesList.sample)
check(filesList.maxClip <= 0, '修改时间列未被裁切', `clip=${filesList.maxClip}px`)
check(filesList.overflow <= 0, '文件页无横向溢出', `overflow=${filesList.overflow}px`)
await shot('datetime-files-list')

/* ---------------- 2. 分享记录：到期 / 分享时间 ---------------- */
check(await navTo('分享记录'), '进入分享记录')
await waitFor(`document.querySelector('.share-table')`, '分享表格', 15000).catch(() => {})
await sleep(900)
const shareTime = await probe('.share-mtime')
const shareCreate = await probe('.share-ctime')
check(shareTime.count + shareCreate.count > 0, '分享记录显示时间列',
  `到期 ${shareTime.count} 项 / 分享 ${shareCreate.count} 项`)
check(shareTime.bad.length === 0 && shareCreate.bad.length === 0, '分享时间格式 YYYY-MM-DD HH:mm:ss',
  [...shareTime.bad, ...shareCreate.bad].join(' | ') || shareCreate.sample || shareTime.sample)
check(shareTime.maxClip <= 0 && shareCreate.maxClip <= 0, '分享时间列未被裁切',
  `clip=${Math.max(shareTime.maxClip, shareCreate.maxClip)}px`)
check(shareTime.overflow <= 0, '分享页无横向溢出', `overflow=${shareTime.overflow}px`)
await shot('datetime-share-records')

/* ---------------- 3. 收集任务：提交时间 ---------------- */
check(await navTo('文件收集'), '进入文件收集')
await waitFor(`document.querySelector('.collect-list, .collect-page')`, '收集页', 15000).catch(() => {})
await sleep(700)
const collectOverflow = await js(`document.documentElement.scrollWidth - document.documentElement.clientWidth`)
check(collectOverflow <= 0, '收集页无横向溢出', `overflow=${collectOverflow}px`)

/* ---------------- 4. 窄屏与暗色 ---------------- */
await viewport(1024, 800)
await sleep(500)
await navTo('分享记录')
await sleep(800)
const narrow = await js(`(() => {
  const els = [...document.querySelectorAll('.share-mtime, .share-ctime')];
  return {
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    maxClip: els.length ? Math.max(...els.map(e => Math.round(e.scrollWidth - e.clientWidth))) : 0
  };
})()`)
check(narrow.overflow <= 0, '1024px 分享页无横向溢出', `overflow=${narrow.overflow}px`)
check(narrow.maxClip <= 0, '1024px 时间列未被裁切', `clip=${narrow.maxClip}px`)

await viewport(1440, 900)
await sleep(300)
await js(`(() => { document.documentElement.dataset.theme = 'dark'; localStorage.setItem('cd-theme', 'dark'); return true })()`)
await sleep(500)
await shot('datetime-share-dark')
await js(`(() => { document.documentElement.dataset.theme = 'light'; localStorage.setItem('cd-theme', 'light'); return true })()`)

const errs = await js(`window.__errs`)
check(!errs || errs.length === 0, '控制台无异常', (errs || []).join(' | '))

console.log(`\n${fails.length ? '✗ 失败 ' + fails.length + ' 项' : '✓ 全部通过'}`)
ws.close()
chrome.kill()
await fs.rm(profile, { recursive: true, force: true }).catch(() => {})
process.exit(fails.length ? 1 : 0)
