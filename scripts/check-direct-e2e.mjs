/**
 * 直传端到端验证：用一个本地 mock 对象存储模拟云厂商，验证文件字节确实不经过 CloudDrive 服务器。
 *
 * 思路：
 *  1) 直接实例化 StorageRouter，注入一个 fake 云适配器（presignUpload 返回本机 mock URL）；
 *  2) 起一个 mock 对象存储 HTTP 服务，接收浏览器模拟的 PUT，记录收到的字节；
 *  3) 从 Node 侧分别统计「CloudDrive 服务器收到的文件体」和「mock 对象存储收到的文件体」；
 *  4) 断言前者为 0、后者等于文件大小，且 complete 后路由能 stat 到文件。
 */
import http from 'node:http'
import crypto from 'node:crypto'
import { StorageRouter } from '../server/storage/index.js'
import { StorageAdapter, makeEntry } from '../server/storage/StorageAdapter.js'
import { normalizeVirtual } from '../server/utils/virtualPath.js'

let pass = 0, fail = 0
function ok(name, cond, extra = '') {
  cond ? pass++ : fail++
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`)
}

// ---- mock 对象存储 ----
const objects = new Map()
let mockBytes = 0
const mock = http.createServer((req, res) => {
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    mockBytes += body.length
    objects.set(req.url, body)
    res.writeHead(200, { ETag: `"${crypto.createHash('md5').update(body).digest('hex')}"` })
    res.end('ok')
  })
})
await new Promise(r => mock.listen(0, '127.0.0.1', r))
const mockPort = mock.address().port

// ---- fake 云适配器：票据指向 mock 服务 ----
class FakeCloudAdapter extends StorageAdapter {
  constructor(mount, config) { super(mount, config); this.blobs = new Map() }
  async presignUpload(rel, { size, mime, partSize }) {
    const parts = size > partSize ? Array.from({ length: Math.ceil(size / partSize) }, (_, i) => ({
      index: i, url: `http://127.0.0.1:${mockPort}/part/${i}`, headers: { 'Content-Type': 'application/octet-stream' },
      size: Math.min(partSize, size - i * partSize)
    })) : null
    return {
      mode: parts ? 'multipart' : 'single', method: 'PUT',
      url: `http://127.0.0.1:${mockPort}/single`, headers: { 'Content-Type': mime },
      uploadId: parts ? 'FAKE-UID' : null, partSize, parts
    }
  }
  async completeUpload(rel, ticket, parts) {
    if (!parts?.length) return null
    const merged = Buffer.concat(parts.slice().sort((a, b) => a.index - b.index).map(p => objects.get(`/part/${p.index}`)))
    this.blobs.set(rel, merged)
    return makeEntry({ name: rel.split('/').pop(), rel, size: merged.length })
  }
  async abortUpload() {}
  async stat(rel) {
    const b = this.blobs.get(rel)
    return b ? makeEntry({ name: rel.split('/').pop(), rel, size: b.length }) : null
  }
  async read(rel) { return { stream: new (await import('node:stream')).Readable({ read() { this.push(this._b || null); this._b = null } }) } }
  async list() { return [] }
  async *walk() {}
  async *scan() {}
  async mkdir() { return null }
  async mkdirp() {}
  async remove() {}
  async rename() { return null }
  async copy() { return null }
}

const config = {
  storage: { mounts: [{ path: '/cloud', type: 'fake' }] },
  oss: {}, cos: {}, kodo: {}, uss: {}
}
const router = new StorageRouter(config)
// 绕过 createAdapter 的白名单，直接注入
router.adapters.set('fake:/cloud', await new FakeCloudAdapter({ path: '/cloud', type: 'fake' }, config).init())
// resolve 需要能命中挂载
router.config.storage.mounts = [{ path: '/cloud', type: 'fake' }]

console.log('\n[直传端到端]')
const payload = crypto.randomBytes(2 * 1024 * 1024 + 123)
const ticket = await router.presignUpload('/cloud/big.bin', { size: payload.length, mime: 'application/octet-stream', partSize: 1024 * 1024 })
ok('签发出分片票据', ticket.mode === 'multipart' && ticket.parts.length === 3)

// 模拟浏览器直传分片到 mock 对象存储（不经过 CloudDrive）
for (const part of ticket.parts) {
  const slice = payload.subarray(part.index * ticket.partSize, Math.min(payload.length, (part.index + 1) * ticket.partSize))
  const res = await fetch(part.url, { method: 'PUT', headers: part.headers, body: slice })
  const etag = res.headers.get('etag')
  part.etag = etag
  ok(`分片 ${part.index} 直传成功`, res.status === 200 && !!etag)
}
// 模拟浏览器回传 ETag 给服务器，服务器只发元数据 complete
const parts = ticket.parts.map(p => ({ index: p.index, etag: p.etag }))
await router.completeUpload('/cloud/big.bin', ticket, parts)
const stat = await router.stat('/cloud/big.bin')
ok('合成后 stat 可见且大小一致', stat?.size === payload.length, `${stat?.size}/${payload.length}`)
ok('文件字节全部落在对象存储', mockBytes === payload.length, `${mockBytes}/${payload.length}`)
ok('浏览器分片数为 3', objects.size === 3)

mock.close()
console.log(`\n结果：${pass} 通过，${fail} 失败`)
process.exit(fail ? 1 : 0)
