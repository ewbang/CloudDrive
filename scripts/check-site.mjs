/**
 * 官网回归：把 clouddrive.ewbang.com 用静态服务起起来，用无头 Chrome 检查
 * 锚点、图片、响应式溢出、交互、价格口径与「反 AI 模板」设计约束。
 *
 * 为什么需要：官网是纯静态页面，没有构建步骤，改完只能靠肉眼看。
 * 一旦锚点改名、图片路径写错、断点撑出横向滚动条，线上才会发现。
 *
 * 运行：node scripts/check-site.mjs
 * 截图落在 shots/site-*.png，便于人工复核。
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const SITE = path.resolve('../clouddrive.ewbang.com')
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PORT = 8088
const CDP = 9363
const OUT = path.resolve('shots')
const sleep = ms => new Promise(r => setTimeout(r, ms))

let pass = 0
let fail = 0
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  \u2713 ${name}${extra ? ' \u2014 ' + extra : ''}`) }
  else { fail++; console.log(`  \u2717 ${name}${extra ? ' \u2014 ' + extra : ''}`) }
}

/* ---------- 静态服务 ---------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.xml': 'application/xml',
  '.txt': 'text/plain; charset=utf-8', '.webp': 'image/webp'
}
const server = http.createServer(async (req, res) => {
  try {
    const url = decodeURIComponent((req.url || '/').split('?')[0])
    const target = url === '/' ? '/index.html' : url
    const file = path.join(SITE, path.normalize(target).replace(/^([/\\])+/, ''))
    if (!file.startsWith(SITE)) { res.writeHead(403).end(); return }
    const data = await fs.readFile(file)
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' })
    res.end(data)
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found')
  }
})
await new Promise(r => server.listen(PORT, '127.0.0.1', r))

function req(port, p) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method: 'GET', timeout: 5000 }, res => {
      let buf = ''
      res.setEncoding('utf8')
      res.on('data', d => { buf += d })
      res.on('end', () => resolve({ status: res.statusCode, text: buf }))
    })
    r.on('error', reject)
    r.on('timeout', () => r.destroy(new Error('timeout')))
    r.end()
  })
}

/* ---------- Chrome ---------- */
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-site-prof-'))
await fs.mkdir(OUT, { recursive: true })
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${CDP}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--disable-extensions', '--window-size=1440,900',
  '--no-proxy-server', '--proxy-bypass-list=*',
  'about:blank'
], { stdio: 'ignore' })

for (let i = 0; i < 60; i++) {
  try { if ((await req(CDP, '/json/version')).status === 200) break } catch { /* 等 */ }
  await sleep(200)
}
const targets = JSON.parse((await req(CDP, '/json/list')).text)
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

await send('Page.enable')
await send('Runtime.enable')
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `
    window.__errs = [];
    window.addEventListener('error', e => window.__errs.push(String(e.message || '')));
    window.addEventListener('unhandledrejection', e => window.__errs.push(String(e.reason && e.reason.message || '')));
  `
})

async function viewport(width, height, mobile = false) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
  await sleep(280)
}
async function shot(name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  await fs.writeFile(path.join(OUT, name), Buffer.from(data, 'base64'))
  console.log('    截图 →', name)
}

console.log('官网回归 @ http://127.0.0.1:' + PORT + '/')
await viewport(1440, 900)
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
await sleep(1500)

/* ---------- 1. 基本渲染与价格口径 ---------- */
console.log('\n[1] 基本渲染与文案')
const title = await js('document.title')
ok('标题已设置', /CloudDrive/.test(title), title)
ok('h1 只有一处', (await js('document.querySelectorAll("h1").length')) === 1)
const h2s = await js('document.querySelectorAll("h2").length')
ok('章节标题齐全', h2s >= 8, `${h2s} 个 h2`)
const bodyText = await js('document.body.innerText')
ok('统一价格写在首屏', /99 元买断/.test(bodyText) || /¥99/.test(bodyText))
ok('价格区只有一个价', /99 元，一次买断/.test(bodyText) && /1 台实例/.test(bodyText) && /永久更新/.test(bodyText))
ok('不再出现版本分级', !/轻量版|标准版|终身版|99 元起|129 元起/.test(bodyText))
ok('不再出现企业采购词汇', !/私有化部署|SLA|席位|采购|预约演示/.test(bodyText))

/* ---------- 2. 锚点 ---------- */
console.log('\n[2] 锚点与导航')
const anchors = await js(`JSON.stringify(Array.from(document.querySelectorAll('a[href^="#"]')).map(a => a.getAttribute('href')).filter(h => h && h !== '#'))`)
const hrefs = [...new Set(JSON.parse(anchors))]
const missing = []
for (const h of hrefs) {
  const exists = await js(`!!document.querySelector(${JSON.stringify(h)})`)
  if (!exists) missing.push(h)
}
ok(`${hrefs.length} 个页内锚点都有目标`, missing.length === 0, missing.join(', '))
ok('导航项与章节对应', (await js('document.querySelectorAll(".nav a").length')) >= 6)

/* 页脚保持极简：只留品牌与一组内联导航，不放邮箱和分栏信息 */
const footer = await js(`(function () {
  const f = document.querySelector('.site-footer');
  if (!f) return JSON.stringify({ exists: false });
  return JSON.stringify({
    exists: true,
    mails: (f.textContent.match(/[\\w.-]+@[\\w.-]+/g) || []).length,
    links: f.querySelectorAll('a').length,
    cols: f.querySelectorAll('.footer-col').length,
    nav: !!f.querySelector('.footer-nav'),
    bottom: (f.querySelector('.footer-bottom') || {}).textContent || '',
    textLen: f.textContent.replace(/\\s+/g, '').length
  });
})()`)
const foot = JSON.parse(footer)
ok('页脚不再出现邮箱地址', foot.mails === 0, `${foot.mails} 个`)
ok('页脚无分栏信息块', foot.cols === 0 && foot.nav, foot.nav ? '单组内联导航' : '未找到导航')
ok('页脚只留版权一行', /^©\s*\d{4}/.test(foot.bottom.trim()) && !/追踪|CDN|纯静态/.test(foot.bottom), foot.bottom.trim())
ok('版权行水平居中', await js(`(function () {
  const el = document.querySelector('.footer-bottom');
  if (!el) return false;
  const r = el.getBoundingClientRect();
  const range = document.createRange();
  range.selectNodeContents(el);
  const t = range.getBoundingClientRect();
  const elCenter = r.left + r.width / 2;
  const tCenter = t.left + t.width / 2;
  return Math.abs(elCenter - tCenter) < 2;
})()`))
ok('页脚高度精简', foot.textLen < 220, `${foot.textLen} 字`)

/* ---------- 3. 图片与设计约束 ---------- */
console.log('\n[3] 图片与设计约束')
await js('window.scrollTo(0, document.body.scrollHeight)')
await sleep(900)
await js('window.scrollTo(0, 0)')
await sleep(400)
// 大图弹层里的 <img> 还没打开时没有 src，不属于页面内容图，排除掉再统计
const imgs = JSON.parse(await js(`JSON.stringify(Array.from(document.images)
  .filter(i => i.getAttribute('src'))
  .map(i => ({ src: i.getAttribute('src'), ok: i.complete && i.naturalWidth > 0 })))`))
const brokenImgs = imgs.filter(i => !i.ok)
ok(`${imgs.length} 张图片全部加载`, brokenImgs.length === 0, brokenImgs.map(i => i.src).join(', '))
const screenFiles = new Set(imgs.filter(i => /screen-/.test(i.src)).map(i => i.src))
ok('系统截图共 10 张', screenFiles.size === 10, `${screenFiles.size} 张`)
ok('桌面截图为 16:10', await js(`
  Array.from(document.images).filter(i => /screen-(files-|preview|search|shares|logs|settings|dark|login)/.test(i.src))
    .every(i => i.naturalWidth > 0 && Math.abs(i.naturalWidth / i.naturalHeight - 16 / 10) < 0.05)
`))
// <img height="900"> 会映射成固定高度，只写 width:100% 会把截图拉成竖条再被 object-fit 裁掉。
// 这条断言盯的就是「渲染比例是否等于原始比例」，比肉眼看截图可靠。
const ratios = JSON.parse(await js(`JSON.stringify(Array.from(document.images)
  .filter(i => i.getAttribute('src') && i.naturalWidth > 0)
  .map(i => {
    const r = i.getBoundingClientRect()
    return { src: i.getAttribute('src'), box: r.width && r.height ? r.width / r.height : 0, nat: i.naturalWidth / i.naturalHeight, h: Math.round(r.height) }
  }))`))
const distorted = ratios.filter(i => !i.box || Math.abs(i.box / i.nat - 1) > 0.02)
ok('图片均按原始比例渲染（无拉伸裁切）', distorted.length === 0,
  distorted.map(i => `${i.src} ${i.box.toFixed(2)}≠${i.nat.toFixed(2)} h=${i.h}`).join(', ') || `${ratios.length} 张`)
const heroImg = ratios.find(i => /screen-files-grid/.test(i.src))
ok('首屏截图高度未被属性撑高', !!heroImg && heroImg.box > 1.3, heroImg ? `宽高比 ${heroImg.box.toFixed(2)}` : '未找到')
const style = await fs.readFile(path.join(SITE, 'assets/css/style.css'), 'utf8')
ok('样式无渐变/毛玻璃/阴影卡片', !/gradient|backdrop-filter|box-shadow/.test(style))
ok('页面无渐变背景', await js(`getComputedStyle(document.body).backgroundImage === 'none'`))

/* ---------- 4. 响应式溢出 ---------- */
console.log('\n[4] 响应式')
for (const [w, h, label] of [[1440, 900, '桌面 1440'], [1024, 800, '笔记本 1024'], [768, 900, '平板 768'], [390, 844, '手机 390'], [320, 700, '窄屏 320']]) {
  await viewport(w, h, w < 600)
  await sleep(260)
  const over = await js('document.documentElement.scrollWidth - document.documentElement.clientWidth')
  let extra = `${over}px`
  if (over > 1) {
    const wide = await js(`JSON.stringify([...document.querySelectorAll('body *')]
      .filter(el => el.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
      .slice(0, 6).map(el => el.tagName.toLowerCase() + '.' + (el.className || '') + '@' + Math.round(el.getBoundingClientRect().right)))`)
    extra += ' ' + wide
  }
  ok(`${label} 无横向溢出`, over <= 1, extra)
}
await viewport(1440, 900)
await sleep(300)
await shot('site-desktop.png')

async function fullPageShots(prefix) {
  await js('window.scrollTo(0, 0)')
  await sleep(400)
  const total = await js('document.documentElement.scrollHeight')
  const rows = Math.min(12, Math.ceil(total / 900))
  for (let i = 0; i < rows; i++) {
    const clip = { x: 0, y: i * 900, width: 1440, height: Math.min(900, total - i * 900), scale: 1 }
    const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip })
    await fs.writeFile(path.join(OUT, `${prefix}-${i + 1}.png`), Buffer.from(data, 'base64'))
  }
  console.log(`    整页截图 → ${prefix}-1..${rows}.png（总高 ${total}px）`)
}
await fullPageShots('site-full')

/* ---------- 5. 交互 ---------- */
console.log('\n[5] 交互')
await js('window.scrollTo(0, 0)')
await sleep(320)
await js(`document.querySelector('.figure-frame img').click()`)
await sleep(420)
ok('点击截图打开大图', await js(`!document.querySelector('.lightbox').hidden`))
ok('大图加载成功', await js(`(() => { const i = document.querySelector('.lightbox img'); return i.complete && i.naturalWidth > 0 })()`))
ok('大图带图注', /文件网格/.test(await js(`document.querySelector('.lightbox-cap').textContent`)))
await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
await sleep(300)
ok('Esc 关闭大图', await js(`document.querySelector('.lightbox').hidden`))
ok('关闭后解除滚动锁定', await js(`!document.documentElement.classList.contains('lightbox-open')`))

/* 咨询单：先测校验，再把 fetch 打桩测成功链路，避免每次回归都真给作者微信推一条 */
await js(`document.querySelector('#consultSubmit').click()`)
await sleep(260)
const hintEmpty = await js(`document.querySelector('#formHint').textContent`)
ok('空表单提示先填称呼', /称呼/.test(hintEmpty), hintEmpty.slice(0, 30))
ok('空表单提示标红', await js(`document.querySelector('#formHint').classList.contains('is-error')`))
ok('状态标记为填写不完整', (await js(`document.querySelector('#consultState').getAttribute('data-state')`)) === 'error')

/* 联系方式：切到 QQ，填个明显不合法的值，应当被正则拦在发请求之前 */
await js(`
  document.getElementById('cf-name').value = '测试同学';
  document.getElementById('cf-message').value = '4 核 2G 的机器够不够跑？';
  document.getElementById('cf-contact-type').value = 'qq';
  document.getElementById('cf-contact-type').dispatchEvent(new Event('change'));
  document.getElementById('cf-contact').value = 'abc';
  window.__sent = null;
  window.fetch = function (url, opt) {
    window.__sent = { url: url, body: JSON.parse(opt.body) };
    return Promise.resolve({ json: function () { return Promise.resolve({ code: 1000, success: true }) } });
  };
  document.getElementById('consultSubmit').click();
`)
await sleep(320)
ok('切换类型后规则提示同步', /QQ 号是 5–11 位/.test(await js(`document.getElementById('cf-contact-hint').textContent`)))
ok('非法 QQ 号被拦下', (await js(`document.querySelector('#consultState').getAttribute('data-state')`)) === 'error')
ok('提示说明 QQ 号规则', /5–11 位数字/.test(await js(`document.querySelector('#formHint').textContent`)))
ok('不合法时不发请求', (await js('window.__sent')) === null)

/* 换成合法 QQ 号，走通发送 */
await js(`
  document.getElementById('cf-contact').value = '123456789';
  document.getElementById('consultSubmit').click();
`)
await sleep(420)
const sent = JSON.parse(await js('JSON.stringify(window.__sent)'))
ok('提交打到 WxPusher 消息接口', !!sent && /wxpusher\.zjiecode\.com\/api\/send\/message/.test(sent.url))
ok('请求带 appToken 和接收 UID', !!sent && !!sent.body.appToken && Array.isArray(sent.body.uids) && sent.body.uids.length === 1)
ok('消息正文含称呼/联系方式/问题', !!sent && ['测试同学', 'QQ 123456789', '4 核 2G'].every(k => sent.body.content.indexOf(k) >= 0))
ok('按纯文本发送', !!sent && sent.body.contentType === 1)
ok('推送标题不超过 20 字', !!sent && sent.body.summary.length <= 20, sent ? sent.body.summary : '')
ok('成功后状态为已送达', (await js(`document.querySelector('#consultState').getAttribute('data-state')`)) === 'sent')
ok('成功后清空表单', await js(`document.getElementById('cf-name').value === '' && document.getElementById('cf-message').value === ''`))

/* 手机号：11 位但第二位是 2，属于典型误填，必须拦 */
await js(`
  document.getElementById('cf-name').value = '测试同学';
  document.getElementById('cf-message').value = '4 核 2G 的机器够不够跑？';
  document.getElementById('cf-contact-type').value = 'phone';
  document.getElementById('cf-contact-type').dispatchEvent(new Event('change'));
  document.getElementById('cf-contact').value = '12345678901';
  window.__sent = null;
  document.getElementById('consultSubmit').click();
`)
await sleep(300)
ok('手机号格式不对时被拦下', /第二位 3–9/.test(await js(`document.querySelector('#formHint').textContent`)))
ok('非法手机号不发请求', (await js('window.__sent')) === null)
ok('恢复默认类型后提示复位', await js(`
  document.getElementById('cf-contact-type').value = 'wechat';
  document.getElementById('cf-contact-type').dispatchEvent(new Event('change'));
  document.getElementById('cf-contact').maxLength === 20 && /字母开头/.test(document.getElementById('cf-contact-hint').textContent)
`))

await viewport(390, 844, true)
await js('window.scrollTo(0, 0)')
await sleep(400)
await js(`document.querySelector('#navToggle').click()`)
await sleep(280)
ok('手机菜单可展开', await js(`document.querySelector('#navLinks').classList.contains('is-open')`))
ok('菜单展开时 aria-expanded=true', await js(`document.querySelector('#navToggle').getAttribute('aria-expanded') === 'true'`))
await shot('site-mobile-menu.png')
await js(`document.querySelector('#navToggle').click()`)
await sleep(260)
ok('手机菜单可收起', await js(`!document.querySelector('#navLinks').classList.contains('is-open')`))
await js('window.scrollTo(0, 0)')
await sleep(240)
await shot('site-mobile.png')

await viewport(768, 1024, true)
await js('window.scrollTo(0, 0)')
await sleep(400)
await shot('site-tablet.png')

await viewport(320, 700, true)
await js('window.scrollTo(0, 0)')
await sleep(400)
await shot('site-320.png')

/* ---------- 6. 脚本错误 ---------- */
console.log('\n[6] 运行错误')
const errs = await js('window.__errs.length')
ok('无 JS 异常', errs === 0, `${errs} 条`)
if (errs > 0) console.log('    ', await js('JSON.stringify(window.__errs.slice(0, 3))'))

ws.close()
chrome.kill()
server.close()
await sleep(400)
await fs.rm(profile, { recursive: true, force: true }).catch(() => {})

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
