#!/usr/bin/env node
/**
 * 免登录下载链接端到端回归。
 *
 * 运行：node scripts/check-download-link.mjs [baseUrl]（需本机服务已启动）
 * 默认 admin / admin123，可用 CD_USER / CD_PASS 覆盖。
 *
 * 覆盖：匿名下载（无 Cookie / 无 Authorization）、强制 attachment、HEAD / Range、
 *       与「直链也要求登录」策略无关、隐藏与加密目录同样可下载、撤销、过期、
 *       文件删除后自动失效、目录与非法 token 被拒、库里只存 token 哈希。
 * 会建一个临时目录，跑完删除，不改动任何既有文件。
 */
import { DatabaseSync } from 'node:sqlite'
import { dbFilePath } from '../server/config/db.js'

const BASE = (process.argv[2] || process.env.BASE_URL || 'http://localhost:5052').replace(/\/$/, '')
const USER = process.env.CD_USER || 'admin'
const PASS = process.env.CD_PASS || 'admin123'

let token = ''
const checks = []
const ok = (name, cond, extra = '') => {
  checks.push({ name, ok: !!cond })
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`)
}

async function request(url, { method = 'GET', body, auth = true, headers = {}, json = true } = {}) {
  const h = { ...headers }
  if (body !== undefined && !Buffer.isBuffer(body)) h['Content-Type'] = 'application/json'
  if (auth && token) h.Authorization = `Bearer ${token}`
  const res = await fetch(BASE + url, {
    method, headers: h,
    body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body)
  })
  const buf = Buffer.from(await res.arrayBuffer())
  let data = buf
  if (json) { try { data = JSON.parse(buf.toString('utf8')) } catch { /* 保留字节 */ } }
  return { status: res.status, data, buf, headers: res.headers }
}

/** 匿名请求：不带任何鉴权头，也不带 Cookie —— 这正是「不需要登录」的判定条件 */
const anonymous = (url, opts = {}) => fetch(BASE + url, opts)

async function main() {
  console.log(`\n免登录下载链接回归 → ${BASE}\n`)

  const cap = await request('/api/auth/captcha', { auth: false })
  const loginBody = { username: USER, password: PASS }
  if (cap.data?.required && cap.data?.devAnswer) {
    loginBody.captchaId = cap.data.id
    loginBody.captchaCode = cap.data.devAnswer
  }
  const login = await request('/api/auth/login', { method: 'POST', auth: false, body: loginBody })
  if (login.status !== 200) { console.error('登录失败：', login.status, login.data); process.exit(1) }
  token = login.data.accessToken

  const tag = Math.random().toString(36).slice(2, 8)
  const dir = `/_dllink_${tag}`
  const fileName = `下载测试-${tag}.txt`
  const payload = Buffer.from(`CloudDrive 免登录下载链接测试 ${tag} 你好\n`, 'utf8')
  const filePath = `${dir}/${fileName}`

  await request('/api/files/mkdir', { method: 'POST', body: { path: '/', name: dir.slice(1) } })
  const up = await request(`/api/upload?path=${encodeURIComponent(dir)}&name=${encodeURIComponent(fileName)}`, {
    method: 'POST', body: payload, json: false,
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Size': String(payload.length) }
  })
  ok('测试文件已上传', up.status === 200, `status ${up.status}`)

  try {
    /* ---------------- 1. 签发 ---------------- */
    const created = await request('/api/share/download-link', {
      method: 'POST', body: { path: filePath, expiresIn: 3600 }
    })
    ok('签发成功', created.status === 200 && !!created.data?.id, `status ${created.status}`)
    const link = created.data || {}
    ok('返回 /fd/ 匿名地址', /^\/fd\/[A-Za-z0-9_-]{40,}$/.test(link.relativeUrl || ''), link.relativeUrl)
    ok('绝对地址带当前站点域名', String(link.url || '').startsWith(BASE + '/fd/'), link.url)
    ok('显式标记 anonymous', link.anonymous === true)
    ok('有效期约 1 小时后', Math.abs((link.expiresAt || 0) - (Date.now() + 3600_000)) < 30_000)
    ok('附带二维码', /^data:image\/png;base64,/.test(link.qrDataUrl || ''))
    ok('响应不额外暴露 token / tokenHash 字段', !('token' in link) && !('tokenHash' in link))
    ok('相对地址与绝对地址指向同一个 token', link.url.endsWith(link.relativeUrl))

    /* ---------------- 2. 免登录下载 ---------------- */
    const res = await anonymous(link.relativeUrl)
    const body = Buffer.from(await res.arrayBuffer())
    ok('无登录态 GET 返回 200', res.status === 200, `status ${res.status}`)
    ok('字节内容与原文件一致', body.equals(payload), `${body.length}/${payload.length} bytes`)
    const disp = res.headers.get('content-disposition') || ''
    ok('强制 attachment 下载', /^attachment;/.test(disp) && decodeURIComponent(disp).includes(fileName), disp)
    ok('不缓存匿名下载内容', /no-store/.test(res.headers.get('cache-control') || ''), res.headers.get('cache-control'))
    ok('禁止索引', /noindex/i.test(res.headers.get('x-robots-tag') || ''), res.headers.get('x-robots-tag'))

    const resNoAuthApi = await fetch(BASE + '/api/files?path=%2F')
    ok('对照：普通文件接口匿名仍为 401', resNoAuthApi.status === 401, `status ${resNoAuthApi.status}`)

    // /d 是否匿名取决于站点策略，不能写死 403；真正要证明的是「无论策略如何，/fd 都能匿名下载」。
    const directPath = '/d' + filePath.split('/').map(encodeURIComponent).join('/')
    const siteCfg = await request('/api/config/site')
    const policyOn = !!siteCfg.data?.security?.requireAuthDirectLink
    const resDirect = await anonymous(directPath)
    ok('对照：/d 永久直链遵循站点登录策略',
      policyOn ? [401, 403].includes(resDirect.status) : resDirect.status === 200,
      `policy=${policyOn} status=${resDirect.status}`)

    // 临时把策略调到最严格，验证新链接不依赖它；finally 里一定还原用户原值
    try {
      await request('/api/config/all', { method: 'PUT', body: { values: { 'security.requireAuthDirectLink': true } } })
      await new Promise(r => setTimeout(r, 150))
      const strictDirect = await anonymous(directPath)
      const strictFd = await anonymous(link.relativeUrl)
      const strictBody = Buffer.from(await strictFd.arrayBuffer())
      ok('开启「直链也要求登录」后 /d 被拒', [401, 403].includes(strictDirect.status), `status ${strictDirect.status}`)
      ok('开启「直链也要求登录」后 /fd 仍免登录下载', strictFd.status === 200 && strictBody.equals(payload), `status ${strictFd.status}`)
    } finally {
      await request('/api/config/all', { method: 'PUT', body: { values: { 'security.requireAuthDirectLink': policyOn } } })
    }

    /* ---------------- 3. HEAD / Range ---------------- */
    const head = await anonymous(link.relativeUrl, { method: 'HEAD' })
    ok('匿名 HEAD 返回 200', head.status === 200, `status ${head.status}`)
    ok('HEAD 带正确 Content-Length', head.headers.get('content-length') === String(payload.length), head.headers.get('content-length'))
    const ranged = await anonymous(link.relativeUrl, { headers: { Range: 'bytes=0-9' } })
    const slice = Buffer.from(await ranged.arrayBuffer())
    ok('匿名 Range 返回 206', ranged.status === 206, `status ${ranged.status}`)
    ok('Range 字节正确', slice.equals(payload.subarray(0, 10)), `${slice.length} bytes`)

    /* ---------------- 4. 隐藏 / 加密目录不受影响 ---------------- */
    const hide = await request('/api/files/hide', { method: 'POST', body: { paths: [filePath], hidden: true } })
    ok('文件已设为隐藏', hide.status === 200, `status ${hide.status}`)
    const hiddenLink = await request('/api/share/download-link', { method: 'POST', body: { path: filePath, expiresIn: 3600 } })
    const hiddenGet = await anonymous(hiddenLink.data?.relativeUrl)
    const hiddenBody = Buffer.from(await hiddenGet.arrayBuffer())
    ok('隐藏文件的链接仍可匿名下载', hiddenGet.status === 200 && hiddenBody.equals(payload), `status ${hiddenGet.status}`)

    const enc = await request('/api/auth/folders/encrypt', { method: 'POST', body: { path: dir, password: 'test-pwd-123' } })
    ok('目录已加密', enc.status === 200, `status ${enc.status}`)
    const encGet = await anonymous(link.relativeUrl)
    const encBody = Buffer.from(await encGet.arrayBuffer())
    ok('加密目录内的文件链接仍可匿名下载', encGet.status === 200 && encBody.equals(payload), `status ${encGet.status}`)
    await request('/api/auth/folders/decrypt', { method: 'POST', body: { path: dir, password: 'test-pwd-123' } })
    await request('/api/files/hide', { method: 'POST', body: { paths: [filePath], hidden: false } })

    /* ---------------- 5. 列表与下载次数 ---------------- */
    const list = await request(`/api/share/download-links?path=${encodeURIComponent(filePath)}`)
    const listed = list.data?.items || []
    ok('可按文件列出历史链接', list.status === 200 && listed.length >= 2, `${listed.length} 条`)
    ok('列表含状态与下载次数', listed.every(x => x.status && Number.isFinite(x.downloads)), JSON.stringify(listed[0] || {}))
    ok('下载次数已累计', listed.find(x => x.id === link.id)?.downloads >= 2, `${listed.find(x => x.id === link.id)?.downloads}`)
    ok('列表不泄露 token 哈希', !JSON.stringify(list.data).includes('tokenHash'))

    /* ---------------- 6. 参数校验 ---------------- */
    const badDir = await request('/api/share/download-link', { method: 'POST', body: { path: dir, expiresIn: 3600 } })
    ok('文件夹不能签发下载链接', badDir.status === 400, `status ${badDir.status} ${JSON.stringify(badDir.data?.error?.message || '')}`)
    const badTtl = await request('/api/share/download-link', { method: 'POST', body: { path: filePath, expiresIn: 5 } })
    ok('过短有效期被拒绝', badTtl.status === 400, `status ${badTtl.status}`)
    const badToken = await anonymous('/fd/not-a-real-token')
    ok('伪造 token 返回 410', badToken.status === 410, `status ${badToken.status}`)
    const badHtml = await anonymous('/fd/not-a-real-token', { headers: { Accept: 'text/html' } })
    const html = await badHtml.text()
    ok('浏览器打开失效链接给人话页面', badHtml.status === 410 && html.includes('下载链接不可用'))
    const forever = await request('/api/share/download-link', { method: 'POST', body: { path: filePath, expiresIn: 'forever' } })
    ok('支持永久有效', forever.status === 200 && forever.data?.expiresAt === null, JSON.stringify(forever.data?.expiresAt))

    /* ---------------- 7. 撤销 ---------------- */
    const revoked = await request(`/api/share/download-links/${link.id}`, { method: 'DELETE' })
    ok('撤销接口返回成功', revoked.status === 200 && revoked.data?.status === 'revoked', `status ${revoked.status}`)
    const afterRevoke = await anonymous(link.relativeUrl)
    ok('撤销后链接立即失效', afterRevoke.status === 410, `status ${afterRevoke.status}`)
    const listAfter = await request(`/api/share/download-links?path=${encodeURIComponent(filePath)}`)
    ok('列表标记为已撤销', listAfter.data?.items?.find(x => x.id === link.id)?.status === 'revoked')

    /* ---------------- 8. 过期（直接把本测试自己的记录调到过去） ---------------- */
    let conn = null
    try {
      conn = new DatabaseSync(dbFilePath())
      conn.prepare('UPDATE download_links SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, hiddenLink.data.id)
      conn.close(); conn = null
      const expired = await anonymous(hiddenLink.data.relativeUrl)
      ok('过期链接返回 410', expired.status === 410, `status ${expired.status}`)
    } catch (err) {
      ok('过期链接返回 410', false, err.message)
    } finally { try { conn?.close() } catch { /* ignore */ } }

    /* ---------------- 9. 文件删除后自动失效 ---------------- */
    const foreverUrl = forever.data?.relativeUrl
    await request('/api/files/delete', { method: 'POST', body: { paths: [filePath] } })
    const afterDelete = await anonymous(foreverUrl)
    ok('文件删除后链接自动失效', afterDelete.status === 404, `status ${afterDelete.status}`)

    /* ---------------- 10. 库里只存哈希 ---------------- */
    try {
      conn = new DatabaseSync(dbFilePath(), { readOnly: true })
      const row = conn.prepare('SELECT token_hash FROM download_links WHERE id = ?').get(link.id)
      conn.close(); conn = null
      const raw = link.relativeUrl.split('/').pop()
      ok('数据库只存 token 的 SHA-256 哈希', !!row?.token_hash && row.token_hash !== raw && /^[a-f0-9]{64}$/.test(row.token_hash))
    } catch (err) {
      ok('数据库只存 token 的 SHA-256 哈希', false, err.message)
    } finally { try { conn?.close() } catch { /* ignore */ } }
  } finally {
    // 中途失败时临时文件还在，只删目录会被「文件夹非空」挡下；先删文件再删目录
    await request('/api/files/delete', { method: 'POST', body: { paths: [filePath] } }).catch(() => {})
    await request('/api/files/delete', { method: 'POST', body: { paths: [dir] } }).catch(() => {})
  }

  const pass = checks.filter(c => c.ok).length
  console.log(`\n${pass}/${checks.length} 通过`)
  if (pass !== checks.length) {
    console.log('失败项：' + checks.filter(c => !c.ok).map(c => c.name).join('、'))
    process.exitCode = 1
  }
}

main().catch(err => { console.error('脚本异常：', err); process.exitCode = 1 })
