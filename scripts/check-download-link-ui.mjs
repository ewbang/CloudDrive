#!/usr/bin/env node
/**
 * 「复制下载链接」浏览器端到端回归（无头 Chrome + CDP）。
 *
 * 覆盖：右键/操作坞两个入口、文件夹禁用、一键复制（不弹窗、不重复签发）、
 *       本地文件只有 1 张链接卡、云存储文件有「默认下载链接 + CDN 直链下载」两张、
 *       自定义域名、一次复制两条、无登录态下载、撤销立即失效、手机视口无横向溢出。
 *
 * 前置：服务在 5052 运行、前端产物已构建。运行：node scripts/check-download-link-ui.mjs
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import fss from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = process.env.BASE_URL || 'http://localhost:5052'
const PORT = 9351
const OUT = path.resolve('shots')

function resolveDataRoot() {
  try {
    const env = fss.readFileSync(path.resolve('.env'), 'utf8')
    const m = /^\s*DATA_ROOT\s*=\s*(.+)$/m.exec(env)
    if (m) return path.resolve(m[1].trim().replace(/^["']|["']$/g, ''))
  } catch { /* 缺省值 */ }
  return path.resolve('clouddrive_data')
}
const DIR_NAME = '_下载链接测试'
const FIXTURE = path.join(resolveDataRoot(), DIR_NAME)
const FILE_NAME = '演示文件.txt'
const CONTENT = `CloudDrive download link UI ${Date.now()}\n`

const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
const check = (name, ok, extra = '') => {
  results.push({ name, ok: !!ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`)
}

/** Node 侧登录，用于查历史链接数量 / 定位云端文件。 */
async function apiLogin() {
  const cap = await fetch(BASE + '/api/auth/captcha').then(r => r.json())
  const body = { username: 'admin', password: 'admin123' }
  if (cap.required && cap.devAnswer) { body.captchaId = cap.id; body.captchaCode = cap.devAnswer }
  const login = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  }).then(r => r.json())
  if (!login.accessToken) throw new Error('登录失败：' + JSON.stringify(login))
  return { Authorization: 'Bearer ' + login.accessToken }
}
const apiGet = async (url, H) => fetch(BASE + url, { headers: H }).then(r => r.json())

let HEADERS = null
try { HEADERS = await apiLogin() } catch (err) { console.log('WARN  Node 侧登录失败：' + err.message) }

/** 找一个云端文件（用于验证 CDN 卡片）；找不到就跳过云端部分。 */
async function findCloudFile() {
  if (!HEADERS) return null
  for (const m of ['/oss', '/cos', '/kodo', '/uss']) {
    const top = (await apiGet('/api/files?path=' + encodeURIComponent(m), HEADERS)).entries || []
    for (const e of top.slice(0, 15)) {
      if (!e.isDir) return e
      const inner = (await apiGet('/api/files?path=' + encodeURIComponent(e.path), HEADERS)).entries || []
      const f = inner.find(x => !x.isDir)
      if (f) return f
    }
  }
  return null
}
let CLOUD_FILE = null
try { CLOUD_FILE = await findCloudFile() } catch (err) { console.log('WARN  查找云端文件失败：' + err.message) }

await fs.mkdir(FIXTURE, { recursive: true })
await fs.writeFile(path.join(FIXTURE, FILE_NAME), CONTENT)
await fs.mkdir(OUT, { recursive: true })

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-dllink-ui-'))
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
  console.log('  截图 →', file)
}
const modalText = () => js(`(() => {
  const m = [...document.querySelectorAll('.modal')].find(x => x.textContent.includes('复制下载链接'))
  return m ? m.textContent.replace(/\\s+/g, ' ').trim() : ''
})()`)

await send('Page.enable')
await send('Runtime.enable')
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `
    window.__cap = {};
    window.__copies = [];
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
      // headless 里由 JS 触发的 click 不算用户手势，clipboard.writeText 会被浏览器拒绝。
      // 这里用桩模拟「复制成功」并记录内容，验证的是界面逻辑而非浏览器权限。
      try {
        const clip = navigator.clipboard;
        if (clip) {
          Object.defineProperty(clip, 'writeText', {
            configurable: true,
            value: async t => { window.__copies.push(String(t)); }
          });
        }
      } catch (e) {}
      try {
        const exec = document.execCommand.bind(document);
        document.execCommand = function (cmd, ...rest) {
          if (cmd === 'copy') {
            const el = document.activeElement;
            if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')) window.__copies.push(el.value);
            return true;
          }
          return exec(cmd, ...rest);
        };
      } catch (e) {}
    })();
  `
})

async function login() {
  await waitFor(`document.querySelector('.login-submit')`, '登录页就绪', 25000)
  const hasCaptcha = await js(`!!document.querySelector('#captcha')`)
  let answer = ''
  if (hasCaptcha) {
    await waitFor(`Object.keys(window.__cap || {}).length > 0`, '验证码挑战就绪', 20000)
    answer = await js(`(() => { const k = Object.keys(window.__cap); return window.__cap[k[k.length - 1]] })()`)
  }
  await js(`(() => {
    const set = (sel, v) => { const el = document.querySelector(sel); if (!el) return; el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })) }
    set('#user', 'admin'); set('#pwd', 'admin123'); set('#captcha', ${JSON.stringify(answer)}); return true
  })()`)
  await sleep(150)
  await js(`document.querySelector('.login-submit').click()`)
  await waitFor(`document.querySelector('.app-shell')`, '登录完成', 25000)
}

/** 右键某一行并点菜单里的指定动作。 */
async function openContext(name, label) {
  const ok = await js(`(() => {
    const row = [...document.querySelectorAll('.file-item')].find(x => (x.querySelector('.file-name')?.textContent || '').includes(${JSON.stringify(name)}))
    if (!row) return false
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 420, clientY: 300 }))
    return true
  })()`)
  await waitFor(`document.querySelector('.context-menu')`, '右键菜单打开')
  const clicked = await js(`(() => {
    const b = [...document.querySelectorAll('.context-menu .popover-item')].find(x => x.textContent.trim().includes(${JSON.stringify(label)}))
    if (!b || b.disabled) return false
    b.click(); return true
  })()`)
  return { ok, clicked }
}
async function closeModal() {
  await js(`(() => { const ms = document.querySelectorAll('.modal'); const m = ms[ms.length - 1]; m?.querySelector('.modal-header .icon-btn')?.click(); return true })()`)
  await sleep(250)
}

console.log('打开页面并登录…')
await send('Page.navigate', { url: BASE })
await sleep(1200)
await login()
await sleep(800)

/* ---------- 1. 文件夹上两个入口都应禁用 ---------- */
await js(`(() => {
  const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('本地存储'))
  if (b) b.click(); return !!b
})()`)
await sleep(700)
const folderRow = await js(`(() => {
  const row = [...document.querySelectorAll('.file-item')].find(x => (x.querySelector('.file-name')?.textContent || '').includes(${JSON.stringify(DIR_NAME)}))
  if (!row) return null
  row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 420, clientY: 300 }))
  return true
})()`)
check('测试目录已出现在列表', !!folderRow)
await waitFor(`document.querySelector('.context-menu')`, '右键菜单打开')
const folderMenu = await js(`(() => [...document.querySelectorAll('.context-menu .popover-item')]
  .filter(x => /复制下载链接|获取下载链接/.test(x.textContent)).map(b => ({ text: b.textContent.trim(), disabled: b.disabled })))()`)
check('右键菜单同时有「复制下载链接」和「获取下载链接」', folderMenu.length === 2, JSON.stringify(folderMenu))
check('文件夹上两个入口都禁用', folderMenu.length === 2 && folderMenu.every(x => x.disabled === true), JSON.stringify(folderMenu))
await shot('dllink-01-folder-disabled')

await js(`document.querySelector('.pop-scrim')?.click()`)
await sleep(200)
await js(`(() => {
  const row = [...document.querySelectorAll('.file-item')].find(x => (x.querySelector('.file-name')?.textContent || '').includes(${JSON.stringify(DIR_NAME)}))
  row?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return !!row
})()`)
await sleep(800)
check('已进入测试目录', await js(`document.querySelector('.breadcrumb')?.textContent.includes(${JSON.stringify(DIR_NAME)}) || document.body.textContent.includes(${JSON.stringify(FILE_NAME)})`))

/* ---------- 2. 本地文件：对话框只有一张卡 ---------- */
const fileRow = await js(`(() => {
  const row = [...document.querySelectorAll('.file-item')].find(x => (x.querySelector('.file-name')?.textContent || '').includes(${JSON.stringify(FILE_NAME)}))
  if (!row) return null
  row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 420, clientY: 300 }))
  return true
})()`)
check('测试文件已出现', !!fileRow)
await waitFor(`document.querySelector('.context-menu')`, '文件右键菜单打开')
const fileMenu = await js(`(() => [...document.querySelectorAll('.context-menu .popover-item')]
  .filter(x => /复制下载链接|获取下载链接/.test(x.textContent)).map(b => ({ text: b.textContent.trim(), disabled: b.disabled })))()`)
check('文件上两个入口都可用', fileMenu.length === 2 && fileMenu.every(x => x.disabled === false), JSON.stringify(fileMenu))
await js(`(() => { const b = [...document.querySelectorAll('.context-menu .popover-item')].find(x => x.textContent.trim() === '获取下载链接'); b?.click(); return !!b })()`)
await waitFor(`[...document.querySelectorAll('.modal')].some(m => m.textContent.includes('复制下载链接'))`, '下载链接对话框打开')
await sleep(400)

const text = await modalText()
check('对话框明确说明「不需要登录」', text.includes('不需要登录'))
check('提示无需账号/提取码、隐藏加密也可', text.includes('不用账号') && text.includes('加密目录'))
const presets = await js(`[...document.querySelectorAll('.modal .share-chip')].map(b => b.textContent.trim())`)
check('提供 1 小时 / 1 天 / 7 天 / 30 天 / 永久', ['1 小时', '1 天', '7 天', '30 天', '永久有效'].every(x => presets.includes(x)), presets.join(' / '))
check('默认选中 7 天', await js(`(() => { const b = [...document.querySelectorAll('.modal .share-chip')].find(x => x.textContent.trim() === '7 天'); return !!b?.classList.contains('active') })()`))
check('主按钮是「生成并复制下载链接」一步到位', await js(`[...document.querySelectorAll('.modal button')].some(b => b.textContent.includes('生成并复制下载链接'))`))
check('本地文件只有 1 张链接卡片', await js(`document.querySelectorAll('.modal .dl-card').length === 1`))
check('本地文件没有 CDN 卡片', await js(`!document.querySelector('.modal .dl-card-cdn')`))
check('本地文件明确说明「没有 CDN 直链」', (await modalText()).includes('本地存储没有 CDN 直链'))
await shot('dllink-02-dialog')

/* ---------- 3. 一键生成并复制 ---------- */
await js(`(() => { const b = [...document.querySelectorAll('.modal button')].find(x => x.textContent.includes('生成并复制下载链接')); b?.click(); return !!b })()`)
await waitFor(`document.querySelector('.modal .dl-card input[aria-label="默认下载链接"]')`, '生成结果出现', 25000)
await sleep(500)
const localUrl = await js(`document.querySelector('.modal .dl-card input[aria-label="默认下载链接"]')?.value || ''`)
check('生成了 /fd/ 完整地址', /^http:\/\/localhost:5052\/fd\/[A-Za-z0-9_-]{40,}$/.test(localUrl), localUrl)
check('生成按钮同时完成了复制', await js(`(window.__copies || []).some(t => t.indexOf('/fd/') >= 0)`), await js(`(window.__copies || []).length + ' 次复制'`))
const localState = await js(`(() => {
  const m = [...document.querySelectorAll('.modal')].find(x => x.textContent.includes('复制下载链接'))
  return {
    hasQr: !!m?.querySelector('.dl-qr img'),
    hasTry: !!m?.querySelector('a[href^="http"]'),
    hasRevoke: [...(m?.querySelectorAll('button') || [])].some(b => b.textContent.includes('撤销')),
    cards: m?.querySelectorAll('.dl-card').length,
    copyAll: [...(m?.querySelectorAll('button') || [])].some(b => b.textContent.includes('一次复制两条链接'))
  }
})()`)
check('结果里有二维码 / 试下载 / 撤销', localState.hasQr && localState.hasTry && localState.hasRevoke, JSON.stringify(localState))
check('本地不出现「一次复制两条链接」', localState.copyAll === false)
check('对话框不再显示「此文件已有的链接」历史区', await js(`(() => { const m = [...document.querySelectorAll('.modal')].find(x => x.textContent.includes('复制下载链接')); return !m?.querySelector('.dl-history') && !m?.querySelector('.dl-item') && !m?.textContent.includes('此文件已有的链接') })()`))
await shot('dllink-03-generated')

const anon = await fetch(localUrl)
const anonBody = await anon.text()
check('无 Cookie / 无 Authorization 直接下载成功', anon.status === 200 && anonBody === CONTENT, `status ${anon.status}`)
check('响应强制下载（attachment）', /^attachment;/.test(anon.headers.get('content-disposition') || ''))
check('链接不含登录相关参数', !/[?&](token|auth|pwd)=/i.test(localUrl))

/* ---------- 4. 撤销 ---------- */
await js(`(() => { const m = [...document.querySelectorAll('.modal')].find(x => x.textContent.includes('复制下载链接')); const b = [...(m?.querySelectorAll('.dl-card button') || [])].find(x => x.textContent.trim() === '撤销'); b?.click(); return !!b })()`)
await sleep(700)
check('撤销后主卡片回到未生成状态', await js(`!!([...document.querySelectorAll('.modal button')].find(b => b.textContent.includes('生成并复制下载链接')))`))
check('撤销后不残留链接地址、也不出现历史列表', await js(`(() => { const m = [...document.querySelectorAll('.modal')].find(x => x.textContent.includes('复制下载链接')); return !m?.querySelector('input[aria-label="默认下载链接"]') && !m?.querySelector('.dl-history') && !m?.querySelector('.dl-item') })()`))
const afterRevoke = await fetch(localUrl)
check('撤销后链接立即失效', afterRevoke.status === 410, `status ${afterRevoke.status}`)
await shot('dllink-04-revoked')
await closeModal()

/* ---------- 5. 右键「复制下载链接」不弹窗、不重复签发 ---------- */
const before = HEADERS ? (await apiGet('/api/share/download-links?path=' + encodeURIComponent('/' + DIR_NAME + '/' + FILE_NAME), HEADERS)).items || [] : []
await openContext(FILE_NAME, '复制下载链接')
await sleep(900)
check('一键复制不会弹出对话框', await js(`![...document.querySelectorAll('.modal')].some(m => m.textContent.includes('复制下载链接'))`))
check('一键复制把 /fd/ 地址写入剪贴板', await js(`(window.__copies || []).filter(t => t.indexOf('/fd/') >= 0).length >= 2`))
check('一键复制给出成功提示', (await js(`document.body.textContent`)).includes('下载链接已复制'))
await openContext(FILE_NAME, '复制下载链接')
await sleep(900)
const after = HEADERS ? (await apiGet('/api/share/download-links?path=' + encodeURIComponent('/' + DIR_NAME + '/' + FILE_NAME), HEADERS)).items || [] : []
if (HEADERS) check('连点两次只签发 1 条新链接（复用缓存）', after.length - before.length === 1, `${before.length} → ${after.length}`)

/* 再次打开对话框：应直接看到刚才一键复制生成的那条 */
await openContext(FILE_NAME, '获取下载链接')
await waitFor(`[...document.querySelectorAll('.modal')].some(m => m.textContent.includes('复制下载链接'))`, '对话框再次打开')
await sleep(400)
check('一键复制过的链接在对话框里直接可见', await js(`(() => { const v = document.querySelector('.modal .dl-card input[aria-label="默认下载链接"]')?.value || ''; return v.indexOf('/fd/') >= 0 })()`))
await closeModal()

/* ---------- 5b. 分享对话框里不再有直链功能 ---------- */
await openContext(FILE_NAME, '生成分享链接')
await waitFor(`[...document.querySelectorAll('.modal')].some(m => m.textContent.includes('创建分享链接'))`, '分享对话框打开')
await sleep(300)
const shareState = await js(`(() => {
  const m = [...document.querySelectorAll('.modal')].find(x => x.textContent.includes('创建分享链接'))
  const t = m ? m.textContent.replace(/\\s+/g, ' ') : ''
  return {
    tabs: m?.querySelectorAll('.share-tabs').length || 0,
    hasDirectTab: t.includes('直链'),
    hasDirectUrl: t.includes('/d/'),
    hasCreate: !!(m && [...m.querySelectorAll('button')].some(b => b.textContent.includes('创建分享链接'))),
    pointsToDownloadLink: t.includes('获取下载链接')
  }
})()`)
check('分享对话框没有「直链」页签', shareState.tabs === 0 && !shareState.hasDirectTab, JSON.stringify(shareState))
check('分享对话框不再产生 /d/ 裸直链', !shareState.hasDirectUrl)
check('分享链接创建入口仍在', shareState.hasCreate)
check('分享对话框把免登录下载引导到「获取下载链接」', shareState.pointsToDownloadLink)
await shot('dllink-07-share-dialog')
await closeModal()

/* ---------- 6. 云端文件：两张卡片 + 自定义域名 ---------- */
if (!CLOUD_FILE) {
  console.log('SKIP  云端 CDN 卡片验证（当前没有可用的云端文件）')
} else {
  const segs = CLOUD_FILE.path.split('/').filter(Boolean)
  const mountName = { oss: '阿里云存储', cos: '腾讯云存储', kodo: '七牛云存储', uss: '又拍云存储' }[segs[0]] || ''
  await js(`(() => { const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes(${JSON.stringify(mountName)})); if (b) b.click(); return !!b })()`)
  await sleep(1000)
  let navigated = true
  for (const seg of segs.slice(1, -1)) {
    const ok = await js(`(() => {
      const row = [...document.querySelectorAll('.file-item')].find(x => (x.querySelector('.file-name')?.textContent || '').trim() === ${JSON.stringify(seg)})
      if (!row) return false
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true
    })()`)
    if (!ok) { navigated = false; break }
    await sleep(700)
  }
  check('已导航到云端文件所在目录', navigated, CLOUD_FILE.path)
  if (navigated) {
    await openContext(CLOUD_FILE.name, '获取下载链接')
    await waitFor(`document.querySelector('.modal .dl-card-cdn')`, 'CDN 卡片出现', 25000)
    await sleep(500)
    const cloud = await js(`(() => {
      const m = [...document.querySelectorAll('.modal')].find(x => x.textContent.includes('复制下载链接'))
      const cdn = m?.querySelector('.dl-card-cdn')
      return {
        cards: m?.querySelectorAll('.dl-card').length,
        url: cdn?.querySelector('input[aria-label="CDN 直链下载"]')?.value || '',
        head: (cdn?.querySelector('.dl-card-head')?.textContent || '').replace(/\\s+/g, ' ').trim(),
        note: (cdn?.querySelector('.dl-card-note')?.textContent || '').replace(/\\s+/g, ' ').trim(),
        copyAll: [...(m?.querySelectorAll('button') || [])].some(b => b.textContent.includes('一次复制两条链接')),
        defaultUrl: m?.querySelector('input[aria-label="默认下载链接"]')?.value || ''
      }
    })()`)
    check('云存储有「默认下载链接」和「CDN 直链下载」两张卡', cloud.cards === 2, `${cloud.cards} 张`)
    check('CDN 卡片标明服务商与自定义域名', /CDN 直链下载/.test(cloud.head) && /自定义域名/.test(cloud.head), cloud.head)
    let cdnHost = ''
    try { cdnHost = new URL(cloud.url).host } catch { /* 下方断言会报出空地址 */ }
    check('CDN 地址用自定义域名而非厂商默认域名', /^https:\/\//.test(cloud.url) && !!cdnHost && !/aliyuncs\.com|myqcloud\.com|clouddn\.com|upaiyun\.com/.test(cdnHost), cloud.url.slice(0, 120))
    check('CDN 说明写明不经过本站、无法单独撤销', cloud.note.includes('不经过本站') && cloud.note.includes('撤销'), cloud.note.slice(0, 70))
    check('云端出现「一次复制两条链接」', cloud.copyAll === true)
    await shot('dllink-06-cloud-cdn')

    const cdnAnon = await fetch(cloud.url, { headers: { Range: 'bytes=0-0' } })
    try { await cdnAnon.body?.cancel() } catch { /* 已关闭 */ }
    check('CDN 直链无需登录即可读取', cdnAnon.ok, `status ${cdnAnon.status}`)

    // 一次复制两条：剪贴板里两段都在
    await js(`(() => { const b = [...document.querySelectorAll('.modal button')].find(x => x.textContent.includes('一次复制两条链接')); b?.click(); return !!b })()`)
    await sleep(500)
    check('一次复制两条链接包含 /fd/ 与 CDN 地址', await js(`(() => { const t = (window.__copies || []).slice(-1)[0] || ''; return t.includes('/fd/') && t.includes('https://') && t.includes('CDN 直链下载') })()`))

    /* ---------- 7. 手机视口 ---------- */
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    await sleep(500)
    const mobile = await js(`(() => {
      const m = [...document.querySelectorAll('.modal')].find(x => x.textContent.includes('复制下载链接'))
      const r = m?.getBoundingClientRect()
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        modalWidth: r ? Math.round(r.width) : 0,
        viewport: window.innerWidth,
        cards: m?.querySelectorAll('.dl-card').length
      }
    })()`)
    check('手机视口无横向溢出', mobile.overflow <= 1, `${mobile.overflow}px`)
    check('对话框宽度适配手机', mobile.modalWidth > 0 && mobile.modalWidth <= mobile.viewport, `${mobile.modalWidth}/${mobile.viewport}`)
    check('手机端两张卡片都在', mobile.cards === 2)
    await shot('dllink-05-phone')
  }
}

const pass = results.filter(r => r.ok).length
console.log(`\n${pass}/${results.length} 通过`)
ws.close()
chrome.kill()
await fs.rm(FIXTURE, { recursive: true, force: true })
if (pass !== results.length) {
  console.log('失败项：' + results.filter(r => !r.ok).map(r => r.name).join('、'))
  process.exitCode = 1
}
