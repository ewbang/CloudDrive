/**
 * 直传会话活跃时间 / 心跳 / 重签回归（纯 Node + 静态检查）。
 *
 * 覆盖：30 分钟创建时间不再误杀慢网大文件；touch 刷新活跃时间；
 * refresh 复用 uploadId（否则 multipart 旧分片全部作废）；跨用户会话隔离。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { UploadService } from '../server/features/files/upload.service.js'

let pass = 0, fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`) }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`) }
}

function makeService() {
  const calls = { aborted: [] }
  const repo = {
    presignUpload: async (p, opts) => ({ mode: 'multipart', method: 'PUT', url: `https://cloud.test/${calls.n = (calls.n || 0) + 1}`,
      uploadId: opts.uploadId || 'UID', partSize: opts.partSize, parts: [{ index: 0, url: `https://cloud.test/p0?v=${calls.n}` }] }),
    abortUpload: async (p, ticket) => calls.aborted.push({ p, ticket }),
    stat: async () => ({ name: 'a.bin', size: 1000, isDir: false })
  }
  const auth = { assertFolderAccess: () => {} }
  const service = new UploadService({ repo, auth })
  service._cfg = () => ({ upload: { maxFileSizeBytes: 10_000, maxFileSize: '10KB', chunkSizeBytes: 5_000 } })
  return { service, calls }
}

const req = { user: { sub: 'admin' } }

console.log('\n[1] 心跳维持会话')
{
  const { service } = makeService()
  service.sessions.set('t1', {
    direct: true, targetPath: '/a.bin', size: 1000, owner: 'admin',
    ticket: { mode: 'single', mime: 'text/plain' },
    createdAt: Date.now() - 35 * 60_000, lastActiveAt: Date.now() - 35 * 60_000
  })
  ok('创建 35 分钟但因心跳活跃，touch 仍可用', service.touch('t1', req).ok === true)
  const t2 = service.touch('t1', req)
  ok('touch 返回新的过期时间', t2.expiresAt > Date.now() + 5 * 60 * 60_000)
  let err = null
  try { service.touch('t1', { user: { sub: 'other' } }) } catch (e) { err = e }
  ok('跨用户不能续期别人的票据', err?.code === 'FORBIDDEN')
}
{
  const { service } = makeService()
  service.sessions.set('t1', {
    direct: true, targetPath: '/a.bin', size: 1000, owner: 'admin',
    ticket: { mode: 'single' }, createdAt: Date.now() - 7 * 3600_000, lastActiveAt: Date.now() - 7 * 3600_000
  })
  let err = null
  try { service.touch('t1', req) } catch (e) { err = e }
  ok('超过 6 小时空闲的票据被拒绝并清除', err?.code === 'NOT_FOUND' && !service.sessions.has('t1'))
}

console.log('\n[2] sweep 按最后活跃时间 + 直传独立 TTL')
{
  const { service, calls } = makeService()
  service.sessions.set('direct', {
    direct: true, targetPath: '/d.bin', ticket: { uploadId: 'UID' },
    createdAt: Date.now() - 7 * 3600_000, lastActiveAt: Date.now() - 7 * 3600_000
  })
  service.sessions.set('local', {
    targetPath: '/l.bin', dir: '/tmp/l',
    createdAt: Date.now() - 31 * 60_000, lastActiveAt: Date.now() - 31 * 60_000
  })
  service.sessions.set('fresh', {
    direct: true, targetPath: '/f.bin', ticket: {},
    createdAt: Date.now() - 35 * 60_000, lastActiveAt: Date.now() - 1000
  })
  service.sweep()
  ok('直传空闲 7 小时被回收', !service.sessions.has('direct'))
  ok('回收时中止云端 multipart', calls.aborted.length === 1 && calls.aborted[0].ticket.uploadId === 'UID')
  ok('本地会话仍按 30 分钟空闲回收', !service.sessions.has('local'))
  ok('刚心跳过的直传会话保留', service.sessions.has('fresh'))
}

console.log('\n[3] 按需重签复用 uploadId')
{
  const { service } = makeService()
  service.sessions.set('t1', {
    direct: true, targetPath: '/a.bin', size: 12_000, owner: 'admin', existed: false,
    ticket: { mode: 'multipart', uploadId: 'UID', mime: 'application/octet-stream', partSize: 5_000 },
    createdAt: Date.now(), lastActiveAt: Date.now()
  })
  const before = service.sessions.get('t1').ticket
  const activeBefore = service.sessions.get('t1').lastActiveAt
  const out = await service.refresh('t1', req)
  const after = service.sessions.get('t1').ticket
  ok('重签沿用原 uploadId', out.uploadId === 'UID' && after.uploadId === 'UID')
  ok('重签返回新的签名地址', out.url !== before.url && after.url === out.url)
  const session = service.sessions.get('t1')
  ok('重签不改变目标大小与路径', session.size === 12_000 && session.targetPath === '/a.bin')
  ok('重签刷新活跃时间', service.sessions.get('t1').lastActiveAt >= activeBefore)
  let err = null
  try { await service.refresh('t1', { user: { sub: 'other' } }) } catch (e) { err = e }
  ok('跨用户不能重签别人的票据', err?.code === 'FORBIDDEN')
}

console.log('\n[4] 前后端接线静态检查')
{
  const routes = fs.readFileSync('server/features/files/upload.routes.js', 'utf8')
  ok('服务端注册 touch 路由', /post\('\/ticket\/touch'/.test(routes))
  ok('服务端注册 refresh 路由', /post\('\/ticket\/refresh'/.test(routes))
  const api = fs.readFileSync('web/src/api/index.js', 'utf8')
  ok('前端提供心跳与重签方法', /uploadTicketTouch:/.test(api) && /uploadTicketRefresh:/.test(api))
  ok('上传过程每 2 分钟心跳', /setInterval\([\s\S]*120_000\)/.test(api))
  ok('收到 401/403 时重签重试', /err\.status !== 401 && err\.status !== 403/.test(api))
  ok('ETag 按 index 保存，不受重签数组替换影响', /etags\.set\(part\.index/.test(api) && /etags\.get\(p\.index\)/.test(api))
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
