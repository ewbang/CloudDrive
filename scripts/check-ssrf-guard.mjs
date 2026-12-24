/**
 * 管理端 SSRF 防护与 /ready 信息暴露回归（纯 Node）。
 *
 * 覆盖：回环/私网/元数据地址一律拒绝；显式开关才允许内网明文服务；
 * safeFetch 不跟随重定向；四家存储探测与 Office 测试连接都接入；/ready 不再返回挂载拓扑。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { assertSafeEndpoint, safeFetch } from '../server/utils/ssrfGuard.js'

let pass = 0, fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`) }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`) }
}
const rejects = async fn => { try { await fn(); return false } catch { return true } }

console.log('\n[1] 危险地址一律拒绝')
for (const [label, input] of [
  ['本机 IPv4', '127.0.0.1'],
  ['本机 IPv6', '[::1]'],
  ['云元数据', '169.254.169.254'],
  ['云元数据域名', 'metadata.google.internal'],
  ['私网 10/8', '10.0.0.5'],
  ['私网 172.16/12', '172.16.0.1'],
  ['私网 192.168/16', '192.168.1.1'],
  ['CGNAT', '100.64.0.1'],
  ['IPv6 私网', '[fd00::1]'],
  ['未指定地址', '0.0.0.0']
]) {
  ok(`${label} 被拒绝`, await rejects(() => assertSafeEndpoint(input)))
}
for (const input of ['https://user:pwd@example.com', 'https://example.com/a b', 'ftp://example.com', 'javascript:alert(1)']) {
  ok(`${input} 被拒绝`, await rejects(() => assertSafeEndpoint(input)))
}

console.log('\n[2] 正常地址与内网逃生舱')
{
  const url = await assertSafeEndpoint('8.8.8.8')
  ok('公网 IP 通过并规范化为 https', /^https:\/\/8\.8\.8\.8\/?$/.test(url), url)
  ok('公网 http 明文被拒绝', await rejects(() => assertSafeEndpoint('http://8.8.8.8')))
  ok('显式开启后允许内网地址', !!(await assertSafeEndpoint('192.168.1.10', { allowPrivate: true })))
  ok('显式开启后允许内网 http', !!(await assertSafeEndpoint('http://192.168.1.10:9000', { allowPrivate: true })))
  ok('即使开启内网也不放行元数据', await rejects(() => assertSafeEndpoint('169.254.169.254', { allowPrivate: true })))
}

console.log('\n[3] safeFetch 不跟随重定向')
{
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return new Response('ok', { status: 200 })
  }
  try {
    const res = await safeFetch('https://8.8.8.8/healthcheck', { method: 'GET' })
    ok('正常响应直接返回', res.status === 200)
    ok('请求明确关闭自动重定向', calls[0].init.redirect === 'manual')
    ok('正常响应只请求一次', calls.length === 1)

    calls.length = 0
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init })
      return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } })
    }
    ok('危险重定向目标被拒绝', await rejects(() => safeFetch('https://8.8.8.8/healthcheck')))
    ok('拒绝发生在第二次请求之前', calls.length === 1)
  } finally {
    globalThis.fetch = original
  }
}

console.log('\n[4] 全链路接入')
for (const name of ['oss', 'cos', 'kodo', 'uss']) {
  const src = fs.readFileSync(`server/features/site/${name}Settings.service.js`, 'utf8')
  ok(`${name.toUpperCase()} 探测接入 SSRF 校验`, /assertConfiguredEndpoint/.test(src) && /ssrfGuard\.js/.test(src))
}
{
  const office = fs.readFileSync('server/features/office/office.service.js', 'utf8')
  ok('Office 测试连接使用 safeFetch', /safeFetch\(attempt\.url/.test(office) && !/redirect: 'follow'/.test(office))
  const app = fs.readFileSync('server/app.js', 'utf8')
  const ready = app.slice(app.indexOf("app.get('/ready'"), app.indexOf("app.get('/robots.txt'"))
  ok('/ready 不再返回 mounts', /json\(\{ ready: !!ready \}\)/.test(ready) && !/mounts \}\)/.test(ready))
  const defaults = fs.readFileSync('server/config/index.js', 'utf8')
  ok('内网 endpoint 默认拒绝', /allowPrivateEndpoints: false/.test(defaults))
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
