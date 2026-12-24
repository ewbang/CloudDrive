/**
 * 下载带宽与缓存/并发优化回归（纯 Node + 静态检查）。
 *
 * 覆盖：ETag / 304 条件请求；Range 不会被 304 误伤；单文件下载改走签名直链
 * （不再 fetch+blob 整文件进内存）；/dl 与 /fd 支持 302；两类分片上传均 3 路并发。
 */
import fs from 'node:fs'
import { Readable, Writable } from 'node:stream'
import { serveFileStream } from '../server/utils/httpStream.js'

let pass = 0, fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`) }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`) }
}

function stream(reqHeaders, { name = 'a.jpg', mime = 'image/jpeg', size = 10 } = {}) {
  const out = { headers: {}, status: 200, ended: false }
  const res = new Writable({ write(_c, _e, cb) { cb() } })
  res.setHeader = (k, v) => { out.headers[k] = v }
  res.status = s => { out.status = s; return res }
  const end = res.end.bind(res)
  res.end = (...args) => { out.ended = true; return end(...args) }
  const repo = {
    stat: async () => ({ name, size, isDir: false, mtime: new Date('2026-01-01T00:00:00Z') }),
    read: async () => ({ stream: Readable.from([Buffer.alloc(size)]), mime })
  }
  return serveFileStream({ headers: reqHeaders, method: 'GET' }, res, { repo, path: `/${name}`, disposition: false })
    .then(() => out)
}

console.log('\n[1] 条件请求与缓存头')
{
  const first = await stream({})
  ok('响应带 ETag', /^"\d+-\d+"$/.test(first.headers.ETag || ''), first.headers.ETag)
  ok('私有内容使用短缓存', /^private/.test(first.headers['Cache-Control'] || ''))
  const second = await stream({ 'if-none-match': first.headers.ETag })
  ok('If-None-Match 命中返回 304', second.status === 304)
}
{
  const first = await stream({})
  const ranged = await stream({ range: 'bytes=0-4', 'if-none-match': first.headers.ETag })
  ok('Range 请求仍返回 206（不被 304 误伤）', ranged.status === 206 && ranged.headers['Content-Range'] === 'bytes 0-4/10')
}

console.log('\n[2] 单文件下载不再整文件进内存')
{
  const api = fs.readFileSync('web/src/api/index.js', 'utf8')
  const start = api.indexOf('export async function downloadSingle')
  const end = api.indexOf('export async function uploadFile', start)
  const fn = api.slice(start, end)
  ok('downloadSingle 不再读取 blob', !/res\.blob\(\)/.test(fn) && !/createObjectURL/.test(fn))
  ok('改为签发 5 分钟临时直链', /shareApi\.link\(path, 'temp', 300\)/.test(fn))
  ok('浏览器导航到 direct 直链', /direct=1/.test(fn) && /a\.click\(\)/.test(fn))
  const share = fs.readFileSync('server/features/share/share.service.js', 'utf8')
  ok('/dl 支持 302 到对象存储', /req\.query\.direct === '1'/.test(share) && /res\.redirect\(302, url\)/.test(share))
  const links = fs.readFileSync('server/features/share/downloadLinks.service.js', 'utf8')
  ok('/fd 也支持 302 直链', /req\.query\.direct === '1'/.test(links) && /res\.redirect\(302, url\)/.test(links))
}

console.log('\n[3] 分片并发')
{
  const api = fs.readFileSync('web/src/api/index.js', 'utf8')
  const direct = api.slice(api.indexOf('async function uploadDirect'), api.indexOf('async function uploadChunked'))
  const chunked = api.slice(api.indexOf('async function uploadChunked'), api.indexOf('export { ApiError }'))
  ok('云存储分片 3 路并发', /Math\.min\(3, queue\.length\)/.test(direct) && /Promise\.all/.test(direct))
  ok('本地分片 3 路并发', /Math\.min\(3, pending\.length\)/.test(chunked) && /Promise\.all/.test(chunked))
  ok('并发失败时停止派发新片', /failed = true/.test(direct) && /failed = true/.test(chunked))
  ok('ETag 仍按 index 收集（乱序安全）', /etags\.set\(part\.index/.test(direct))
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
