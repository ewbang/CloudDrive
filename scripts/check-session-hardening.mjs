/**
 * 会话配额、分片参数与覆盖上传安全回归（纯 Node，无需服务/云账号）。
 *
 * 覆盖：全局/单用户会话上限；index 集合与 ETag 格式校验；有效分片大小；
 * 覆盖上传先写临时 key、失败不替换原文件、成功走服务端原子替换；清理并发上限。
 */
import assert from 'node:assert/strict'
import { UploadService } from '../server/features/files/upload.service.js'

let pass = 0, fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`) }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`) }
}
const admin = { user: { sub: 'admin' } }

function makeService(overrides = {}) {
  const calls = { rename: [], remove: [], presign: [], abort: [], complete: [] }
  let statNull = !!overrides.statNull
  const repo = {
    stat: async p => statNull ? null : ({ name: p.split('/').pop(), path: p, size: 1000, isDir: false }),
    list: async () => [],
    mkdirp: async () => {},
    presignUpload: async (p, opts) => { calls.presign.push({ p, opts }); return { mode: 'single', method: 'PUT', url: 'https://cloud.test/x', headers: {} } },
    completeUpload: async (p, t, parts) => { calls.complete.push({ p, parts }); return { size: 1000 } },
    rename: async (a, b) => {
      calls.rename.push([a, b])
      // 只在「临时对象落位」这一步失败，用于验证原文件能从备份恢复。
      if (overrides.renameFail && calls.rename.length === 2) throw new Error('rename failed')
    },
    remove: async p => { calls.remove.push(p) },
    abortUpload: async p => { calls.abort.push(p) },
    ...overrides.repo
  }
  const service = new UploadService({ repo, auth: { assertFolderAccess: () => {} } })
  service._cfg = () => ({
    upload: { maxFileSizeBytes: 2 * 1024 * 1024 * 1024, maxFileSize: '2GB', chunkSizeBytes: overrides.chunkSize || 5 * 1024 * 1024, conflictStrategy: 'rename' },
    abs: { uploads: '/tmp' }
  })
  return { service, calls, setStatNull: v => { statNull = v } }
}

function directSession(service, extra = {}) {
  service.sessions.set('t1', {
    direct: true, targetPath: '/dir/a.bin', uploadPath: '/dir/a.bin',
    targetDir: '/dir', finalName: 'a.bin', size: 1000, existed: false, overwrite: false,
    owner: 'admin', ticket: { mode: 'single', mime: 'application/octet-stream' },
    createdAt: Date.now(), lastActiveAt: Date.now(), ...extra
  })
  return 't1'
}

console.log('\n[1] 会话配额')
{
  const { service, setStatNull } = makeService()
  setStatNull(true)
  for (let i = 0; i < 50; i++) service.sessions.set(`u${i}`, { owner: 'admin' })
  let err = null
  try { await service.ticket({ path: '/', name: 'x', size: 100 }, admin) } catch (e) { err = e }
  ok('单用户 50 张票据后拒绝新票据', err?.code === 'RATE_LIMITED' && /50/.test(err.message))
}
{
  const { service, setStatNull } = makeService()
  setStatNull(true)
  for (let i = 0; i < 500; i++) service.sessions.set(`s${i}`, { owner: `user${i}` })
  let err = null
  try { await service.ticket({ path: '/', name: 'x', size: 100 }, { user: { sub: 'new-user' } }) } catch (e) { err = e }
  ok('全局 500 张票据后拒绝新票据', err?.code === 'RATE_LIMITED' && /500/.test(err.message))
}

console.log('\n[2] 分片参数与大小')
{
  const { service, calls } = makeService({ chunkSize: 1024 })
  await service.ticket({ path: '/', name: 'big.bin', size: 1024 * 1024 * 1024 }, admin)
  const partSize = calls.presign[0].opts.partSize
  ok('自动抬高分片到厂商下限', partSize >= 1024 * 1024, String(partSize))
  ok('分片数不超过 10000', Math.ceil(1024 * 1024 * 1024 / partSize) <= 10000)
}
{
  const { service, calls } = makeService({ chunkSize: 5 * 1024 * 1024 })
  const parts = [{ index: 0, etag: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }, { index: 1, etag: '"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"' }]
  const id = directSession(service, { ticket: { mode: 'multipart', parts: [{ index: 0 }, { index: 1 }] } })
  await service.directComplete(id, parts, admin)
  ok('合法 ETag（含 OSS/COS 引号）通过', calls.complete.length === 1)
}
for (const [label, parts] of [
  ['重复 index', [{ index: 0, etag: 'a'.repeat(32) }, { index: 0, etag: 'b'.repeat(32) }]],
  ['越界 index', [{ index: 0, etag: 'a'.repeat(32) }, { index: 9, etag: 'b'.repeat(32) }]],
  ['缺片', [{ index: 0, etag: 'a'.repeat(32) }]],
  ['空 ETag', [{ index: 0, etag: 'a'.repeat(32) }, { index: 1, etag: '' }]],
  ['过短 ETag', [{ index: 0, etag: 'a'.repeat(32) }, { index: 1, etag: 'abc' }]],
  ['注入字符 ETag', [{ index: 0, etag: 'a'.repeat(32) }, { index: 1, etag: 'x'.repeat(30) + '<>&' }]]
]) {
  const { service, calls } = makeService()
  const id = directSession(service, { ticket: { mode: 'multipart', parts: [{ index: 0 }, { index: 1 }] } })
  let err = null
  try { await service.directComplete(id, parts, admin) } catch (e) { err = e }
  ok(`${label} 被拒绝`, !!err && calls.complete.length === 0, err?.message)
}

console.log('\n[3] 覆盖上传：临时 key + 原子替换')
{
  const { service, calls } = makeService()
  const out = await service.ticket({ path: '/dir', name: 'a.bin', size: 1000, conflict: 'overwrite' }, admin)
  const s = service.sessions.get(out.ticketId)
  ok('票据写到临时 key', /^\/dir\/\.clouddrive-upload-/.test(s.uploadPath), s.uploadPath)
  ok('返回给前端的仍是最终路径', out.path === '/dir/a.bin' && s.targetPath === '/dir/a.bin')
  await service.directComplete(out.ticketId, [], admin)
  ok('成功时先把原文件改名备份', calls.rename[0]?.[0] === '/dir/a.bin' && /^\/dir\/\.clouddrive-backup-/.test(calls.rename[0]?.[1] || ''))
  ok('再把临时对象改名为目标', calls.rename[1]?.[0] === s.uploadPath && calls.rename[1]?.[1] === '/dir/a.bin')
  ok('最后删除备份', calls.remove.some(p => /^\/dir\/\.clouddrive-backup-/.test(p)))
}
{
  const { service, calls } = makeService({ renameFail: true })
  const out = await service.ticket({ path: '/dir', name: 'a.bin', size: 1000, conflict: 'overwrite' }, admin)
  const s = service.sessions.get(out.ticketId)
  let err = null
  try { await service.directComplete(out.ticketId, [], admin) } catch (e) { err = e }
  ok('替换失败时明确报错', !!err)
  ok('失败时恢复原文件', calls.rename.length === 3 && /backup/.test(calls.rename[2][0]) && calls.rename[2][1] === '/dir/a.bin')
  ok('失败时删除临时对象，不删目标', calls.remove.includes(s.uploadPath) && !calls.remove.includes('/dir/a.bin'))
}
{
  const { service, calls } = makeService()
  const id = directSession(service)
  await service.directComplete(id, [], admin)
  ok('新建文件不需要备份/替换步骤', calls.rename.length === 0)
}
{
  const { service, calls } = makeService()
  const id = directSession(service, { uploadPath: '/dir/.clouddrive-upload-temp-a.bin', overwrite: true })
  await service.cancel(id, admin)
  ok('取消覆盖上传时中止的是临时 key', calls.abort.includes('/dir/.clouddrive-upload-temp-a.bin'))
}

console.log('\n[4] 清理并发上限')
{
  let active = 0, max = 0
  const { service } = makeService({
    repo: {
      abortUpload: async () => {
        active++; max = Math.max(max, active)
        await new Promise(r => setTimeout(r, 15))
        active--
      }
    }
  })
  for (let i = 0; i < 30; i++) {
    service.sessions.set(`x${i}`, { direct: true, uploadPath: `/x${i}`, targetPath: `/x${i}`, ticket: {}, owner: '', lastActiveAt: Date.now() - 7 * 3600_000 })
  }
  service.sweep()
  await new Promise(r => setTimeout(r, 250))
  ok('sweep 的 abort 并发不超过 3', max <= 3 && max > 0, `峰值 ${max}`)
  ok('过期会话全部清除', service.sessions.size === 0)
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
