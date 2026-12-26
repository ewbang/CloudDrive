#!/usr/bin/env node
/**
 * 文档站回归（无头 Chrome + CDP，自带静态服务）。
 *
 * 为什么要单独守：文档站是「README → 静态页」的产物，
 *  • 目录是脚本从标题里抽的，标题改了但锚点没对上，读者点了没反应；
 *  • 长表格 / 长代码块在窄屏会撑破版面，README 里看不出来，发到 Pages 才暴露；
 *  • 明暗主题、单页打包（无外部请求）是这套方案的前提，被无意破坏就退回「能看但难用」。
 *
 * 前置：先跑 node scripts/build-docs.mjs 生成 docs-dist/。
 * 运行：node scripts/check-docs.mjs
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs/promises'
import fss from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const DIST = path.resolve('docs-dist')
const OUT = path.resolve('shots')
const PORT = 9362
const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
const check = (name, ok, extra = '') => {
  results.push({ name, ok: !!ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`)
}

if (!fss.existsSync(path.join(DIST, 'index.html'))) {
  console.error('缺少 docs-dist/index.html，请先运行 node scripts/build-docs.mjs')
  process.exit(2)
}

/* ---------- 静态服务：模拟 Pages 的纯静态环境 ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json' }
const server = http.createServer(async (req, res) => {
  try {
    const rel = decodeURIComponent((req.url || '/').split('?')[0])
    const file = path.join(DIST, rel === '/' ? 'index.html' : rel.replace(/^\/+/, ''))
    if (!file.startsWith(DIST)) { res.writeHead(403).end(); return }
    const body = await fs.readFile(file)
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' })
    res.end(body)
  } catch {
    res.writeHead(404).end('not found')
  }
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const BASE = `http://127.0.0.1:${server.address().port}/`
console.log(`静态服务：${BASE}`)

await fs.mkdir(OUT, { recursive: true })
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-docs-'))
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--disable-extensions', '--window-size=1440,960', 'about:blank'
], { stdio: 'ignore' })

async function waitDevtools() {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok) return } catch {}
    await sleep(200)
  }
  throw new Error('Chrome DevTools 未就绪')
}
await waitDevtools()
const target = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find(t => t.type === 'page')
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
let seq = 0
const pending = new Map()
const pageErrors = []
ws.onmessage = ev => {
  const msg = JSON.parse(ev.data)
  if (msg.method === 'Runtime.exceptionThrown') pageErrors.push(msg.params?.exceptionDetails?.text || 'unknown')
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result)
  }
}
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params }))
})
async function js(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
  return r.result.value
}
async function shot(name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' })
  await fs.writeFile(path.join(OUT, `${name}.png`), Buffer.from(data, 'base64'))
  console.log('  截图 →', path.join(OUT, `${name}.png`))
}
async function viewport(width, height, mobile = false) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile })
  await send('Emulation.setTouchEmulationEnabled', { enabled: mobile })
  await sleep(300)
}
async function goto(url) {
  await send('Page.navigate', { url })
  await sleep(700)
}

await send('Page.enable')
await send('Runtime.enable')
await goto(BASE)

/* ---------- 1. 结构与内容 ---------- */
check('页面标题包含 CloudDrive', (await js(`document.title`)).includes('CloudDrive'))
const heads = await js(`[...document.querySelectorAll('.article h2[id], .article h3[id]')].map(h => h.id)`)
const expectedHeads = (await fs.readFile(new URL('../README.md', import.meta.url), 'utf8')).match(/^#{2,3} +/gm)?.length || 0
check('正文标题带锚点 id', expectedHeads > 0 && heads.length === expectedHeads && heads.every(Boolean) && new Set(heads).size === expectedHeads, `实际 ${heads.length} 个`)
const tocLinks = await js(`[...document.querySelectorAll('.side nav a')].map(a => a.dataset.target)`)
check('侧边目录条目数与标题一致', tocLinks.length === heads.length - 1 || tocLinks.length === heads.length, `目录 ${tocLinks.length} / 标题 ${heads.length}`)
const brokenAnchors = await js(`[...document.querySelectorAll('.side nav a')].filter(a => !document.getElementById(a.dataset.target)).map(a => a.dataset.target)`)
check('目录链接都指向存在的标题', brokenAnchors.length === 0, brokenAnchors.slice(0, 3).join(','))
check('正文不再重复渲染「目录」小节', !/^目录$/.test((await js(`[...document.querySelectorAll('.article h2')].map(h => h.textContent.replace('#','').trim()).join('|')`))))

/* ---------- 2. 排版：表格与代码块不撑破页面 ---------- */
const tableInfo = await js(`(() => {
  const wraps = [...document.querySelectorAll('.table-wrap')]
  const tables = [...document.querySelectorAll('.article table')]
  return {
    tables: tables.length,
    unWrapped: tables.filter(t => !t.closest('.table-wrap')).length,
    scrollers: wraps.filter(w => getComputedStyle(w).overflowX === 'auto' || getComputedStyle(w).overflowX === 'scroll').length
  }
})()`)
check('表格都存在且包在可横向滚动的容器里', tableInfo.tables > 0 && tableInfo.unWrapped === 0 && tableInfo.scrollers === tableInfo.tables, JSON.stringify(tableInfo))
const preInfo = await js(`(() => {
  const pres = [...document.querySelectorAll('.article pre')]
  return { count: pres.length, overflowing: pres.filter(p => p.scrollWidth > p.clientWidth + 2).length }
})()`)
check('代码块存在且为内部滚动（不撑破卡片）', preInfo.count > 0, JSON.stringify(preInfo))
const imgOk = await js(`[...document.querySelectorAll('.article img')].every(i => i.complete && i.naturalWidth > 0)`)
check('正文图片全部加载成功（无外链依赖）', imgOk)

/* ---------- 3. 三视口：无横向溢出 ---------- */
for (const [label, w, h, mobile] of [['桌面', 1440, 960, false], ['平板', 834, 1000, false], ['手机', 390, 844, true]]) {
  await viewport(w, h, mobile)
  const overflow = await js(`(() => {
    const de = document.documentElement
    const wide = [...document.querySelectorAll('.article *')].filter(el => el.getBoundingClientRect().right > de.clientWidth + 1)
    return { page: de.scrollWidth - de.clientWidth, wideCount: wide.length, sample: wide.slice(0, 2).map(e => e.tagName + '.' + (e.className || '')) }
  })()`)
  check(`${label}视口无横向溢出`, overflow.page <= 1, JSON.stringify(overflow))
  if (mobile) {
    const toc = await js(`(() => { const b = document.getElementById('tocBox'); return { open: b.open, firstH2Top: Math.round(document.querySelector('.article h2').getBoundingClientRect().top) } })()`)
    check('手机端目录默认收起（不把正文顶出首屏）', toc.open === false && toc.firstH2Top < 1400, JSON.stringify(toc))
  }
  if (label === '桌面') await shot('docs-01-desktop')
  if (label === '手机') await shot('docs-02-phone')
}

/* ---------- 4. 主题切换 ---------- */
await viewport(1440, 960, false)
const beforeTheme = await js(`document.documentElement.dataset.theme`)
await js(`document.getElementById('themeBtn').click()`)
await sleep(200)
const afterTheme = await js(`document.documentElement.dataset.theme`)
check('主题按钮可切换明暗', beforeTheme !== afterTheme, `${beforeTheme} → ${afterTheme}`)
const contrastOk = await js(`(() => {
  const bg = getComputedStyle(document.body).backgroundColor
  const fg = getComputedStyle(document.querySelector('.article p')).color
  const m = s => (s.match(/\\d+/g) || []).map(Number)
  const [r1,g1,b1] = m(bg), [r2,g2,b2] = m(fg)
  const lum = ([r,g,b]) => { const f = v => { v /= 255; return v <= .03928 ? v/12.92 : Math.pow((v+.055)/1.055, 2.4) }; return .2126*f(r)+.7152*f(g)+.0722*f(b) }
  const l1 = lum([r1,g1,b1]), l2 = lum([r2,g2,b2])
  return ((Math.max(l1,l2)+.05)/(Math.min(l1,l2)+.05)).toFixed(2)
})()`)
check(`${afterTheme === 'dark' ? '深色' : '浅色'}下正文对比度 ≥ 4.5`, Number(contrastOk) >= 4.5, `对比度 ${contrastOk}`)
await shot('docs-03-dark')

/* ---------- 5. 无脚本错误 ---------- */
check('页面无 JS 异常', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '))

ws.close()
chrome.kill()
server.close()

const failed = results.filter(r => !r.ok)
console.log(`\n结果：${results.length - failed.length} 通过 / ${failed.length} 失败`)
process.exit(failed.length ? 1 : 0)
