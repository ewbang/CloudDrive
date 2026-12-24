/**
 * 列表视图「全选复选框 + 视觉规范」回归（无头 Chrome + CDP）。
 *
 * 覆盖：
 *   1. 表头全选三态：未选 → 全选 → 取消；行内勾选一个时表头呈半选；
 *   2. 全选只作用于当前可见（搜索结果）条目，不会把整个目录选上；
 *   3. 列顺序 名称 / 修改时间 / 大小，表头与行右侧对齐、名称左边对齐；
 *   4. 视觉规范：表头有底色带、行有细分隔线、排序箭头不悬停也可见；
 *   5. 手机视口隐藏表头、无横向溢出。
 *
 * 前置：服务在 5052 运行，前端产物已构建。
 * 运行：node scripts/check-list-ui.mjs
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import fss from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = 'http://localhost:5052'
const PORT = 9345
const OUT = path.resolve('shots')
/** 样例建在「服务真正在用的存储根目录」里：DATA_ROOT 可能被 .env 改过，不能写死 data/ */
function resolveDataRoot() {
  try {
    const env = fss.readFileSync(path.resolve('.env'), 'utf8')
    const m = /^\s*DATA_ROOT\s*=\s*(.+)$/m.exec(env)
    if (m) return path.resolve(m[1].trim().replace(/^["']|["']$/g, ''))
  } catch { /* 没有 .env 就用默认值 */ }
  return path.resolve('clouddrive_data')
}
const FIXTURE_DIR = resolveDataRoot()
const FIXTURE = path.join(FIXTURE_DIR, '_列表样式')
const DIR_NAME = '_列表样式'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
const check = (name, ok, extra = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`)
}

/* ---------- 样例：目录 + 大小/时间各不相同的文件 ---------- */
async function buildFixture() {
  await fs.mkdir(FIXTURE, { recursive: true })
  await fs.mkdir(path.join(FIXTURE, '设计稿'), { recursive: true })
  await fs.mkdir(path.join(FIXTURE, '归档备份'), { recursive: true })
  const files = [
    ['项目说明.txt', 1024],
    ['会议纪要.md', 8 * 1024],
    ['产品手册.pdf', 720 * 1024],
    ['界面截图.png', 96 * 1024],
    ['演示视频.mp4', 2.4 * 1024 * 1024],
    ['数据表格.csv', 18 * 1024]
  ]
  for (const [name, size] of files) await fs.writeFile(path.join(FIXTURE, name), Buffer.alloc(size, 0x61))
  const base = Date.now() - 6 * 86400000
  files.forEach(async ([name], i) => {
    const t = new Date(base + i * 86400000)
    await fs.utimes(path.join(FIXTURE, name), t, t)
  })
}

const hadFixture = fss.existsSync(FIXTURE)
await buildFixture()

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-listui-'))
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
  console.log('  截图 →', file)
}

await send('Page.enable')
await send('Runtime.enable')
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `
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

/** 表头全选 + 行勾选的当前状态 */
async function selState() {
  return js(`(() => {
    const cb = document.querySelector('.list-head .list-check')
    const rows = [...document.querySelectorAll('.file-list .file-item')]
    return {
      hasCheckbox: !!cb,
      aria: cb?.getAttribute('aria-checked') || '',
      cls: cb?.className || '',
      rows: rows.length,
      selectedRows: rows.filter(r => r.classList.contains('selected')).length,
      checkVisible: rows.filter(r => {
        const c = r.querySelector('.file-check')
        return c && Number(getComputedStyle(c).opacity) > 0
      }).length,
      status: (document.querySelector('.status-bar')?.textContent || '').replace(/\\s+/g, ' ').trim()
    }
  })()`)
}

console.log('打开页面并登录…')
await send('Page.navigate', { url: BASE })
await sleep(1200)
await login()
await sleep(900)

/* ---------- 进入样例目录 ---------- */
await js(`(() => {
  const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('本地存储'))
  if (b) b.click(); return !!b
})()`)
await sleep(900)
const entered = await js(`(() => {
  const c = [...document.querySelectorAll('.file-item')].find(x => (x.querySelector('.file-name')?.textContent || '').includes(${JSON.stringify(DIR_NAME)}))
  if (c) { c.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true }
  return false
})()`)
check(`样例目录「${DIR_NAME}」可进入`, entered)
await sleep(1500)
await waitFor(`document.querySelector('.list-head')`, '列表表头就绪')

/* ---------- 1. 默认未选 ---------- */
const initial = await selState()
check('表头有全选复选框', initial.hasCheckbox)
check('默认 aria-checked=false', initial.aria === 'false', `aria=${initial.aria}`)
check('默认无选中行', initial.selectedRows === 0)
check('样例条目数为 8', initial.rows === 8, `${initial.rows} 行`)

/* ---------- 2. 点全选 → 全选 ---------- */
await js(`document.querySelector('.list-head .list-check').click()`)
await sleep(500)
const all = await selState()
check('点击后 aria-checked=true', all.aria === 'true', `aria=${all.aria}`)
check('所有行都被选中', all.selectedRows === all.rows, `${all.selectedRows}/${all.rows}`)
check('选中行复选框全部可见', all.checkVisible === all.rows, `${all.checkVisible}/${all.rows}`)
check('状态栏显示已选数量', /已选 8 项/.test(all.status), all.status.slice(0, 60))
await shot('listui-01-select-all')

/* ---------- 3. 再点 → 取消 ---------- */
await js(`document.querySelector('.list-head .list-check').click()`)
await sleep(500)
const cleared = await selState()
check('再次点击取消全选', cleared.aria === 'false' && cleared.selectedRows === 0, `aria=${cleared.aria} 选中=${cleared.selectedRows}`)

/* ---------- 4. 勾选单行 → 表头半选 ---------- */
await js(`(() => {
  const row = document.querySelector('.file-list .file-item')
  row.querySelector('.file-check').click()
  return true
})()`)
await sleep(400)
const mixed = await selState()
check('勾选一行后表头呈半选', mixed.aria === 'mixed' && /partial/.test(mixed.cls), `aria=${mixed.aria} cls=${mixed.cls}`)
check('半选态有横杠元素', await js(`!!document.querySelector('.list-check-dash')`))
await shot('listui-02-mixed')

/* ---------- 5. 半选时点击 → 补齐全选 ---------- */
await js(`document.querySelector('.list-head .list-check').click()`)
await sleep(450)
const refill = await selState()
check('半选时点击补齐为全选', refill.aria === 'true' && refill.selectedRows === refill.rows, `${refill.selectedRows}/${refill.rows}`)

/* ---------- 6. 搜索态下全选只选可见条目 ---------- */
await js(`(() => {
  const b = [...document.querySelectorAll('.list-head .list-check')][0]
  b.click(); return true
})()`)
await sleep(400)
await js(`(() => {
  const input = document.querySelector('.topbar input')
  if (!input) return false
  input.value = '会议'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
await sleep(700)
const filtered = await js(`(() => {
  const rows = [...document.querySelectorAll('.file-list .file-item')]
  return { rows: rows.length, selected: rows.filter(r => r.classList.contains('selected')).length }
})()`)
check('搜索先过滤出 1 条', filtered.rows === 1, `${filtered.rows} 行`)
await js(`document.querySelector('.list-head .list-check').click()`)
await sleep(500)
const searchedAll = await selState()
check('搜索态全选只选可见条目', /已选 1 项/.test(searchedAll.status), searchedAll.status.slice(0, 60))
await js(`(() => {
  const input = document.querySelector('.topbar input')
  input.value = ''
  input.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
await sleep(600)
// 收尾：此时是「1 项被选」的半选态，点两次（补齐 → 取消）回到未选，后面的悬停检测才不会被选中底色干扰
await js(`document.querySelector('.list-head .list-check').click()`)
await sleep(350)
await js(`document.querySelector('.list-head .list-check').click()`)
await sleep(350)
const reset = await selState()
check('清空搜索并取消选择后回到未选', reset.aria === 'false' && reset.selectedRows === 0, `aria=${reset.aria}`)

/* ---------- 7. 列顺序与几何对齐 ---------- */
const layout = await js(`(() => {
  const box = el => { const r = el.getBoundingClientRect(); return { left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10 } }
  const heads = [...document.querySelectorAll('.list-head .lh-sort')]
  const row = document.querySelector('.file-list .file-item')
  const name = row.querySelector('.file-name')
  const date = row.querySelector('.file-date')
  const size = row.querySelector('.file-meta')
  const h = {}
  for (const el of heads) {
    const key = ['lh-name', 'lh-mtime', 'lh-size'].find(c => el.classList.contains(c))
    h[key] = box(el)
  }
  return {
    labels: heads.map(e => e.textContent.trim()),
    order: [...row.children].map(c => c.className.split(' ')[0]).filter(c => ['file-name', 'file-date', 'file-meta'].includes(c)),
    nameLeftDiff: Math.round((h['lh-name'].left - box(name).left) * 10) / 10,
    timeLeftDiff: Math.round((h['lh-mtime'].left - box(date).left) * 10) / 10,
    sizeRightDiff: Math.round((h['lh-size'].right - box(size).right) * 10) / 10,
    headerBg: getComputedStyle(document.querySelector('.list-head')).backgroundColor,
    rowBorder: getComputedStyle(row).borderBottomWidth,
    arrowOpacity: Number(getComputedStyle(document.querySelector('.list-head .lh-name .sort-arrow')).opacity)
  }
})()`)
console.log('  布局：', JSON.stringify(layout))
check('列顺序为 文件名称 / 修改时间 / 文件大小', layout.labels.join('|') === '文件名称|修改时间|文件大小', layout.labels.join(' / '))
check('行内单元格顺序与表头一致', layout.order.join('|') === 'file-name|file-date|file-meta', layout.order.slice(0, 3).join(' / '))
check('名称列左边对齐', Math.abs(layout.nameLeftDiff) <= 1.5, `${layout.nameLeftDiff}px`)
check('修改时间列左边对齐', Math.abs(layout.timeLeftDiff) <= 1.5, `${layout.timeLeftDiff}px`)
check('大小列右边对齐', Math.abs(layout.sizeRightDiff) <= 1.5, `${layout.sizeRightDiff}px`)
check('表头有底色带（非透明）', layout.headerBg !== 'rgba(0, 0, 0, 0)' && layout.headerBg !== 'transparent', layout.headerBg)
check('行有细分隔线', parseFloat(layout.rowBorder) >= 1, layout.rowBorder)
check('排序箭头不悬停也可见', layout.arrowOpacity >= 0.2, String(layout.arrowOpacity))
await shot('listui-03-desktop')

/* ---------- 8. 悬停与选中视觉 ---------- */
const rowBox = await js(`(() => {
  const r = document.querySelectorAll('.file-list .file-item')[1].getBoundingClientRect()
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
})()`)
await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rowBox.x, y: rowBox.y, button: 'none' })
await sleep(350)
const hover = await js(`(() => {
  const rows = [...document.querySelectorAll('.file-list .file-item')]
  const r = rows[1]
  return { bg: getComputedStyle(r).backgroundColor, sep: getComputedStyle(r).borderBottomColor }
})()`)
check('悬停行有底色反馈', hover.bg !== 'rgba(0, 0, 0, 0)', hover.bg)
await shot('listui-04-hover')

/* ---------- 9. 深色主题 ---------- */
await js(`document.documentElement.dataset.theme = 'dark'`)
await sleep(450)
const dark = await js(`(() => {
  const head = document.querySelector('.list-head')
  const row = document.querySelector('.file-list .file-item')
  return {
    headerBg: getComputedStyle(head).backgroundColor,
    text: getComputedStyle(document.querySelector('.list-head .lh-name')).color,
    rowSep: getComputedStyle(row).borderBottomColor
  }
})()`)
check('深色下表头仍有底色带', dark.headerBg !== 'rgba(0, 0, 0, 0)', dark.headerBg)
await shot('listui-05-dark')
await js(`document.documentElement.dataset.theme = 'light'`)
await sleep(300)

/* ---------- 10. 手机视口 ---------- */
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
await sleep(800)
const mobile = await js(`(() => ({
  headHidden: getComputedStyle(document.querySelector('.list-head')).display === 'none',
  overflow: document.documentElement.scrollWidth - window.innerWidth,
  rows: document.querySelectorAll('.file-list .file-item').length,
  firstRowWidth: Math.round(document.querySelector('.file-list .file-item').getBoundingClientRect().width)
}))()`)
check('手机端隐藏表头（列太窄放不下）', mobile.headHidden)
check('手机端无横向溢出', mobile.overflow <= 0, `overflow=${mobile.overflow}px`)
await shot('listui-06-phone')

ws.close()
chrome.kill()
if (!hadFixture) await fs.rm(FIXTURE, { recursive: true, force: true })
const failedCount = results.filter(r => !r.ok).length
console.log(`\n${results.length - failedCount}/${results.length} 通过`)
process.exit(failedCount ? 1 : 0)
