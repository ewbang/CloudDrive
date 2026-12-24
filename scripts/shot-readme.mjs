/**
 * README / 文档站配图生成：隔离实例 + 个人场景样例 + 无头 Chrome。
 *
 * 产出 docs/ 下的最新系统截图，覆盖登录、文件网格 / 列表、图片预览、全站搜索、
 * 分享记录、登录日志、站点设置、暗色主题与手机端。图与 public/ 里的前端产物同源，
 * 避免 README 继续挂旧版界面。
 *
 * 隔离原则：数据目录、配置库全部落在系统临时目录，不碰项目里的 clouddrive_data 与
 * config/clouddrive.db；结束后删掉临时目录与进程。
 *
 * 运行：npm run build && node scripts/shot-readme.mjs
 * 前置：本机 Chrome（路径见 CHROME）；sharp 已随 npm install 安装。
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs/promises'
import fss from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PORT = 5078
const BASE = `http://127.0.0.1:${PORT}`
const CDP_PORT = 9352
const OUT = path.resolve('docs')
const ADMIN = { user: 'admin', pass: 'ReadmeShot#2026' }
const sleep = ms => new Promise(r => setTimeout(r, ms))

/**
 * 用 node:http 而不是 fetch 访问本地实例。
 * 这台机器上 http_proxy 指向本地代理服务，运行时又把 undici 的全局 dispatcher 换成了
 * 代理代理，导致 fetch('http://127.0.0.1:...') 一律 "fetch failed"，而 curl 正常。
 * 环境变量删掉也不生效（dispatcher 在进程启动时就绑定了），所以统一走裸 http。
 */
function req(port, method, pathname, { body, token, headers: extra = {}, timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const r = http.request({
      host: '127.0.0.1', port, path: pathname, method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...extra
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

const TMP = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-readme-shot-'))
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
    NODE_ENV: 'development',
    CAPTCHA_DEV_REVEAL: '1',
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
    // 真实的桶容量（截图里出现了「已用 216 GB / 299 GB」）。文档配图不应该带出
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

/**
 * 造登录日志：失败也应留痕，否则日志页只有一行登录成功，指标卡与趋势图都太空。
 * 单次最多 4 条，低于 8 次失败锁定阈值；浏览器登录成功后计数清零，后面再补 4 条。
 */
const AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36'
]
async function seedLogs(round, offset) {
  let ok = 0
  for (let i = 0; i < 4; i++) {
    const cap = (await api('GET', '/api/auth/captcha')).json
    const res = await api('POST', '/api/auth/login', {
      body: { username: ADMIN.user, password: `wrong-${round}-${i}`, captchaId: cap.id, captchaCode: cap.devAnswer },
      headers: { 'User-Agent': AGENTS[(offset + i) % AGENTS.length] }
    })
    if (res.status === 401) ok++
    await sleep(180)
  }
  console.log(`    登录日志已补 ${ok}/4 条失败记录（第 ${round} 轮）`)
}
await seedLogs(1, 0)

async function seedLogsAfterLogin() { await seedLogs(2, 1) }

/* ============================ 4. 无头 Chrome ============================ */

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-shot-prof-'))
await fs.mkdir(OUT, { recursive: true })
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--disable-extensions', '--window-size=1440,900',
  // 这台机器设了系统级 http_proxy，无头 Chrome 会把 127.0.0.1 也送进代理，
  // 页面直接打不开（表现为登录表单一直不出现）。截图只访问本机，直连即可。
  '--no-proxy-server', '--proxy-bypass-list=*',
  'about:blank'
], { stdio: 'ignore' })

async function waitDevtools() {
  for (let i = 0; i < 60; i++) {
    try { if ((await req(CDP_PORT, 'GET', '/json/version')).status === 200) return } catch { /* 等 */ }
    await sleep(200)
  }
  throw new Error('Chrome DevTools 未就绪')
}
await waitDevtools()
const targets = (await req(CDP_PORT, 'GET', '/json/list')).json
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

/** 点侧边栏或设置面板的导航项（按可见文字匹配，避免依赖 class 顺序） */
async function clickNav(text) {
  const hit = await js(`(function () {
    const el = Array.from(document.querySelectorAll('.nav-item, .settings-nav-item'))
      .find(n => (n.textContent || '').trim().includes(${JSON.stringify(text)}));
    if (el) { el.click(); return true }
    return false
  })()`)
  if (!hit) throw new Error('找不到导航项：' + text)
  await sleep(900)
}

/** 切换文件视图：网格 / 列表 */
async function setView(label) {
  const hit = await js(`(function () {
    const buttons = Array.from(document.querySelectorAll('button'));
    const b = buttons.find(x => ((x.getAttribute('title') || '') + (x.getAttribute('aria-label') || '')).includes(${JSON.stringify(label)}));
    if (b) { b.click(); return true }
    return false
  })()`)
  if (!hit) throw new Error('找不到视图按钮：' + label)
  await sleep(700)
}

async function toggleTheme(want) {
  const cur = await js(`document.documentElement.dataset.theme || 'light'`)
  if (cur === want) return
  const hit = await js(`(() => { const b = document.querySelector('.theme-btn'); if (b) { b.click(); return true } return false })()`)
  if (!hit) await js(`document.documentElement.dataset.theme = ${JSON.stringify(want)}`)
  await sleep(450)
}

async function pressEscape() {
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await sleep(500)
}

// 5.1 登录页（登录前，最新简化版）
await waitFor(`document.querySelector('#user')`, '登录表单渲染')
await sleep(900)   // 等验证码图片栅格化
await shot('screenshot-login.png')
const errsBefore = await js('window.__errs.length')

// 5.2 登录：改 input.value 不触发 Vue 校验，走 CDP 真实输入
const capCode = await js(`window.__cap[Object.keys(window.__cap)[0]] || ''`)
if (!capCode) throw new Error('没拿到验证码答案，确认 NODE_ENV=development')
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
if (!(await js(`!document.querySelector('.login-submit').disabled`))) throw new Error('登录按钮仍不可点')
await js(`document.querySelector('.login-submit').click()`)
await waitFor(`document.querySelector('.app-shell')`, '登录进入主界面', 30000)
await sleep(1500)

// 5.3 文件网格
await clickNav('本地存储')
await setView('网格')
await waitFor(`document.querySelectorAll('.file-item').length > 0`, '文件卡片', 15000)
await sleep(500)
await shot('screenshot-files-grid.png')

// 5.4 图片预览
const previewOpened = await js(`(() => {
  const el = [...document.querySelectorAll('.file-item[data-path]')]
    .find(e => (e.dataset.path || '').endsWith('2024 西湖.jpg'));
  if (!el) return false;
  el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  return true
})()`)
if (previewOpened) {
  await waitFor(`document.querySelector('.drawer img.preview-media')`, '图片预览抽屉', 15000)
  await waitFor(`(() => { const i = document.querySelector('.drawer img.preview-media'); return i && i.complete && i.naturalWidth > 0 })()`, '预览图片加载', 15000)
  await sleep(400)
  await shot('screenshot-preview.png')
  await js(`document.querySelector('.drawer .icon-btn[title^="关闭"]')?.click()`)
  await sleep(500)
} else {
  console.log('    未找到样例图片，跳过预览截图')
}

// 5.5 文件列表
await setView('列表')
await waitFor(`document.querySelector('.file-list .file-item')`, '文件列表', 15000)
await shot('screenshot-files-list.png')

// 5.6 全站搜索
await js(`document.querySelector('.search-kbd').click()`)
await waitFor(`document.querySelector('.sp-input')`, '搜索面板', 15000)
await js(`(() => {
  const el = document.querySelector('.sp-input');
  el.value = '旅行';
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return true
})()`)
await waitFor(`document.querySelectorAll('.sp-row').length > 0`, '搜索结果', 15000)
await sleep(400)
await shot('screenshot-search.png')
await pressEscape()

// 5.7 分享记录
await clickNav('分享记录')
await waitFor(`document.querySelector('.share-page')`, '分享记录页', 15000)
await shot('screenshot-shares.png')

// 5.8 登录日志（再补 4 条失败记录，让指标卡与趋势图有内容）
await seedLogsAfterLogin()
await clickNav('登录日志')
await waitFor(`document.querySelector('.log-page')`, '登录日志页', 15000)
await waitFor(`document.querySelectorAll('.log-tr:not(.log-th)').length > 0`, '日志行', 15000)
await shot('screenshot-logs.png')

// 5.9 站点设置（常规）
await clickNav('站点设置')
await waitFor(`document.querySelector('.settings-layout')`, '站点设置', 15000)
await clickNav('基础设置')
await sleep(600)
await shot('screenshot-settings.png')
await pressEscape()

// 5.10 暗色主题（列表视图）
await toggleTheme('dark')
await clickNav('本地存储')
await setView('列表')
await shot('screenshot-dark.png')

// 5.11 手机端
await toggleTheme('light')
await clickNav('本地存储')
await setView('网格')
await shot('screenshot-mobile.png', { width: 390, height: 844, scale: 1 })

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
