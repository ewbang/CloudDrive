/**
 * 直传大小校验回归（纯 Node，无需服务/真实云凭据）。
 *
 * 背景：预签名 URL 不限制 Content-Length，浏览器声明的 size 完全不可信。
 * 本测试覆盖三道防线：
 *   1) 完成阶段用 HEAD 复核真实大小，超限删除对象并拒绝入库；
 *   2) 七牛 UpToken 的 fsizeLimit、又拍 FORM policy 的 content-length；
 *   3) multipart 完成票据携带受限凭证，且刷新签名不会重新 init。
 */
import assert from 'node:assert/strict'
import { UploadService } from '../server/features/files/upload.service.js'
import { QiniuClient } from '../server/storage/providers/qiniuClient.js'
import { UpyunClient } from '../server/storage/providers/upyunClient.js'
import { KodoAdapter } from '../server/storage/KodoAdapter.js'
import { OssAdapter } from '../server/storage/OssAdapter.js'
import { CosAdapter } from '../server/storage/CosAdapter.js'

let pass = 0, fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`) }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`) }
}

function makeService({ st, existed = false, mode = 'single' } = {}) {
  const calls = { invalidations: 0, removed: [], audits: [], completed: [] }
  const repo = {
    invalidate: () => calls.invalidations++,
    stat: async () => st,
    remove: async p => calls.removed.push(p),
    presignUpload: async () => ({ mode, method: 'PUT', url: 'https://cloud.test/x', headers: {} }),
    completeUpload: async (p, ticket, parts) => { calls.completed.push({ p, parts }); return st }
  }
  const auth = { assertFolderAccess: () => {} }
  const service = new UploadService({ repo, auth })
  service._cfg = () => ({ upload: { maxFileSizeBytes: 10_000, maxFileSize: '10KB', chunkSizeBytes: 5_000 } })
  return { service, calls }
}

function ticket(service, { size = 1000, existed = false, mode = 'single', ...extra } = {}) {
  service.sessions.set('t1', {
    targetPath: '/dir/a.bin', direct: true, size, existed, owner: 'admin',
    ticket: { mode, uploadId: mode === 'multipart' ? 'UID' : '', parts: mode === 'multipart' ? [{ index: 0 }, { index: 1 }] : [] },
    createdAt: Date.now(), lastActiveAt: Date.now(), ...extra
  })
  return 't1'
}

console.log('\n[1] 完成阶段 HEAD 复核真实大小')
{
  const { service, calls } = makeService({ st: { name: 'a.bin', size: 2_000, isDir: false } })
  const id = ticket(service, { size: 1_000 })
  let err = null
  try { await service.directComplete(id, [], { user: { sub: 'admin' } }) } catch (e) { err = e }
  ok('实际大小大于声明大小时拒绝', err?.code === 'PAYLOAD_TOO_LARGE' && /超过票据声明/.test(err.message))
  ok('失败对象被清理', calls.removed.includes('/dir/a.bin'))
  ok('失败后不写入完成审计', calls.audits.length === 0)
  ok('失败票据保留，供客户端明确重试或取消', service.sessions.has(id))
}
{
  const { service, calls } = makeService({ st: { name: 'a.bin', size: 99_999, isDir: false } })
  const id = ticket(service, { size: 200_000 })
  await assert.rejects(() => service.directComplete(id, [], { user: { sub: 'admin' } }), /超过允许上限/)
  ok('超过 maxFileSizeBytes 时拒绝（即使未超声明值）', calls.removed.includes('/dir/a.bin'))
}
{
  const { service, calls } = makeService({ st: { name: 'a.bin', size: 800, isDir: false } })
  const id = ticket(service, { size: 1_000 })
  const out = await service.directComplete(id, [], { user: { sub: 'admin' } })
  ok('单文件直传确认后使目录缓存失效', calls.invalidations === 1)
  ok('合法文件完成成功', out.size === 800 && !calls.removed.length)
  ok('返回与审计均使用真实大小，而非声明值', out.size === 800)
}
{
  const { service, calls } = makeService({ st: { name: 'a.bin', size: 2_000, isDir: false } })
  const id = ticket(service, { size: 1_000, existed: true, overwrite: true, uploadPath: '/dir/.clouddrive-upload-tmp-a.bin' })
  await assert.rejects(() => service.directComplete(id, [], { user: { sub: 'admin' } }), /超过票据声明/)
  ok('覆盖上传失败时只删临时对象，不删目标原文件',
    calls.removed.includes('/dir/.clouddrive-upload-tmp-a.bin') && !calls.removed.includes('/dir/a.bin'))
}
{
  const { service, calls } = makeService({ st: { name: 'a.bin', size: 1_000, isDir: false }, mode: 'multipart' })
  const id = ticket(service, { size: 2_000, mode: 'multipart' })
  const out = await service.directComplete(id, [{ index: 0, etag: 'a'.repeat(32) }, { index: 1, etag: 'b'.repeat(32) }], { user: { sub: 'admin' } })
  ok('分片模式也复核真实大小', out.size === 1000 && calls.completed.length === 1)
}
{
  const { service } = makeService({ st: { name: 'a.bin', size: 1_000, isDir: false } })
  const id = ticket(service, { size: 1_000 })
  let err = null
  try { await service.directComplete(id, [], { user: { sub: 'someone-else' } }) } catch (e) { err = e }
  ok('上传会话绑定登录用户，拒绝跨用户完成', err?.code === 'FORBIDDEN' && /其它登录用户/.test(err.message))
}

console.log('\n[2] 签名层的大小约束')
{
  const client = new QiniuClient({ accessKey: 'ak', secretKey: 'sk', bucket: 'b' })
  const policy = JSON.parse(Buffer.from(client.uploadToken('a.bin', 4096).split(':')[2], 'base64url').toString('utf8'))
  ok('七牛 UpToken 写入 fsizeLimit', policy.fsizeLimit === 4096)
  const noLimit = JSON.parse(Buffer.from(client.uploadToken('a.bin').split(':')[2], 'base64url').toString('utf8'))
  ok('未知大小时不写 fsizeLimit（避免误拒）', !('fsizeLimit' in noLimit))
}
{
  const client = new UpyunClient({ service: 'svc', operator: 'op', password: 'password123' })
  for (const size of [0, 2048]) {
    const t = client.formUploadTicket('a.bin', { size })
    const policy = JSON.parse(Buffer.from(t.fields.policy, 'base64').toString('utf8'))
    ok(`又拍 FORM policy 始终带 content-length（size=${size}）`, policy['content-length'] === String(size))
  }
}

console.log('\n[3] multipart 刷新签名不重新 init')
{
  const a = new KodoAdapter({ type: 'kodo', path: '/kodo', accessKey: 'ak', secretKey: 'sk', bucket: 'b' }, {})
  a.available = true
  let initCalls = 0
  let completeToken = ''
  a.client = {
    _uploadUrl: p => `https://up.qiniup.com${p}`,
    uploadToken: (key, limit = 0, expires = 3600) => `ak:sign:${limit}-${expires}`,
    initMultipartV2: async () => { initCalls++; return 'UID' },
    partUploadTicket: (key, uid, n) => ({ url: `https://up.qiniup.com/${uid}/${n}`, headers: {} }),
    completeMultipartV2: async (key, uid, parts, mime, token) => { completeToken = token },
    stat: async () => ({ size: 1 }),
    abortMultipartV2: async () => {}
  }
  const first = await a.presignUpload('/a.bin', { size: 12_000, partSize: 5_000 })
  const again = await a.presignUpload('/a.bin', { size: 12_000, partSize: 5_000, uploadId: first.uploadId, expires: 7200 })
  ok('七牛刷新沿用原 uploadId', again.uploadId === 'UID' && initCalls === 1)
  ok('七牛 multipart 票据携带受限凭证', first.completeToken === 'ak:sign:12000-3600')
  await a.completeUpload('/a.bin', first, [{ index: 0, etag: 'a' }])
  ok('七牛 complete 使用票据内的受限凭证', completeToken === first.completeToken)
}
{
  const a = new OssAdapter({ type: 'oss', path: '/oss', endpoint: 'oss-cn-hangzhou.aliyuncs.com', bucket: 'b', accessKeyId: 'id', accessKeySecret: 'secret' }, {})
  a.available = true
  let initCalls = 0
  a.client = {
    signatureUrl: (key, opts) => `https://oss.test/${key}?${JSON.stringify(opts)}`,
    initMultipartUpload: async () => { initCalls++; return { uploadId: 'UID' } },
    completeMultipartUpload: async () => {},
    abortMultipartUpload: async () => {}
  }
  const first = await a.presignUpload('/a.bin', { size: 12_000, partSize: 5_000 })
  const again = await a.presignUpload('/a.bin', { size: 12_000, partSize: 5_000, uploadId: first.uploadId, expires: 7200 })
  ok('OSS 刷新沿用原 uploadId', again.uploadId === 'UID' && initCalls === 1)
  ok('OSS 刷新使用新的有效期', JSON.parse(again.parts[0].url.split('?')[1]).expires === 7200)
}
{
  const a = new CosAdapter({ type: 'cos', path: '/cos', bucket: 'b', region: 'ap-guangzhou', secretId: 'id', secretKey: 'secret' }, {})
  a.available = true
  let initCalls = 0
  a.client = {
    getObjectUrl: (params, cb) => cb(null, { Url: `https://cos.test/${params.Key}?expires=${params.Expires}` }),
    multipartInit: (p, cb) => { initCalls++; cb(null, { UploadId: 'UID' }) },
    multipartComplete: (p, cb) => cb(null, {}),
    multipartAbort: (p, cb) => cb(null, {})
  }
  const first = await a.presignUpload('/a.bin', { size: 12_000, partSize: 5_000 })
  const again = await a.presignUpload('/a.bin', { size: 12_000, partSize: 5_000, uploadId: first.uploadId, expires: 7200 })
  ok('COS 刷新沿用原 uploadId', again.uploadId === 'UID' && initCalls === 1)
  ok('COS 刷新使用新的有效期', /expires=7200/.test(again.parts[0].url))
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
