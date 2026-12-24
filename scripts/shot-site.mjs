/**
 * 官网配图生成：用隔离的数据目录起一个临时实例，造一批个人场景样例，
 * 再通过无头 Chrome 截出亮色 / 暗色 / 分享记录 / 手机端 / 登录页 / 部署状态。
 *
 * 为什么单独写：docs/screenshot-login.png 之外，官网其余配图还是旧版单栏登录页与
 * 两家云存储时代的侧边栏。官网要反映当前产品（四家云存储、部署体检、新登录页），
 * 图必须与代码同源，否则改完界面官网继续挂着旧图。
 *
 * 隔离原则：数据目录、配置库全部落在系统临时目录，不碰项目里的 clouddrive_data 与
 * config/clouddrive.db；结束后删掉临时目录与进程。
 *
 * 运行：node scripts/shot-site.mjs
 * 前置：需要本机 Chrome（路径见 CHROME）；sharp 已随 npm install 安装。
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs/promises'
import fss from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PORT = 5077
const BASE = `http://127.0.0.1:${PORT}`
const OUT = path.resolve('../clouddrive.ewbang.com/assets/img')
const ADMIN = { user: 'admin', pass: 'SiteShot#2026' }
const sleep = ms => new Promise(r => setTimeout(r, ms))

/**
 * 用 node:http 而不是 fetch 访问本地实例。
 * 这台机器上 http_proxy 指向本地代理服务，运行时又把 undici 的全局 dispatcher 换成了
 * 代理代理，导致 fetch('http://127.0.0.1:...') 一律 "fetch failed"，而 curl 正常。
 * 环境变量删掉也不生效（dispatcher 在进程启动时就绑定了），所以统一走裸 http。
 */
function req(port, method, pathname, { body, token, timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const r = http.request({
      host: '127.0.0.1', port, path: pathname, method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      timeout
    }, res => {
      let buf = ''
      res.setEncoding('utf8')
      res.on('data', d => { buf += d })
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(buf) } catch { /* 非 JSON 就留 null */ }
        resolve({ status: res.statusCode, json, text: buf })
      })
    })
    r.on('error', reject)
    r.on('timeout', () => r.destroy(new Error('请求超时 ' + pathname)))
    if (payload) r.write(payload)
    r.end()
  })
}
const api = (method, p, opts) => req(PORT, method, p, opts)

const TMP = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-site-shot-'))
const DATA = path.join(TMP, 'data')
const CONF = path.join(TMP, 'config')
await fs.mkdir(DATA, { recursive: true })
await fs.mkdir(CONF, { recursive: true })

/* ============================ 1. 造样例文件 ============================ */

/** 极简「风景」：天空渐变 + 太阳 + 远近两层山，用来做缩略图，避免灰块 */
function sceneSvg({ sky1, sky2, sun, far, near, water }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800">
  <defs>
    <linearGradient id="s" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${sky1}"/><stop offset="1" stop-color="${sky2}"/>
    </linearGradient>
    <linearGradient id="w" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${water}" stop-opacity=".85"/><stop offset="1" stop-color="${water}" stop-opacity=".35"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="800" fill="url(#s)"/>
  <circle cx="880" cy="230" r="86" fill="${sun}" opacity=".92"/>
  <path d="M0 520 L260 380 L520 520 L740 430 L980 540 L1200 470 L1200 800 L0 800Z" fill="${far}" opacity=".55"/>
  <path d="M0 620 L200 540 L430 630 L680 560 L900 650 L1200 580 L1200 800 L0 800Z" fill="${near}"/>
  <path d="M0 690 L1200 690 L1200 800 L0 800Z" fill="url(#w)"/>
</svg>`
}

const SCENES = [
  { file: '2024 西湖.jpg', c: { sky1: '#f9d7a4', sky2: '#f3a4a0', sun: '#fff3c4', far: '#7a5a72', near: '#3f3350', water: '#c98a8f' } },
  { file: '海边日落.jpg', c: { sky1: '#ffd6a0', sky2: '#ef8093', sun: '#fff0b8', far: '#87566a', near: '#402f47', water: '#d99a8c' } },
  { file: '露营的夜晚.jpg', c: { sky1: '#1b2a4a', sky2: '#3d5a86', sun: '#e9f2ff', far: '#243354', near: '#131d33', water: '#2f4a73' } },
  { file: '家里的小猫.jpg', c: { sky1: '#f5e6cf', sky2: '#e8c9a8', sun: '#fff6e0', far: '#b98f6a', near: '#7c5941', water: '#d9b48f' } },
  { file: '毕业那天.jpg', c: { sky1: '#cfe6ff', sky2: '#9fc6ea', sun: '#fffbe8', far: '#6f93b8', near: '#3f5f80', water: '#a8c8e4' } },
  { file: '生日蛋糕.jpg', c: { sky1: '#ffe1ee', sky2: '#f8b6cf', sun: '#fff3f8', far: '#cf8aa9', near: '#8d5673', water: '#eab4c9' } }
]

async function buildFixture() {
  const sharp = (await import('sharp')).default

  for (const s of SCENES) {
    const jpg = await sharp(Buffer.from(sceneSvg(s.c))).jpeg({ quality: 82 }).toBuffer()
    await fs.writeFile(path.join(DATA, s.file), jpg)
  }

  // 文件夹（个人场景，名字要口语化，不要「项目资料/归档」这种工作语气）
  const dirs = ['2024 旅行照片', '影视收藏', '学习资料', '给朋友的文件']
  for (const d of dirs) await fs.mkdir(path.join(DATA, d), { recursive: true })
  await fs.writeFile(path.join(DATA, '2024 旅行照片', '西湖-清晨.jpg'),
    await sharp(Buffer.from(sceneSvg({ sky1: '#dff0f7', sky2: '#a9cfe4', sun: '#ffffff', far: '#7fa3b8', near: '#4d7188', water: '#bcd8e8' }))).jpeg().toBuffer())

  // 文档：一个自洽的最小 PDF（能被预览器打开，不是空壳）
  const pdf = makePdf('学习笔记 · 存储与备份', [
    '一、照片放在本地硬盘，容量大、一次性投入',
    '二、影视与备份放对象存储，按量付费更便宜',
    '三、重要文件至少保留两份，其中一份在异地'
  ])
  await fs.writeFile(path.join(DATA, '学习笔记.pdf'), pdf)
  await fs.writeFile(path.join(DATA, '待办清单.md'),
    '# 这周要做的\n\n- [x] 把手机照片导进网盘\n- [ ] 给爸妈建一个只读账号\n- [ ] 周末备份到移动硬盘\n')
  await fs.writeFile(path.join(DATA, '影视收藏', '旅行 vlog.mp4'), Buffer.alloc(1024 * 900, 0x20))
  await fs.writeFile(path.join(DATA, '给朋友的文件', '露营素材.zip'), Buffer.alloc(1024 * 640, 0x20))

  // 时间拉开一点，列表排序看起来自然
  const base = Date.now() - 6 * 86400000
  const all = [...SCENES.map(s => s.file), '学习笔记.pdf', '待办清单.md']
  for (let i = 0; i < all.length; i++) {
    const t = new Date(base + i * 7 * 3600000)
    await fs.utimes(path.join(DATA, all[i]), t, t).catch(() => {})
  }
}

/** 最小可用的单页 PDF：中文用 Helvetica 会缺字，这里只求结构合法、尺寸正确 */
function makePdf(title, lines) {
  const esc = s => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
  const content = [
    'BT /F1 20 Tf 60 760 Td (' + esc(title) + ') Tj ET',
    ...lines.map((l, i) => `BT /F1 12 Tf 60 ${720 - i * 26} Td (${esc(l)}) Tj ET`)
  ].join('\n')
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = []
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(pdf))
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  offsets.forEach(o => { pdf += String(o).padStart(10, '0') + ' 00000 n \n' })
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

/* ============================ 2. 起临时服务 ============================ */

console.log('==> 造样例文件')
await buildFixture()

console.log('==> 启动临时实例', `:${PORT}`)
const server = spawn(process.execPath, ['server/index.js'], {
  cwd: path.resolve('.'),
  env: {
    ...process.env,
    PORT: String(PORT),
    NODE_ENV: 'development',   // 回显验证码答案，截图脚本才能自动登录
    DATA_ROOT: DATA,
    DB_PATH: path.join(CONF, 'clouddrive.db'),
    // 旧版网页端配置（含 OSS 凭据）在首次启动时会被迁移进 DB。不隔离这个路径，
    // 临时实例就会把项目里 config/runtime.json 的真实阿里云配置搬进来，
    // 侧边栏与左下角随之显示真实桶容量。指向临时目录即可绕开迁移源。
    RUNTIME_SETTINGS_PATH: path.join(CONF, 'runtime.json'),
    METADATA_PATH: path.join(CONF, 'metadata.json'),
    CONFIG_PATH: path.resolve('config.yaml'),
    ADMIN_USERNAME: ADMIN.user,
    ADMIN_PASSWORD: ADMIN.pass,
    JWT_SECRET: 'a'.repeat(64),
    SHARE_SECRET: 'b'.repeat(64),
    TRUST_PROXY: 'false',
    // 清空云存储凭据：.env 里配的是真实阿里云桶，挂上之后侧边栏与左下角会显示
    // 真实的桶容量（截图里出现了「已用 216 GB / 299 GB」）。官网配图不应该带出
    // 任何真实账号数据，这里显式传空串覆盖 .env（loadDotEnv 只在未定义时才填）。
    OSS_ACCESS_KEY_ID: '', OSS_ACCESS_KEY_SECRET: '', OSS_ENDPOINT: '', OSS_BUCKET: '', OSS_DOMAIN: '',
    COS_SECRET_ID: '', COS_SECRET_KEY: '', COS_BUCKET: '', COS_REGION: '', COS_DOMAIN: '',
    KODO_ACCESS_KEY: '', KODO_SECRET_KEY: '', KODO_BUCKET: '', KODO_DOMAIN: '',
    USS_OPERATOR: '', USS_PASSWORD: '', USS_SERVICE: ''
  },
  stdio: ['ignore', 'pipe', 'pipe']
})
let serverLog = ''
server.stdout.on('data', d => { serverLog += d.toString() })
server.stderr.on('data', d => { serverLog += d.toString() })

async function waitServer() {
  for (let i = 0; i < 100; i++) {
    try { if ((await api('GET', '/health')).status === 200) return } catch { /* 等 */ }
    await sleep(250)
  }
  throw new Error('服务未启动：\n' + serverLog.slice(-800))
}
await waitServer()
console.log('    服务就绪')

/* ============================ 3. 造分享记录 ============================ */

async function seedShares() {
  const cap = (await api('GET', '/api/auth/captcha')).json
  const login = (await api('POST', '/api/auth/login', {
    body: { username: ADMIN.user, password: ADMIN.pass, captchaId: cap.id, captchaCode: cap.devAnswer }
  })).json
  const token = login?.accessToken
  if (!token) throw new Error('造分享记录时登录失败：' + JSON.stringify(login).slice(0, 200))

  // 分享记录走 /api/shares（落库、带提取码与浏览量）；/api/share/link 只签发直链不留记录。
  const plan = [
    ['/2024 西湖.jpg', 7, true],
    ['/毕业那天.jpg', null, true],
    ['/学习笔记.pdf', 1, false],
    ['/影视收藏/旅行 vlog.mp4', null, true],
    ['/给朋友的文件/露营素材.zip', 30, false]
  ]
  let created = 0
  for (const [p, days, requireCode] of plan) {
    const res = await api('POST', '/api/shares', {
      token,
      body: {
        path: p, requireCode,
        ...(days ? { expireMode: 'days', expireDays: days } : { expireMode: 'forever' })
      }
    })
    if (res.status === 200 || res.status === 201) created++
    else console.log('    分享创建失败', p, res.status, res.text.slice(0, 120))
  }
  console.log(`    分享记录已生成 ${created}/${plan.length} 条`)
  if (created === 0) throw new Error('分享记录一条都没建成，分享记录页会是空状态')
}
await seedShares()

/* ============================ 4. 无头 Chrome ============================ */

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-shot-prof-'))
await fs.mkdir(OUT, { recursive: true })
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=9350`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--disable-extensions', '--window-size=1440,900',
  // 这台机器设了系统级 http_proxy，无头 Chrome 会把 127.0.0.1 也送进代理，
  // 页面直接打不开（表现为登录表单一直不出现）。截图只访问本机，直连即可。
  '--no-proxy-server', '--proxy-bypass-list=*',
  'about:blank'
], { stdio: 'ignore' })

async function waitDevtools() {
  for (let i = 0; i < 60; i++) {
    try { if ((await req(9350, 'GET', '/json/version')).status === 200) return } catch { /* 等 */ }
    await sleep(200)
  }
  throw new Error('Chrome DevTools 未就绪')
}
await waitDevtools()
const targets = (await req(9350, 'GET', '/json/list')).json
const page = targets.find(t => t.type === 'page')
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
  // 超时把当前页面状态带出来，不然只看到一句「等待超时」，无从判断是没加载还是选择器变了
  const info = await js(`JSON.stringify({ url: location.href, title: document.title, body: (document.body && document.body.innerText || '').slice(0, 200) })`).catch(() => '{}')
  throw new Error('等待超时：' + label + '\n页面状态：' + info)
}

await send('Page.enable')
await send('Runtime.enable')
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `
    window.__cap = {};
    window.__errs = [];
    window.addEventListener('error', e => window.__errs.push('' + (e.message || '')));
    window.addEventListener('unhandledrejection', e => window.__errs.push('' + (e.reason && e.reason.message || '')));
    const orig = window.fetch;
    window.fetch = function (...args) {
      return orig.apply(this, args).then(res => {
        const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
        if (url.indexOf('/api/auth/captcha') >= 0 && res.ok) {
          res.clone().json().then(d => { if (d && d.devAnswer) window.__cap[d.id] = d.devAnswer; }).catch(() => {});
        }
        return res;
      });
    };
  `
})

async function shot(name, { width = 1440, height = 900, scale = 1 } = {}) {
  await send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: scale, mobile: width < 600
  })
  await sleep(450)
  const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  const file = path.join(OUT, name)
  // PNG 量化压缩：UI 截图色域窄，调色板化后体积能小一半以上，肉眼几乎无差
  const sharp = (await import('sharp')).default
  await sharp(Buffer.from(data, 'base64')).png({ compressionLevel: 9, palette: true, quality: 88 }).toFile(file)
  const st = await fs.stat(file)
  console.log(`    截图 → ${name}（${(st.size / 1024).toFixed(0)}KB）`)
}

/* ============================ 5. 截图 ============================ */

console.log('==> 截图')
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
await send('Page.navigate', { url: BASE + '/' })

// 5.1 登录页（登录前）
await waitFor(`document.querySelector('#user')`, '登录表单渲染')
await sleep(900)   // 等验证码图片栅格化
await shot('login.png')
const errsBefore = await js('window.__errs.length')

// 5.2 登录
const capId = await js(`Object.keys(window.__cap)[0] || ''`)
const capCode = await js(`window.__cap[Object.keys(window.__cap)[0]] || ''`)
if (!capId) throw new Error('没拿到验证码答案，确认 NODE_ENV=development')

// 直接改 input.value 再派发 input 事件在本项目的登录框上不生效（提交按钮始终 disabled），
// 走 CDP 的真实输入：先清空并聚焦，再用 Input.insertText 打字。
async function typeInto(sel, text) {
  await js(`(function () {
    const el = document.querySelector(${JSON.stringify(sel)});
    el.value = '';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.focus();
  })()`)
  await send('Input.insertText', { text })
  await sleep(80)
}
await typeInto('#user', ADMIN.user)
await typeInto('#pwd', ADMIN.pass)
await typeInto('#captcha', capCode)
const canSubmit = await js(`!document.querySelector('.login-submit').disabled`)
if (!canSubmit) {
  const state = await js(`JSON.stringify({
    user: document.querySelector('#user').value,
    pwd: (document.querySelector('#pwd') || {}).value,
    captcha: (document.querySelector('#captcha') || {}).value,
    hint: (document.querySelector('.captcha-hint') || {}).textContent
  })`)
  throw new Error('登录按钮仍不可点：' + state)
}
await js(`document.querySelector('.login-submit').click()`)
await waitFor(`document.querySelector('.sidebar') || document.querySelector('.file-explorer') || document.querySelector('.app-shell')`, '登录进入主界面', 30000)
await sleep(1600)

/** 点侧边栏导航项（按可见文字匹配，避免依赖 class 顺序） */
async function clickNav(text) {
  const hit = await js(`(function () {
    const el = Array.from(document.querySelectorAll('.nav-item, .settings-nav-item'))
      .find(n => (n.textContent || '').trim().includes(${JSON.stringify(text)}));
    if (el) { el.click(); return true }
    return false
  })()`)
  if (!hit) throw new Error('找不到导航项：' + text)
  await sleep(1200)
}

// 5.3 亮色网格（根目录）
await clickNav('本地存储')
await js(`
  Array.from(document.querySelectorAll('button')).forEach(b => {
    const t = (b.getAttribute('title') || '') + (b.getAttribute('aria-label') || '');
    if (/网格/.test(t)) b.click();
  })
`)
await sleep(900)
await shot('files-light.png')

// 5.4 分享记录（保持亮色）
await clickNav('分享记录')
await shot('shares.png')

// 5.5 部署状态（设置 → 系统 → 部署状态）
// 这张只落 shots/ 供本地参考，不进官网：临时实例跑在 127.0.0.1 + 调试模式，
// 面板会如实标黄「未加密」「调试运行」「本机地址」，放上官网反而像没配好。
await clickNav('站点设置')
try {
  await clickNav('部署状态')
  const rendered = await js(`!!document.querySelector('.dep-summary, .dep-metric, [class*="dep-"]')`)
  if (rendered) {
    const { data } = await send('Page.captureScreenshot', { format: 'png' })
    await fs.mkdir(path.resolve('shots'), { recursive: true })
    await fs.writeFile(path.resolve('shots/deploy-panel.png'), Buffer.from(data, 'base64'))
    console.log('    截图 → shots/deploy-panel.png（本地参考，不进官网）')
  } else {
    console.log('    部署状态面板未渲染，跳过')
  }
} catch (e) { console.log('    部署状态截图跳过：', e.message) }

// 关掉设置面板（Esc），回到文件页再做暗色
await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
await sleep(700)

// 5.6 暗色 + 列表视图
await js(`document.documentElement.dataset.theme = 'dark'`)
await clickNav('本地存储')
await js(`
  Array.from(document.querySelectorAll('button')).forEach(b => {
    const t = (b.getAttribute('title') || '') + (b.getAttribute('aria-label') || '');
    if (/列表/.test(t)) b.click();
  })
`)
await sleep(1100)
await shot('files-dark.png')

// 5.7 手机端（回到亮色 + 网格）
await js(`document.documentElement.dataset.theme = 'light'`)
await clickNav('本地存储')
await js(`
  Array.from(document.querySelectorAll('button')).forEach(b => {
    const t = (b.getAttribute('title') || '') + (b.getAttribute('aria-label') || '');
    if (/网格/.test(t)) b.click();
  })
`)
await sleep(800)
await shot('mobile.png', { width: 390, height: 844, scale: 2 })

const errs = await js('window.__errs.length') - errsBefore
console.log(`==> 页面脚本错误：${errs} 条`)

/* ============================ 6. 收尾 ============================ */

ws.close()
chrome.kill()
server.kill('SIGTERM')
await sleep(600)
await fs.rm(TMP, { recursive: true, force: true }).catch(() => {})
await fs.rm(profile, { recursive: true, force: true }).catch(() => {})

console.log('==> 完成，输出目录：', OUT)
process.exit(errs > 0 ? 1 : 0)
