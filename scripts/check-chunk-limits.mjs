/**
 * 本地分片写入上限与会话归属回归（真实临时目录，无需服务）。
 *
 * 覆盖：单片超过 chunkSize / 声明大小立即 413；超限后 .tmp 不残留；
 * complete 前按磁盘实际字节复核；status/chunk/complete/cancel 都做目录权限与用户归属校验。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { UploadService } from '../server/features/files/upload.service.js'

let pass = 0, fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`) }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`) }
}

const admin = { user: { sub: 'admin' } }
const other = { user: { sub: 'other' } }

async function makeService(size = 8_000, chunkSize = 5_000) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'clouddrive-chunk-'))
  const checks = []
  const repo = {
    stat: async () => null,
    mkdirp: async () => {},
    write: async (p, stream) => {
      let n = 0
      for await (const c of stream) n += c.length
      return { size: n }
    },
    remove: async () => {}
  }
  const auth = { assertFolderAccess: (req, p) => checks.push({ req, p }) }
  const service = new UploadService({ repo, auth })
  service._cfg = () => ({
    upload: { maxFileSizeBytes: 20_000, maxFileSize: '20KB', chunkSizeBytes: chunkSize, conflictStrategy: 'rename' },
    abs: { uploads: root }
  })
  return { service, root, checks, repo }
}

console.log('\n[1] 单片大小上限')
{
  const { service, root } = await makeService()
  const init = await service.init({ path: '/', name: 'a.bin', size: 8_000 }, admin)
  ok('按声明大小计算 2 片', init.totalChunks === 2, JSON.stringify(init))
  const s = service.sessions.get(init.uploadId)
  await assert.rejects(
    () => service.chunk(init.uploadId, 0, Readable.from([Buffer.alloc(5_001)]), admin),
    /分片超过 5000 字节上限/
  )
  const files = await fsp.readdir(s.dir)
  ok('超限分片被拒绝', files.length === 0, files.join(','))
}
{
  const { service } = await makeService()
  const init = await service.init({ path: '/', name: 'a.bin', size: 8_000 }, admin)
  const s = service.sessions.get(init.uploadId)
  await assert.rejects(
    () => service.chunk(init.uploadId, 1, Readable.from([Buffer.alloc(4_001)]), admin),
    /分片超过 3000 字节上限/
  )
  ok('最后一片按剩余大小限制（不是 chunkSize）', !s.chunks.has(1))
}
{
  const { service } = await makeService()
  const init = await service.init({ path: '/', name: 'a.bin', size: 8_000 }, admin)
  const r = await service.chunk(init.uploadId, 0, Readable.from([Buffer.alloc(5_000)]), admin)
  ok('合法分片成功', r.uploaded === 1 && service.sessions.get(init.uploadId).chunks.has(0))
  await service.chunk(init.uploadId, 0, Readable.from([Buffer.alloc(1_000)]), admin)
  const size = (await fsp.stat(path.join(service.sessions.get(init.uploadId).dir, '0.part'))).size
  ok('重传同一片覆盖旧文件，不会累加', size === 1_000, String(size))
}
{
  const { service } = await makeService()
  const init = await service.init({ path: '/', name: 'a.bin', size: 8_000 }, admin)
  const stream = Readable.from([Buffer.alloc(6_000)])
  stream.headers = { 'content-length': '6000' }
  let err = null
  try { await service.chunk(init.uploadId, 0, stream, admin) } catch (e) { err = e }
  ok('Content-Length 预检查在读取请求体之前生效', err?.code === 'PAYLOAD_TOO_LARGE')
}

console.log('\n[2] complete 前复核磁盘实际字节')
{
  const { service } = await makeService()
  const init = await service.init({ path: '/', name: 'a.bin', size: 8_000 }, admin)
  const s = service.sessions.get(init.uploadId)
  await fsp.writeFile(path.join(s.dir, '0.part'), Buffer.alloc(5_000))
  await fsp.writeFile(path.join(s.dir, '1.part'), Buffer.alloc(5_000))
  s.chunks.add(0); s.chunks.add(1)
  await assert.rejects(() => service.complete(init.uploadId, admin), /分片总大小超过声明/)
  ok('合并前拒绝超限分片', !service.sessions.has(init.uploadId))
  let gone = false
  try { await fsp.stat(s.dir) } catch (e) { gone = e.code === 'ENOENT' }
  ok('超时临时目录被清理', gone)
}

console.log('\n[3] 归属与目录权限')
for (const op of ['status', 'chunk', 'complete', 'cancel']) {
  const { service, checks } = await makeService()
  const init = await service.init({ path: '/', name: 'a.bin', size: 8_000 }, admin)
  const s = service.sessions.get(init.uploadId)
  if (op === 'complete') {
    await fsp.writeFile(path.join(s.dir, '0.part'), Buffer.alloc(10))
    await fsp.writeFile(path.join(s.dir, '1.part'), Buffer.alloc(10))
    s.chunks.add(0); s.chunks.add(1)
  }
  checks.length = 0
  if (op === 'status') service.status(init.uploadId, admin)
  if (op === 'chunk') await service.chunk(init.uploadId, 0, Readable.from([Buffer.alloc(10)]), admin)
  if (op === 'complete') await service.complete(init.uploadId, admin)
  if (op === 'cancel') await service.cancel(init.uploadId, admin)
  ok(`${op} 检查目录权限`, checks.length > 0)
}
for (const op of ['status', 'chunk', 'complete', 'cancel']) {
  const { service } = await makeService()
  const init = await service.init({ path: '/', name: 'a.bin', size: 8_000 }, admin)
  let err = null
  try {
    if (op === 'status') service.status(init.uploadId, other)
    if (op === 'chunk') await service.chunk(init.uploadId, 0, Readable.from([Buffer.alloc(10)]), other)
    if (op === 'complete') await service.complete(init.uploadId, other)
    if (op === 'cancel') await service.cancel(init.uploadId, other)
  } catch (e) { err = e }
  ok(`跨用户不能 ${op}`, err?.code === 'FORBIDDEN')
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
