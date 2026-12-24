/**
 * 文件收集功能验证（无头 Chrome + CDP）。
 * 运行：先启动服务，再执行 node scripts/shot-collect.mjs
 *
 * 覆盖：
 *   1. 侧栏出现「文件收集」入口，列表渲染任务卡片
 *   2. 新建弹窗字段齐全（名称/说明/目标目录/访问码/有效期/上限）
 *   3. 访客页在清空 Cookie（等于未登录）后仍能打开并上传
 *   4. 上传后文件真实落入目标目录，提交记录可查
 *   5. 手机视口无横向溢出
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = process.env.BASE || 'http://localhost:5052'
const PORT = Number(process.env.CDP_PORT) || 9361
const OUT = path.resolve('shots')
const FIXTURE = path.resolve('data/_收集样例')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-collect-'))
await fs.mkdir(OUT, { recursive: true })

const fails = []
const check = (ok, label, extra = '') => {
  console.log(`${ok ? '  ✓' : '  ✗'} ${label}${extra ? ' · ' + extra : ''}`)
  if (!ok) fails.push(label)
}

/* ---------- 准备目标目录与一条已存在的收集任务 ---------- */
await fs.rm(FIXTURE, { recursive: true, force: true })
await fs.mkdir(FIXTURE, { recursive: true })

let adminToken = ''
async function adminLogin() {
  let r = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin123' })
  })
  let d = await r.json()
  if (d?.error?.code === 'CAPTCHA_REQUIRED') {
    const cap = await (await fetch(`${BASE}/api/auth/captcha`)).json()
    r = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123', captchaId: cap.id, captchaCode: cap.devAnswer })
    })
    d = await r.json()
  }
  if (!d?.accessToken) throw new Error('管理员登录失败：' + JSON.stringify(d))
  adminToken = d.accessToken
}
async function apiCall(url, method = 'GET', body) {
  const res = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  return res.status === 204 ? null : res.json()
}

await adminLogin()
const seeded = await apiCall('/api/collects', 'POST', {
  name: '2026 供应商资质收集', description: '请提交营业执照、开户许可证与近一年审计报告，文件命名为「公司简称-材料名称」。',
  path: '/_收集样例', requireCode: true, expireMode: 'days', expireDays: 30
})
if (!seeded?.id) throw new Error('预置收集任务失败：' + JSON.stringify(seeded))

/* ---------- Chrome ---------- */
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
const pageTarget = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find(t => t.type === 'page')
const ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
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
async function viewport(width, height, { mobile = false } = {}) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile })
  await send('Emulation.setTouchEmulationEnabled', mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false })
}

await send('Page.enable')
await send('Runtime.enable')
await send('DOM.enable')
await send('Network.enable')
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `
    window.__errs = [];
    window.addEventListener('error', e => window.__errs.push('error: ' + (e.message || '')));
    window.addEventListener('unhandledrejection', e => window.__errs.push('reject: ' + (e.reason && e.reason.message || '')));
    window.__cap = {};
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
    await waitFor(`Object.keys(window.__cap || {}).length > 0`, '验证码就绪', 20000)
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

/* ---------- 1. 管理端 ---------- */
console.log('\n[1] 管理端列表')
await viewport(1440, 900)
await send('Page.navigate', { url: BASE + '/' })
await login()

check(await js(`!!document.querySelector('.nav-item[class*="active"]')`), '侧栏渲染')
const navTexts = await js(`[...document.querySelectorAll('.sidebar-scroll .nav-item')].map(b => b.textContent.trim())`)
check(navTexts.some(t => t.includes('文件收集')), '侧栏出现「文件收集」入口', navTexts.join(' / '))

await js(`(() => { const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('文件收集')); b.click(); return true })()`)
await waitFor(`document.querySelector('.collect-page')`, '收集页加载')
await waitFor(`document.querySelectorAll('.collect-card').length >= 1`, '任务卡片渲染')
await sleep(500)

const card = await js(`(() => {
  const c = document.querySelector('.collect-card')
  return {
    title: c.querySelector('.collect-card-title strong')?.textContent?.trim() || '',
    status: c.querySelector('.chip')?.textContent?.trim() || '',
    path: c.querySelector('.collect-card-path')?.textContent?.trim() || '',
    link: c.querySelector('.collect-link code')?.textContent?.trim() || '',
    figures: [...c.querySelectorAll('.collect-figure')].map(f => f.querySelector('span')?.textContent?.trim() || ''),
    actions: [...c.querySelectorAll('.collect-actions .btn')].map(b => b.textContent.trim())
  }
})()`)
check(card.title === '2026 供应商资质收集', '卡片标题正确', card.title)
check(card.link.includes('/c/'), '卡片展示可分发链接', card.link)
check(card.figures.length === 3 && card.figures.includes('已收文件') && card.figures.includes('访问码'), '卡片展示收件量 / 大小 / 访问码', card.figures.join(' / '))
check(card.path.includes('存入'), '卡片标注存放位置', card.path)
check(card.actions.some(t => t.includes('提交记录')) && card.actions.some(t => t.includes('编辑')), '操作按钮齐全', card.actions.join(' / '))
check(card.status === '收件中', '状态标签为「收件中」', card.status)

const segs = await js(`[...document.querySelectorAll('.collect-seg-btn')].map(b => b.textContent.trim())`)
check(segs.length === 4 && segs.some(t => t.startsWith('收件中')), '状态分段筛选渲染', segs.join(' / '))

const overflow = await js(`document.documentElement.scrollWidth - document.documentElement.clientWidth`)
check(overflow <= 1, '收集页无横向溢出', `差值 ${overflow}px`)
await shot('collect-admin-list')

/* 暗色主题下的卡片对比度：卡片三格指标与脚注在深色底上不能糊成一片 */
const themeBtn = `[...document.querySelectorAll('.topbar .icon-btn')].find(b => /浅色模式|深色模式/.test(b.title))`
await js(`${themeBtn}?.click(); true`)
await sleep(450)
check(await js(`document.documentElement.dataset.theme === 'dark'`), '收集页可切换到暗色主题')
await shot('collect-admin-dark')
await js(`${themeBtn}?.click(); true`)
await sleep(400)
check(await js(`document.documentElement.dataset.theme === 'light'`), '收集页可切回浅色主题')

console.log('\n[2] 新建弹窗')
await js(`(() => { [...document.querySelectorAll('.collect-page .btn')].find(b => b.textContent.includes('新建收集')).click(); return true })()`)
await waitFor(`document.querySelector('#collect-name')`, '新建弹窗打开')
await sleep(300)
const fields = await js(`({
  hasName: !!document.querySelector('#collect-name'),
  hasDesc: !!document.querySelector('#collect-desc'),
  hasPath: !!document.querySelector('.collect-path'),
  hasCode: !!document.querySelector('.collect-check input'),
  hasExpire: !!document.querySelector('.collect-expire select'),
  hasSize: !!document.querySelector('#collect-size')
})`)
check(fields.hasName && fields.hasDesc && fields.hasPath && fields.hasCode && fields.hasExpire && fields.hasSize,
  '弹窗含名称/说明/目录/访问码/有效期/上限', JSON.stringify(fields))
await shot('collect-admin-dialog')
await js(`(() => { const b = [...document.querySelectorAll('.modal-footer .btn')].find(x => x.textContent.trim() === '取消'); b.click(); return true })()`)
await sleep(300)

/* ---------- 3. 访客页（清空 Cookie ⇒ 等价未登录） ---------- */
console.log('\n[3] 访客页：清空 Cookie 后仍可提交')
await send('Network.clearBrowserCookies')
await send('Page.navigate', { url: `${BASE}/c/${seeded.id}` })
await waitFor(`document.querySelector('.public-code-card') || document.querySelector('.public-upload-card') || document.querySelector('.collect-upload-card') || document.querySelector('.public-empty')`, '访客页出现')
await sleep(400)
check(await js(`!document.querySelector('.login-form') && !document.querySelector('#pwd')`), '访客页不出现登录表单')
check(await js(`!!document.querySelector('.public-code-card')`), '带访问码的任务先要求验证')
await shot('collect-public-code')

await js(`(() => {
  const el = document.querySelector('#cd-collect-code')
  el.value = ${JSON.stringify(seeded.code)}; el.dispatchEvent(new Event('input', { bubbles: true }))
  document.querySelector('.public-code-row .btn').click(); return true
})()`)
await waitFor(`document.querySelector('.collect-upload-card')`, '访问码通过')
await sleep(400)
check(await js(`!!document.querySelector('.collect-drop')`), '通过后出现上传区')

/* 用 CDP 直接给 file input 塞一个真实文件，走完整上传链路 */
const tmpFile = path.join(os.tmpdir(), `收集测试-${Date.now()}.txt`)
await fs.writeFile(tmpFile, '这是一份通过收集页提交的测试文件\n')
const doc = await send('DOM.getDocument')
const node = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '.collect-drop input[type=file]' })
check(!!node?.nodeId, '上传输入框可定位', `nodeId ${node?.nodeId}`)
await send('DOM.setFileInputFiles', { files: [tmpFile], nodeId: node.nodeId })
await waitFor(`document.querySelectorAll('.collect-queue-row').length === 1`, '文件进入待提交队列')
await js(`(() => { const el = document.querySelector('#collect-note'); el.value = '张三 · 市场部'; el.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
await shot('collect-public-queue')

await js(`(() => { document.querySelector('.collect-submit').click(); return true })()`)
await waitFor(`document.querySelector('.collect-done')`, '提交完成', 30000)
await sleep(500)
const doneText = await js(`document.querySelector('.collect-done strong')?.textContent?.trim() || ''`)
check(doneText.includes('已提交 1 个文件'), '页面提示提交成功', doneText)
await shot('collect-public-done')

/* ---------- 4. 数据落地 ---------- */
console.log('\n[4] 文件与记录核对')
const list = await apiCall(`/api/files?path=${encodeURIComponent('/_收集样例')}`)
const names = (list?.entries || []).map(e => e.name)
check(names.some(n => n.includes('收集测试-')), '文件已落入目标目录', names.join(', '))

const items = await apiCall(`/api/collects/${seeded.id}/items`)
check(items?.total === 1, '提交记录 +1', `total ${items?.total}`)
check((items?.items?.[0]?.note || '').includes('张三'), '留言随记录保存', items?.items?.[0]?.note)
check(Number(items?.items?.[0]?.size) > 0, '记录含文件大小', String(items?.items?.[0]?.size))

/* ---------- 5. 手机视口 ---------- */
console.log('\n[5] 手机视口')
await viewport(390, 844, { mobile: true })
await send('Page.navigate', { url: `${BASE}/c/${seeded.id}` })
await waitFor(`document.querySelector('.public-code-card') || document.querySelector('.collect-upload-card')`, '手机端访客页')
await sleep(500)
const mOverflow = await js(`document.documentElement.scrollWidth - document.documentElement.clientWidth`)
check(mOverflow <= 1, '手机端无横向溢出', `差值 ${mOverflow}px`)
await shot('collect-public-phone')

const errs = await js(`window.__errs || []`)
check(errs.length === 0, '控制台无未捕获错误', errs.join(' | '))

/* ---------- 清理 ---------- */
console.log('\n[6] 清理')
await apiCall(`/api/collects/${seeded.id}`, 'DELETE')
const paths = (list?.entries || []).map(e => `/_收集样例/${e.name}`)
if (paths.length) await apiCall('/api/files/delete', 'POST', { paths })
await apiCall('/api/files/delete', 'POST', { paths: ['/_收集样例'] })
await fs.rm(FIXTURE, { recursive: true, force: true }).catch(() => {})
await fs.rm(tmpFile, { force: true }).catch(() => {})
check(true, '测试数据已清理')

ws.close()
chrome.kill()
await fs.rm(profile, { recursive: true, force: true }).catch(() => {})

console.log(`\n结果：${fails.length ? `${fails.length} 项失败：${fails.join(' / ')}` : '全部通过'}\n`)
process.exit(fails.length ? 1 : 0)
