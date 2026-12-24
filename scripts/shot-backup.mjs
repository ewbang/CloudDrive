/**
 * 备份与迁移（整库版）界面验证。
 * 走真实 UI：模式切换 → 填口令导出 → 选文件预览 → 校验口令 → 二次确认恢复 → 恢复点出现。
 * 导入用的 fixture 是当前实例的等价快照（含密钥），跑完数据与开始时一致。
 *
 * 运行：BASE=http://127.0.0.1:5052 node scripts/shot-backup.mjs
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = process.env.BASE || process.env.BASE_URL || 'http://localhost:5052'
const PORT = 9381
const OUT = path.resolve('shots')
const PASS = 'ui-backup-test-2026'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-backup-'))
await fs.mkdir(OUT, { recursive: true })

/* ---------- 先用接口生成一份整库 fixture ---------- */
let token = ''
async function api(pathname, opts = {}) {
  const res = await fetch(BASE + pathname, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(opts.headers || {}) }
  })
  return { status: res.status, data: await res.json() }
}
const cap = await api('/api/auth/captcha')
const lg = await api('/api/auth/login', {
  method: 'POST',
  body: JSON.stringify({ username: 'admin', password: 'admin123', captchaId: cap.data.id, captchaCode: cap.data.devAnswer })
})
token = lg.data.accessToken
const exp = await api('/api/config/backup/export', {
  method: 'POST', body: JSON.stringify({ kind: 'full', password: PASS, includeKey: true })
})
if (exp.status !== 200) throw new Error('无法生成整库 fixture: ' + JSON.stringify(exp.data).slice(0, 200))
const FIXTURE = path.join(OUT, 'backup-fixture.json')
await fs.writeFile(FIXTURE, JSON.stringify(exp.data))
console.log(`  fixture: ${Math.round(JSON.stringify(exp.data).length / 1024)} KB · 分享 ${exp.data.manifest.tables.shares} · 日志 ${exp.data.manifest.tables.loginLogs}`)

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
async function viewport(width, height, { mobile = false } = {}) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile })
  await send('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: mobile ? 5 : 1 })
}
async function setInput(selector, value) {
  return js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false;
    el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
}
async function clickText(selector, text) {
  return js(`(() => {
    const b = [...document.querySelectorAll(${JSON.stringify(selector)})].find(x => ${JSON.stringify(text)}.split('|').some(t => x.textContent.includes(t)));
    if (!b) return false; b.click(); return true;
  })()`)
}
const btnState = text => js(`(() => {
  const b = [...document.querySelectorAll('.backup-panel button')].find(x => ${JSON.stringify(text)}.split('|').some(t => x.textContent.includes(t)));
  return b ? { disabled: b.disabled, text: b.textContent.replace(/\\s+/g, ' ').trim() } : null;
})()`)

await send('Page.enable')
await send('Runtime.enable')
await send('DOM.enable')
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
    await setInput('#captcha', answer)
  }
  await setInput('#user', 'admin')
  await setInput('#pwd', 'admin123')
  await sleep(150)
  await js(`document.querySelector('.login-submit').click()`)
  await waitFor(`document.querySelector('.app-shell')`, '登录完成')
}

const fails = []
const check = (ok, label, extra = '') => {
  console.log(`${ok ? '  ✓' : '  ✗'} ${label}${extra ? ' · ' + extra : ''}`)
  if (!ok) fails.push(label)
}

await viewport(1440, 1000)
await send('Page.navigate', { url: BASE })
await sleep(1200)
await login()
await waitFor(`document.querySelector('.nav-item')`, '应用就绪')
await sleep(400)

/* ---------- 打开设置 → 备份与迁移 ---------- */
check(await clickText('button, .nav-item, .icon-btn', '设置'), '打开设置对话框')
await waitFor(`document.querySelector('.settings-layout')`, '设置面板就绪')
await sleep(500)
check(await clickText('.settings-nav-item, .settings-layout button', '备份与迁移'), '切换到备份与迁移分组')
await waitFor(`document.querySelector('.backup-panel .backup-stats')`, '备份面板就绪')
await sleep(500)

const layout = await js(`(() => {
  const cards = [...document.querySelectorAll('.backup-card')];
  const stats = [...document.querySelectorAll('.backup-stat')].map(b => ({
    n: b.querySelector('b')?.textContent.trim(), label: b.querySelector('span')?.textContent.trim()
  }));
  const pane = document.querySelector('.settings-pane');
  return {
    cards: cards.length,
    titles: cards.map(c => c.querySelector('.backup-block-title')?.textContent.replace(/\\s+/g, ' ').trim()),
    stats,
    overflow: pane ? pane.scrollWidth - pane.clientWidth : 0,
    modes: [...document.querySelectorAll('.backup-mode-btn')].map(b => b.textContent.replace(/\\s+/g, ' ').trim()),
    activeMode: document.querySelector('.backup-mode-btn.active')?.textContent.replace(/\\s+/g, ' ').trim(),
    exportBtn: [...document.querySelectorAll('.backup-panel button')].some(b => /下载备份文件/.test(b.textContent)),
    hasFileInput: !!document.querySelector('.backup-file'),
    intro: document.querySelector('.backup-panel .settings-section-head p')?.textContent.replace(/\\s+/g, ' ').trim()
  };
})()`)
check(layout.cards >= 3, '区块齐备（概况 / 导出 / 导入）', `${layout.cards} 个`)
check(layout.titles.join('|').includes('导出备份') && layout.titles.join('|').includes('导入备份'), '区块标题正确', layout.titles.join(' / '))
check(layout.stats.length === 4, '四格数据概况', layout.stats.map(s => s.label).join(','))
check(layout.stats.some(s => /分享/.test(s.label)) && layout.stats.some(s => /登录日志/.test(s.label)), '概况展示业务数据而非只有配置')
check(/SQLite/.test(layout.intro || ''), '说明点明数据存在 SQLite 库', layout.intro?.slice(0, 46))
check(layout.modes.length === 2 && /整库备份/.test(layout.activeMode || ''), '默认选中整库备份', layout.modes.join(' / '))
check(layout.overflow <= 0, '桌面端无横向溢出', `${layout.overflow}px`)
check(layout.exportBtn && layout.hasFileInput, '导出按钮与文件选择器存在')
await shot('backup-panel')

/* ---------- 模式切换 ---------- */
await clickText('.backup-mode-btn', '仅配置')
await sleep(300)
const configMode = await js(`(() => ({
  active: document.querySelector('.backup-mode-btn.active')?.textContent.replace(/\\s+/g,' ').trim(),
  check: [...document.querySelectorAll('.backup-panel label.backup-check span')].map(x=>x.textContent.trim()),
  tip: document.querySelector('.backup-tip')?.textContent.replace(/\\s+/g,' ').trim().slice(0, 60)
}))()`)
check(/仅配置/.test(configMode.active || ''), '可切到「仅配置」模式')
check(configMode.check.some(t => /凭据/.test(t)), '仅配置模式展示凭据选项', configMode.check.join(' / '))
check(/不含分享记录/.test(configMode.tip || ''), '仅配置模式说明不含业务数据')
await clickText('.backup-mode-btn', '整库备份')
await sleep(300)
const fullMode = await js(`(() => ({
  check: [...document.querySelectorAll('.backup-panel label.backup-check span')].map(x=>x.textContent.trim()),
  tip: document.querySelector('.backup-tip')?.textContent.replace(/\\s+/g,' ').trim().slice(-60)
}))()`)
check(fullMode.check.some(t => /加密密钥/.test(t)), '整库模式展示「带走密钥」选项', fullMode.check.join(' / '))
check(/登录日志/.test(fullMode.tip || ''), '整库模式列出包含的业务数据', fullMode.tip)

/* ---------- 导出 ---------- */
const before = await btnState('下载备份文件')
check(before?.disabled === true, '未填口令时导出按钮禁用')
check(await setInput('.backup-panel input[type=password]', PASS), '填写导出口令')
await sleep(250)
const after = await btnState('下载备份文件')
check(after?.disabled === false, '口令达标后按钮可用')
await clickText('.backup-panel button', '下载备份文件')
await waitFor(`document.querySelector('.backup-notice.success')`, '导出成功提示', 15000)
const exportNotice = await js(`document.querySelector('.backup-notice')?.textContent.replace(/\\s+/g,' ').trim()`)
check(/已导出/.test(exportNotice || ''), '导出提示含文件名与体积', exportNotice?.slice(0, 80))
check(/密钥/.test(exportNotice || ''), '导出提示说明是否含密钥')

/* ---------- 导入：预览 → 口令 → 两次确认 ---------- */
const doc = await send('DOM.getDocument', { depth: -1 })
const { nodeId } = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '.backup-file' })
await send('DOM.setFileInputFiles', { nodeId, files: [FIXTURE] })
await js(`(() => { const el = document.querySelector('.backup-file'); el.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
await waitFor(`document.querySelector('.backup-preview')`, '导入预览出现', 20000)
await sleep(400)

const preview = await js(`(() => {
  const p = document.querySelector('.backup-preview');
  return {
    text: p.textContent.replace(/\\s+/g,' ').trim(),
    chips: [...p.querySelectorAll('.chip')].map(c=>c.textContent.trim()),
    hasCounts: !!p.querySelector('.backup-counts')
  };
})()`)
check(preview.chips.some(c => /整库备份/.test(c)), '预览标记「整库备份」', preview.chips.join(','))
check(preview.chips.some(c => /已加密/.test(c)) && preview.chips.some(c => /含密钥/.test(c)), '预览标记加密与密钥')
check(preview.hasCounts, '预览列出备份内的数据量')
const pwInputs = await js(`document.querySelectorAll('.backup-panel input[type=password]').length`)
check(pwInputs === 2, '出现导入口令输入框', `${pwInputs} 个`)
await shot('backup-preview')

check(await js(`(() => { const a=[...document.querySelectorAll('.backup-panel input[type=password]')]; const el=a[1]; if(!el) return false;
  el.value=${JSON.stringify(PASS)}; el.dispatchEvent(new Event('input',{bubbles:true})); return true })()`), '填写导入口令')
await sleep(200)
await clickText('.backup-panel button', '校验口令')
await waitFor(`!document.querySelector('.backup-preview .hint')?.textContent.includes('加密备份')`, '口令校验完成', 20000)
await waitFor(`document.querySelector('.backup-ok')`, '完整性校验通过', 20000)
const integrity = await js(`document.querySelector('.backup-ok')?.textContent.replace(/\\s+/g,' ').trim()`)
check(/完整性/.test(integrity || ''), '界面显示完整性校验结果', integrity)

const confirmBtn = await btnState('恢复整库')
check(!!confirmBtn && confirmBtn.disabled === false, '恢复按钮可用', JSON.stringify(confirmBtn))
const danger = await js(`(() => { const w=document.querySelector('.backup-warn.danger'); return w ? w.textContent.replace(/\\s+/g,' ').trim().slice(0,60) : null })()`)
check(/替换整个数据库/.test(danger || ''), '整库恢复使用危险色提示', danger)
await clickText('.backup-panel button', '恢复整库')
await sleep(300)
const armed = await btnState('确认替换整库')
check(!!armed && armed.disabled === false, '首次点击只进入确认态', JSON.stringify(armed))
await clickText('.backup-panel button', '确认替换整库')
await waitFor(`document.querySelector('.backup-notice.success')?.textContent.includes('已用备份替换')`, '恢复完成提示', 30000)
const importNotice = await js(`document.querySelector('.backup-notice')?.textContent.replace(/\\s+/g,' ').trim()`)
check(/已用备份替换整个数据库/.test(importNotice || ''), '面板内显示恢复结果（跨组件重建仍保留）', importNotice?.slice(0, 90))
check(/恢复点/.test(importNotice || ''), '提示里给出恢复点文件名')
await waitFor(`document.querySelector('.backup-snapshot')`, '恢复点列表出现', 15000)
const snapText = await js(`(() => ({
  rows: document.querySelectorAll('.backup-snapshot').length,
  first: document.querySelector('.backup-snapshot')?.textContent.replace(/\\s+/g,' ').trim(),
  hasBtn: [...document.querySelectorAll('.backup-snapshot button')].some(b=>/回滚/.test(b.textContent))
}))()`)
check(snapText.rows >= 1 && snapText.hasBtn, '恢复点可一键回滚', snapText.first?.slice(0, 60))
await shot('backup-restored')

/* ---------- 云存储自定义域名（未受本次改动影响，回归一眼） ---------- */
check(await clickText('.settings-nav-item, .settings-layout button', '腾讯云 COS'), '切到 COS 面板')
await waitFor(`document.querySelector('.cos-panel .field')`, 'COS 面板就绪', 15000)
await sleep(400)
const cosField = await js(`(() => {
  const labels=[...document.querySelectorAll('.cos-panel .field label')].map(l=>l.textContent.trim());
  const i=labels.findIndex(t=>/自定义域名/.test(t));
  return { hasLabel:i>=0, hint:[...document.querySelectorAll('.cos-panel .field')][i]?.querySelector('.hint')?.textContent.replace(/\\s+/g,' ').trim().slice(0,60) };
})()`)
check(cosField.hasLabel, 'COS 面板仍有自定义域名输入框')
check(/直链/.test(cosField.hint || ''), '说明仍提到分享直链', cosField.hint)

/* ---------- 暗色 + 手机 ---------- */
await js(`(() => { document.documentElement.dataset.theme='dark'; document.documentElement.classList.add('dark'); return true })()`)
await sleep(400)
await shot('cos-domain-dark')
await clickText('.settings-nav-item, .settings-layout button', '备份与迁移')
await sleep(600)
await shot('backup-panel-dark')

await viewport(390, 844, { mobile: true })
await sleep(600)
const mobile = await js(`(() => {
  const pane=document.querySelector('.settings-pane');
  const modal=document.querySelector('.modal');
  return { overflow: pane ? pane.scrollWidth-pane.clientWidth : 0,
           modalW: modal ? Math.round(modal.getBoundingClientRect().width) : 0,
           vw: window.innerWidth,
           statCols: getComputedStyle(document.querySelector('.backup-stats')).gridTemplateColumns.split(' ').length,
           modeWrap: document.querySelector('.backup-mode')?.getBoundingClientRect().width || 0 };
})()`)
check(mobile.overflow <= 1, '手机端无横向溢出', `${mobile.overflow}px`)
check(mobile.statCols === 2, '手机端概况改两列', `${mobile.statCols} 列`)
check(mobile.modalW <= mobile.vw, '对话框不超出视口', `${mobile.modalW}/${mobile.vw}`)
await shot('backup-panel-mobile')

const errs = await js(`window.__errs`)
check(errs.length === 0, '无页面脚本错误', errs.join(' | ').slice(0, 200))

ws.close()
chrome.kill()
await fs.rm(FIXTURE, { force: true })
console.log(`\n${fails.length ? `✗ ${fails.length} 项未通过：\n  - ` + fails.join('\n  - ') : '✓ 全部通过'}`)
process.exit(fails.length ? 1 : 0)
