/**
 * 诊断「服务端读不到云存储文件」：只探测下载域名这一跳，不碰凭据。
 *
 * 典型症状：列表/上传正常（走管理 API），但预览、文本、缩略图、打包下载全部 500。
 * 这些请求都由服务端向「下载域名」发 HTTP GET，所以问题一定在这一跳：
 *   • 域名解析不出来 / 解析到不可达地址
 *   • 只有 HTTPS，HTTP 返回 301（rawRequest 不跟随重定向 → 500）
 *   • 被 CDN / 防火墙直接挡掉（403、连接重置、超时）
 *
 * 不带签名，所以拿不到文件内容，但状态码与 Location 足够判断问题在哪。
 *
 * 用法（宿主机）：node scripts/diagnose-cdn.mjs [config/clouddrive.db]
 * 用法（容器内，镜像里没有 scripts/ 时用内联版，见 README 或部署文档）
 */
import { DatabaseSync } from 'node:sqlite'
import { lookup } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'

const dbPath = process.argv[2] || 'config/clouddrive.db'

function readDomain() {
  const db = new DatabaseSync(dbPath)
  const row = db.prepare("SELECT value FROM settings WHERE key = 'kodo.domain'").get()
  if (!row) return ''
  try { return String(JSON.parse(row.value) || '').trim() } catch { return String(row.value).trim() }
}

function probe(url, timeout = 10_000) {
  return new Promise(resolve => {
    const started = Date.now()
    let u
    try { u = new URL(url) } catch { resolve({ url, error: 'URL 不合法' }); return }
    const mod = u.protocol === 'https:' ? https : http
    const req = mod.request({
      protocol: u.protocol, hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: 'GET',
      headers: { 'User-Agent': 'CloudDrive-diagnose' }
    }, res => {
      // 只要响应头，立即断开，不下载响应体
      res.destroy()
      resolve({
        url, status: res.statusCode, location: res.headers.location || '',
        server: res.headers.server || '', ms: Date.now() - started
      })
    })
    req.setTimeout(timeout, () => { req.destroy(); resolve({ url, error: `超时 ${timeout}ms`, ms: Date.now() - started }) })
    req.on('error', err => resolve({ url, error: err.message, ms: Date.now() - started }))
    req.end()
  })
}

const domain = readDomain()
if (!domain) {
  console.log('未在数据库里找到 kodo.domain，无法诊断。请在网页「站点设置 → 七牛云存储」确认下载域名已保存。')
  process.exit(1)
}

console.log(`下载域名：${domain}\n`)

console.log('[1] DNS 解析')
try {
  const addrs = await lookup(domain, { all: true })
  addrs.forEach(a => console.log(`  ${a.family}  ${a.address}`))
} catch (err) {
  console.log(`  解析失败：${err.code || err.message}`)
  console.log('\n结论：容器内解析不出这个域名 —— 检查宿主机 /etc/resolv.conf、内网 DNS 或域名是否已删除。')
  process.exit(1)
}

console.log('\n[2] HTTP / HTTPS 连通性（不带签名，401/403/404 都算通）')
const httpRes = await probe(`http://${domain}/`)
const httpsRes = await probe(`https://${domain}/`)

const show = (label, r) => {
  if (r.error) console.log(`  ${label}: 失败 — ${r.error}`)
  else console.log(`  ${label}: ${r.status}${r.location ? ` → ${r.location}` : ''}${r.server ? `（${r.server}）` : ''} ${r.ms}ms`)
}
show('http ', httpRes)
show('https', httpsRes)

console.log('\n判断：')
if (httpRes.error) {
  console.log(`  • HTTP 这一跳失败（${httpRes.error}）。而站点当前配置是「下载与预览使用 HTTPS 未勾选」，`)
  console.log('    服务端会按 http 取文件，因此预览 / 文本 / 缩略图全部 500。')
  console.log('    修法：后台勾选「下载与预览使用 HTTPS」后保存，或让 CDN 域名支持 HTTP。')
} else if (/^3\d\d$/.test(String(httpRes.status)) && /^https:/i.test(httpRes.location)) {
  console.log('  • HTTP 被 301/302 跳到 HTTPS，而服务端下载请求不跟随重定向 → 直接 500。')
  console.log('    修法：后台勾选「下载与预览使用 HTTPS」后保存（票据即按 https 签发）。')
} else if (httpRes.status === 200 || httpRes.status === 206) {
  console.log('  • 下载域名这一跳是通的，问题不在这层。请看容器日志里「请求处理失败」的 internal 字段：')
  console.log('    docker logs <容器名> --tail 200 2>&1 | grep -A2 "请求处理失败"')
} else {
  console.log('  • 域名可达但返回了非 200，通常是私有空间未带签名（正常）或域名未绑定该空间。')
  console.log('    若同时 https 也失败，基本是域名绑定 / 证书问题。')
}
