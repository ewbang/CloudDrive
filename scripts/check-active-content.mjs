/**
 * 活动内容内联执行防护回归。
 *
 * 覆盖：危险扩展名/MIME 识别；文件流在预览通道也强制 attachment；
 * 匿名收集口拒收网页/脚本；CSP 不再允许 unsafe-inline / unsafe-eval 与 http 连接。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { Readable, Writable } from 'node:stream'
import { isActiveContent } from '../server/utils/activeContent.js'
import { serveFileStream } from '../server/utils/httpStream.js'
import { CollectService } from '../server/features/collect/collect.service.js'

let pass = 0, fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`) }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`) }
}

console.log('\n[1] 活动内容识别')
for (const name of ['a.html', 'A.HTM', 'x.svg', 'x.xhtml', 'x.xml', 'x.js', 'x.mjs', 'x.css', 'x.php', 'x.hta']) {
  ok(`${name} 判为活动内容`, isActiveContent(name))
}
for (const name of ['a.txt', 'a.pdf', 'a.jpg', 'a.mp4', 'a.md', 'notes.csv']) {
  ok(`${name} 允许正常预览`, !isActiveContent(name))
}
ok('按 MIME 识别（无扩展名也能拦）', isActiveContent('download', 'text/html'))
ok('按扩展名覆盖 octet-stream', isActiveContent('evil.svg', 'application/octet-stream'))

console.log('\n[2] 文件流强制附件')
async function streamHeaders({ name, mime, download = false, disposition = true }) {
  const out = {}
  const res = new Writable({ write(_chunk, _enc, cb) { cb() } })
  res.setHeader = (k, v) => { out[k] = v }
  res.status = () => res
  const repo = {
    stat: async () => ({ name, size: 10, isDir: false, mime }),
    read: async () => ({ stream: Readable.from([Buffer.alloc(10)]), mime })
  }
  await serveFileStream({ headers: {}, method: 'GET' }, res, { repo, path: `/${name}`, download, disposition })
  return out
}
{
  const h = await streamHeaders({ name: 'evil.html', mime: 'text/html', download: false, disposition: false })
  ok('预览通道的 HTML 也被强制附件', /^attachment;/.test(h['Content-Disposition'] || ''), h['Content-Disposition'])
}
{
  const h = await streamHeaders({ name: 'evil.svg', mime: 'image/svg+xml' })
  ok('SVG 不再以 inline 返回', /^attachment;/.test(h['Content-Disposition'] || ''))
}
{
  const h = await streamHeaders({ name: 'a.jpg', mime: 'image/jpeg', download: false })
  ok('普通图片仍可内联预览', /^inline;/.test(h['Content-Disposition'] || ''))
}

console.log('\n[3] 匿名收集口拒收')
{
  const collects = new CollectService({ repo: {} })
  const rec = { id: 'c1', path: '/inbox', requireCode: false }
  for (const name of ['evil.html', 'x.svg', 'payload.js']) {
    let err = null
    try {
      await collects.receiveUpload({ headers: {}, ip: '127.0.0.1' }, rec, { name })
    } catch (e) { err = e }
    ok(`收集口拒绝 ${name}`, err?.code === 'BAD_REQUEST' && /网页或脚本/.test(err.message))
  }
}

console.log('\n[4] CSP 静态检查')
{
  const m = fs.readFileSync('server/core/middleware.js', 'utf8')
  const csp = m.slice(m.indexOf("res.setHeader('Content-Security-Policy'"), m.indexOf('next()', m.indexOf("res.setHeader('Content-Security-Policy'")))
  ok('script-src 不含 unsafe-inline', !/script-src[^\n]*unsafe-inline/.test(csp))
  ok('script-src 不含 unsafe-eval', !/script-src[^\n]*unsafe-eval/.test(csp))
  ok('connect-src 不再放行明文 http', !/connect-src[^\n]*http:/.test(csp))
  ok('保留 style-src 的 unsafe-inline（Vue 动态样式）', /style-src[^\n]*unsafe-inline/.test(csp))
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
