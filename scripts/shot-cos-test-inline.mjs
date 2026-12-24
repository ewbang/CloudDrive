/**
 * 两处修复的 UI 验证：
 *   1) 设置 → 安全 里能找到「直链也要求登录」开关（不再是埋在高级里）
 *   2) COS 面板点「测试连接」，结果就近显示在按钮旁边，不用回头找面板顶部
 * 运行：node scripts/shot-cos-test-inline.mjs
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = process.env.BASE_URL || 'http://localhost:5052'
const PORT = 9371
const OUT = path.resolve('shots')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-costest-'))
await fs.mkdir(OUT, { recursive: true })

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--disable-extensions', '--window-size=1440,1000', 'about:blank'
], { stdio: 'ignore' })

for (let i = 0; i < 60; i++) {
  try { if ((await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok) break } catch { /* 等 */ }
  await sleep(200)
}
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

await send('Page.enable')
await send('Runtime.enable')
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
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
  await waitFor(`document.querySelector('.login-submit') || document.querySelector('.app-shell')`, '登录页就绪')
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

await send('Page.navigate', { url: BASE })
await sleep(1200)
await login()
await waitFor(`document.querySelector('.nav-item')`, '应用就绪')
await sleep(400)

/* ---------- 打开设置 ---------- */
const opened = await js(`(() => {
  const b = [...document.querySelectorAll('button, .nav-item, .icon-btn')].find(x => /设置/.test(x.textContent) || x.dataset.action === 'settings');
  if (!b) return false; b.click(); return true;
})()`)
check(opened, '打开设置对话框')
await waitFor(`document.querySelector('.settings-layout')`, '设置面板就绪')
await sleep(500)

/* ---------- 安全分组应包含直链策略 ---------- */
await js(`(() => {
  const b = [...document.querySelectorAll('.settings-nav-item, .settings-layout button, .settings-layout .nav-item')]
    .find(x => x.textContent.trim() === '安全');
  if (b) b.click(); return !!b;
})()`)
await sleep(500)
const sec = await js(`(() => {
  const txt = document.body.innerText;
  return {
    hasToggle: /直链也要求登录/.test(txt),
    activeGroup: document.querySelector('.settings-nav-item.active, .settings-nav .active')?.textContent?.trim() || ''
  };
})()`)
check(sec.hasToggle, '「设置 · 安全」里出现「直链也要求登录」开关', sec.activeGroup)
await shot('settings-security-direct-link')

/* ---------- COS 面板：测试连接结果就近显示 ---------- */
await js(`(() => {
  const b = [...document.querySelectorAll('.settings-nav-item, .settings-layout button')]
    .find(x => /腾讯云 COS/.test(x.textContent));
  if (b) b.click(); return !!b;
})()`)
await sleep(1200)
await waitFor(`document.querySelector('.cos-panel .pw-actions button')`, 'COS 面板就绪', 15000)
await sleep(400)

const before = await js(`(() => {
  const row = document.querySelector('.cos-panel .pw-actions');
  row.scrollIntoView({ block: 'center' });
  return { text: row.textContent.replace(/\\s+/g, ' ').trim(), hasResult: !!row.querySelector('.test-result') };
})()`)
check(!before.hasResult, '测试前按钮旁显示操作说明而非结果', before.text.slice(0, 60))

await js(`(() => {
  const b = [...document.querySelectorAll('.cos-panel .pw-actions button')].find(x => /测试连接/.test(x.textContent));
  b.click(); return true;
})()`)
await waitFor(`document.querySelector('.cos-panel .pw-actions .test-result')`, '测试结果出现', 30000)
await sleep(400)

const after = await js(`(() => {
  const row = document.querySelector('.cos-panel .pw-actions');
  const res = row.querySelector('.test-result');
  const btn = row.querySelector('button');
  const rr = res.getBoundingClientRect(), br = btn.getBoundingClientRect();
  return {
    text: res.textContent.replace(/\\s+/g, ' ').trim(),
    ok: res.classList.contains('success'),
    sameRow: Math.abs((rr.top + rr.height / 2) - (br.top + br.height / 2)) < 24,
    inView: rr.top >= 0 && rr.bottom <= window.innerHeight
  };
})()`)
check(after.ok, '测试连接成功（使用已保存的真实凭据）', after.text.slice(0, 80))
check(after.sameRow, '结果与按钮同一行，点完立刻能看到')
check(after.inView, '结果在视口内，无需回滚到顶部')
await shot('cos-test-inline')

const errs = await js(`window.__errs`)
check(errs.length === 0, '无页面脚本错误', errs.join(' | ').slice(0, 200))

ws.close()
chrome.kill()
console.log(`\n${fails.length ? `✗ ${fails.length} 项未通过：\n  - ` + fails.join('\n  - ') : '✓ 全部通过'}`)
process.exit(fails.length ? 1 : 0)
