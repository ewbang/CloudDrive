/**
 * OSS「Endpoint 地域填错」诊断的端到端验证（无头 Chrome + CDP）。
 *
 * 两个回归点，都来自真实反馈：
 *   1. 测试通过时不能再出现「undefined 个文件夹」——root.dirs 必须是数组；
 *   2. 清掉自定义域名后 OSS 会回 403 AccessDenied（地域不匹配），
 *      不能再笼统说「AccessKey 无效」，而要给出「Bucket 实际在哪个地域 + 一键改用」。
 *
 * 前置：服务在 5052 运行，且 OSS 配的是「Endpoint 与 Bucket 地域不一致」的组合
 *      （默认场景：bucket 在杭州、Endpoint 填北京、靠自定义域名访问）。
 * 只会点「测试连接」，不会保存任何配置。
 * 运行：node scripts/check-oss-region-hint.mjs
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const BASE = 'http://localhost:5052'
const PORT = 9336
const OUT = path.resolve('shots')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
const check = (name, ok, extra = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`)
}

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-oss-hint-'))
await fs.mkdir(OUT, { recursive: true })

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--disable-extensions', '--window-size=1440,960', 'about:blank'
], { stdio: 'ignore' })

async function waitDevtools() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`)
      if (r.ok) return
    } catch { /* 还没起来 */ }
    await sleep(200)
  }
  throw new Error('Chrome DevTools 未就绪')
}

await waitDevtools()
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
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
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++seq
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
}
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
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false })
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

const FIELD = label => `[...document.querySelectorAll('.field')].find(x => (x.querySelector('label')?.textContent || '').includes(${JSON.stringify(label)}))`
/** OSS 所在的分组容器：设置页里所有分组都在 DOM 中（v-show 隐藏），必须按 section 收窄选择器 */
const SEC = `(() => { const f = ${FIELD('Endpoint')}; return f ? f.closest('section') : null })()`

console.log('打开页面并登录…')
await send('Page.navigate', { url: BASE })
await sleep(1200)
await login()
await sleep(800)

// 进入站点设置 → 阿里云 OSS
await js(`(() => {
  const b = [...document.querySelectorAll('.sidebar-scroll .nav-item')].find(x => x.textContent.includes('站点设置'))
  if (b) b.click(); return !!b
})()`)
await waitFor(`document.querySelector('.settings-layout')`, '站点设置打开', 20000)
await sleep(400)
await js(`(() => {
  const b = [...document.querySelectorAll('.settings-nav-item')].find(x => x.textContent.includes('阿里云 OSS'))
  if (b) b.click(); return !!b
})()`)
await sleep(900)

const before = await js(`(() => {
  const ep = ${FIELD('Endpoint')}?.querySelector('input')?.value || ''
  const dm = ${FIELD('自定义域名')}?.querySelector('input')?.value || ''
  return { endpoint: ep, domain: dm }
})()`)
console.log('  当前表单：', JSON.stringify(before))
check('OSS 面板读到 Endpoint 与自定义域名', !!before.endpoint, `endpoint=${before.endpoint} domain=${before.domain || '(空)'}`)

const scrollActions = async () => {
  await js(`(() => {
    const bar = ${SEC}?.querySelector('.pw-actions')
    bar?.scrollIntoView({ block: 'center' })
    return !!bar
  })()`)
  await sleep(300)
}

/* ---------- 1. 带自定义域名：测试通过且不出现 undefined ---------- */
await scrollActions()
await js(`(() => {
  const b = [...${SEC}.querySelectorAll('.pw-actions button')].find(x => x.textContent.includes('测试连接'))
  b?.click(); return !!b
})()`)
await waitFor(`${SEC}?.querySelector('.test-result')`, '测试结果出现', 30000)
await sleep(200)
const withDomain = await js(`(() => {
  const el = ${SEC}?.querySelector('.test-result')
  return { text: el?.textContent?.trim() || '', cls: el?.className || '' }
})()`)
check('带自定义域名测试通过', /连接正常/.test(withDomain.text), withDomain.text.slice(0, 140))
check('回显文件夹数量不是 undefined', /个文件夹/.test(withDomain.text) && !/undefined/.test(withDomain.text), withDomain.text.slice(0, 140))

/* ---------- 2. 制造地域不符：清空自定义域名 + 故意填错 Endpoint ----------
 * 不依赖库里现存的 Endpoint（用户可能已经点过「改用」修好了），
 * 直接在表单里造出「Bucket 在杭州、Endpoint 填北京」这个场景，结果才可复现。 */
await js(`(() => {
  const ep = ${FIELD('Endpoint')}?.querySelector('input')
  const dm = ${FIELD('自定义域名')}?.querySelector('input')
  if (!ep || !dm) return false
  for (const [el, value] of [[ep, 'oss-cn-beijing.aliyuncs.com'], [dm, '']]) {
    el.value = value
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }
  return true
})()`)
await sleep(200)
await scrollActions()
await js(`(() => {
  const b = [...${SEC}.querySelectorAll('.pw-actions button')].find(x => x.textContent.includes('测试连接'))
  b?.click(); return !!b
})()`)
await sleep(300)
await waitFor(`${SEC}?.querySelector('.test-result.error')`, '失败结果出现', 30000)
await sleep(200)

const failed = await js(`(() => {
  const el = ${SEC}?.querySelector('.test-result.error')
  const fixBtn = [...${SEC}.querySelectorAll('.pw-actions button')].find(b => b.textContent.includes('改用'))
  return {
    text: el?.textContent?.trim() || '',
    fixText: fixBtn?.textContent?.replace(/\\s+/g, ' ').trim() || ''
  }
})()`)
console.log('  失败文案：', failed.text)
check('不再笼统归因到 AccessKey', !/AccessKey 无效/.test(failed.text), failed.text.slice(0, 120))
check('点明 Bucket 的真实地域', /实际在 oss-cn-[a-z]+/.test(failed.text), failed.text.slice(0, 120))
check('给出可一键采用的 Endpoint', /改用 oss-cn-[a-z]+\.aliyuncs\.com/.test(failed.fixText), failed.fixText)
await shot('oss-region-hint-error')

/* ---------- 3. 点「改用」：Endpoint 被改写并重测成功 ---------- */
await js(`(() => {
  const b = [...${SEC}.querySelectorAll('.pw-actions button')].find(x => x.textContent.includes('改用'))
  b?.click(); return !!b
})()`)
await waitFor(`${SEC}?.querySelector('.test-result.success')`, '修正后测试通过', 30000)
await sleep(300)

const fixed = await js(`(() => {
  const el = ${SEC}?.querySelector('.test-result.success')
  const ep = ${FIELD('Endpoint')}?.querySelector('input')?.value || ''
  const btn = [...${SEC}.querySelectorAll('.pw-actions button')].find(b => b.textContent.includes('改用'))
  return { text: el?.textContent?.trim() || '', endpoint: ep, stillHasFix: !!btn }
})()`)
console.log('  修正后：', fixed.endpoint, '|', fixed.text.slice(0, 120))
check('Endpoint 已被改写为实际地域', /^oss-cn-[a-z]+\.aliyuncs\.com$/.test(fixed.endpoint), fixed.endpoint)
check('修正后测试通过且文件夹数正常', /连接正常/.test(fixed.text) && /个文件夹/.test(fixed.text) && !/undefined/.test(fixed.text), fixed.text.slice(0, 140))
check('修正按钮已消失', fixed.stillHasFix === false)
await shot('oss-region-hint-fixed')

/* ---------- 4. 不落盘：表单变更只标记「未保存」 ---------- */
const dirty = await js(`(() => {
  const foot = document.querySelector('.settings-foot-hint')?.textContent || ''
  const dot = !!document.querySelector('.settings-dirty')
  return /将保存：/.test(foot) || /有未保存的改动/.test(document.body.textContent || '') || dot
})()`)
check('改表单不会自动保存（仍显示未保存标记）', dirty)

ws.close()
chrome.kill()
const failedCount = results.filter(r => !r.ok).length
console.log(`\n${results.length - failedCount}/${results.length} 通过`)
process.exit(failedCount ? 1 : 0)
