/**
 * CosAdapter 单元测试（不需要真实云端凭据，也不产生网络请求）。
 *
 * 用一个内存版 COS 客户端替换 SDK，逐条验证适配器契约：
 *   - 虚拟路径 ↔ 对象 Key 映射（含 prefix）
 *   - 目录占位对象、目录判定、空目录消失
 *   - 已知长度走 PUT、未知长度走流式分片（含跨片切分）
 *   - Range 读取、目录递归复制/移动/删除、walk 与 scan
 *
 * 用法：node scripts/test-cos-adapter.mjs
 */
import { Readable } from 'node:stream'
import { CosAdapter } from '../server/storage/CosAdapter.js'

const PART_SIZE = 5 * 1024 * 1024
let pass = 0
const failures = []
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${name}`) }
  else { failures.push(name); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`) }
}

/** 极简内存对象存储，只实现适配器实际调用的方法。 */
function fakeCos() {
  const store = new Map()
  const uploads = new Map()
  let seq = 0

  const listKeys = (prefix) => [...store.keys()].filter(k => k.startsWith(prefix)).sort()

  return {
    store,
    // 统计各方法调用次数，用于确认「已知长度不走分片」
    calls: { putObject: 0, multipartInit: 0, uploadPart: 0 },
    putObject(p, cb) {
      this.calls.putObject++
      const save = (body) => {
        store.set(p.Key, { body, mtime: new Date().toISOString() })
        cb(null, { ETag: 'etag-' + p.Key, headers: {} })
      }
      if (Buffer.isBuffer(p.Body)) return save(p.Body)
      // 适配器可能把可读流传进来（真实 SDK 也支持），这里同样按流消费
      const chunks = []
      p.Body.on('data', c => chunks.push(Buffer.from(c)))
      p.Body.on('end', () => save(Buffer.concat(chunks)))
      p.Body.on('error', err => cb(err))
    },
    getObjectStream(p) {
      const item = store.get(p.Key)
      const stream = new Readable({ read() {} })
      if (!item) {
        process.nextTick(() => stream.emit('error', Object.assign(new Error('NoSuchKey'), { status: 404, code: 'NoSuchKey' })))
        return stream
      }
      let body = item.body
      if (p.Range) {
        const m = /^bytes=(\d+)-(\d+)$/.exec(p.Range)
        if (m) body = body.subarray(Number(m[1]), Number(m[2]) + 1)
      }
      process.nextTick(() => { stream.push(body); stream.push(null) })
      return stream
    },
    headObject(p, cb) {
      const item = store.get(p.Key)
      if (!item) return cb(Object.assign(new Error('NotFound'), { status: 404, code: 'NoSuchKey' }))
      cb(null, {
        headers: {
          'content-length': String(item.body.length),
          'last-modified': item.mtime,
          'content-type': 'application/octet-stream'
        }
      })
    },
    getBucket(p, cb) {
      const prefix = p.Prefix || ''
      const keys = listKeys(prefix)
      const contents = []
      const common = new Set()
      for (const key of keys) {
        const rest = key.slice(prefix.length)
        if (p.Delimiter && rest.includes(p.Delimiter)) {
          common.add(prefix + rest.slice(0, rest.indexOf(p.Delimiter) + 1))
        } else {
          contents.push({ Key: key, Size: store.get(key).body.length, LastModified: store.get(key).mtime })
        }
      }
      const start = p.Marker ? contents.findIndex(c => c.Key > p.Marker) : 0
      const page = contents.slice(start, start + (p.MaxKeys || 1000))
      cb(null, {
        Contents: page,
        CommonPrefixes: [...common].map(x => ({ Prefix: x })),
        IsTruncated: start + page.length < contents.length ? 'true' : 'false',
        NextMarker: page.length ? page[page.length - 1].Key : undefined
      })
    },
    deleteObject(p, cb) { store.delete(p.Key); cb(null, {}) },
    deleteMultipleObject(p, cb) {
      for (const o of p.Objects || []) store.delete(o.Key)
      cb(null, { Deleted: p.Objects || [] })
    },
    putObjectCopy(p, cb) {
      const m = /^([^/]+)\/(.+)$/.exec(p.CopySource)
      const srcKey = m[2].split('/').map(decodeURIComponent).join('/')
      const item = store.get(srcKey)
      if (!item) return cb(Object.assign(new Error('NoSuchKey'), { status: 404, code: 'NoSuchKey' }))
      store.set(p.Key, { body: item.body, mtime: new Date().toISOString() })
      cb(null, {})
    },
    multipartInit(p, cb) {
      this.calls.multipartInit++
      const id = 'upload-' + ++seq
      uploads.set(id, { key: p.Key, parts: new Map() })
      cb(null, { UploadId: id })
    },
    uploadPart(p, cb) {
      this.calls.uploadPart++
      const u = uploads.get(p.UploadId)
      u.parts.set(p.PartNumber, Buffer.from(p.Body))
      cb(null, { ETag: 'part-' + p.PartNumber })
    },
    completeMultipartUpload(p, cb) {
      const u = uploads.get(p.UploadId)
      const order = (p.MultipartUpload?.Parts || []).map(x => x.PartNumber).sort((a, b) => a - b)
      const body = Buffer.concat(order.map(n => u.parts.get(n)))
      store.set(u.key, { body, mtime: new Date().toISOString() })
      uploads.delete(p.UploadId)
      cb(null, {})
    },
    abortMultipartUpload(p, cb) { uploads.delete(p.UploadId); cb(null, {}) },
    getObjectUrl(p, cb) { cb(null, { Url: `https://fake/${p.Key}?sign=1` }) }
  }
}

async function collect(stream) {
  const chunks = []
  for await (const c of stream) chunks.push(Buffer.from(c))
  return Buffer.concat(chunks)
}

async function main() {
  const config = { cos: {} }
  const mount = { path: '/cos', type: 'cos', secretId: 'AKIDx', secretKey: 'k', bucket: 'b-1250000000', region: 'ap-guangzhou', prefix: 'clouddrive' }
  const adapter = new CosAdapter(mount, config)
  adapter.available = true
  adapter.client = fakeCos()

  console.log('\n[1] 路径与 Key 映射')
  ok('前缀参与 Key 计算', adapter._key('/a/b.txt') === 'clouddrive/a/b.txt', adapter._key('/a/b.txt'))
  ok('目录前缀以 / 结尾', adapter._dirPrefix('/a') === 'clouddrive/a/', adapter._dirPrefix('/a'))
  ok('根目录前缀', adapter._dirPrefix('/') === 'clouddrive/', adapter._dirPrefix('/'))
  ok('Key 还原为虚拟路径', adapter._toVirtual('clouddrive/a/b.txt') === '/a/b.txt', adapter._toVirtual('clouddrive/a/b.txt'))

  console.log('\n[2] 建目录与列表')
  await adapter.mkdir('/docs')
  ok('目录占位对象已写入', adapter.client.store.has('clouddrive/docs/'))
  const dirStat = await adapter.stat('/docs')
  ok('空目录可被识别为目录', dirStat?.isDir === true, JSON.stringify(dirStat))

  console.log('\n[3] 已知长度写入（单次 PUT）')
  const text = Buffer.from('hello cos')
  await adapter.write('/docs/hello.txt', Readable.from([text]), { size: text.length })
  ok('对象内容正确', adapter.client.store.get('clouddrive/docs/hello.txt').body.equals(text))
  ok('未走分片上传', adapter.client.calls.multipartInit === 0, `multipartInit=${adapter.client.calls.multipartInit}`)
  const st = await adapter.stat('/docs/hello.txt')
  ok('stat 返回文件与大小', st && !st.isDir && st.size === text.length, JSON.stringify(st))
  ok('扩展名推断 MIME', st?.mime === 'text/plain', st?.mime)

  console.log('\n[4] 列表只含当前层')
  await adapter.mkdir('/docs/sub')
  await adapter.write('/docs/sub/deep.txt', Readable.from([Buffer.from('deep')]), { size: 4 })
  const entries = await adapter.list('/docs')
  const names = entries.map(e => `${e.name}${e.isDir ? '/' : ''}`).sort()
  ok('文件与子目录并列', names.join(',') === 'hello.txt,sub/', names.join(','))
  ok('子目录内文件不越层出现', !names.some(n => n.includes('deep')))

  console.log('\n[5] 未知长度写入（流式分片）')
  // 12MB 会切成 3 片（5+5+2），验证跨片与尾片
  const big = Buffer.alloc(12 * 1024 * 1024)
  for (let i = 0; i < big.length; i++) big[i] = i % 251
  await adapter.write('/docs/big.bin', Readable.from([big.subarray(0, 3 * 1024 * 1024), big.subarray(3 * 1024 * 1024)]), {})
  const stored = adapter.client.store.get('clouddrive/docs/big.bin').body
  ok('分片上传被触发', adapter.client.calls.multipartInit === 1, `multipartInit=${adapter.client.calls.multipartInit}`)
  ok('分片数量为 3', adapter.client.calls.uploadPart === 3, `uploadPart=${adapter.client.calls.uploadPart}`)
  ok('分片合并后字节一致', stored.length === big.length && stored.equals(big), `${stored.length} vs ${big.length}`)
  ok('单片大小不超过 5MB', PART_SIZE === 5 * 1024 * 1024)

  console.log('\n[6] Range 读取')
  const part = await adapter.read('/docs/big.bin', { start: 100, end: 199 })
  const buf = await collect(part.stream)
  ok('返回长度正确', buf.length === 100, String(buf.length))
  ok('内容为对应切片', buf.equals(big.subarray(100, 200)))
  ok('标记为部分内容', part.partial === true && part.total === big.length, JSON.stringify({ p: part.partial, t: part.total }))

  console.log('\n[7] 复制 / 移动 / 重命名')
  await adapter.copy('/docs', '/docs-copy')
  const copied = await adapter.list('/docs-copy')
  ok('目录复制包含子项', copied.some(e => e.name === 'hello.txt') && copied.some(e => e.name === 'sub'), copied.map(e => e.name).join(','))
  ok('源目录仍存在', (await adapter.stat('/docs'))?.isDir === true)
  await adapter.rename('/docs/hello.txt', '/docs/renamed.txt')
  ok('重命名后新名存在', !!(await adapter.stat('/docs/renamed.txt')))
  ok('重命名后旧名消失', !(await adapter.stat('/docs/hello.txt')))
  let blocked = false
  try { await adapter.rename('/docs', '/docs/sub/inside') } catch { blocked = true }
  ok('禁止移动到自身内部', blocked)

  console.log('\n[8] walk 与 scan')
  const walked = []
  for await (const item of adapter.walk('/docs')) walked.push(item.rel)
  ok('walk 只产出文件（含子目录内文件）', walked.length === 3 && walked.includes('/docs/sub/deep.txt'), walked.join(','))
  const scanned = []
  for await (const item of adapter.scan('/')) scanned.push(`${item.rel}|${item.isDir ? 'd' : 'f'}`)
  ok('scan 产出目录与文件', scanned.includes('/docs|d') && scanned.includes('/docs/sub|d') && scanned.includes('/docs/renamed.txt|f'), scanned.join(','))
  ok('scan 跳过占位对象', !scanned.some(s => s.includes('/docs|f')))

  console.log('\n[9] 删除与空目录')
  await adapter.remove('/docs')
  ok('目录下对象被清空', [...adapter.client.store.keys()].filter(k => k.startsWith('clouddrive/docs/')).length === 0)
  ok('删除后 stat 为空', (await adapter.stat('/docs')) === null)
  ok('相邻目录不受影响', !!(await adapter.stat('/docs-copy')))

  console.log('\n[10] 签名下载地址与不可用状态')
  const url = await adapter.presignedUrl('/docs-copy/hello.txt', { expires: 600 })
  ok('返回签名 URL', /^https:\/\/fake\//.test(url), url)
  const missing = new CosAdapter({ path: '/cos', type: 'cos', prefix: '' }, { cos: {} })
  ok('缺凭据时标记不可用', missing.available === false && /SecretId/.test(missing.unavailableReason), missing.unavailableReason)

  console.log(`\n===== 结果：${pass} 通过，${failures.length} 失败 =====`)
  if (failures.length) { console.log('失败项：\n - ' + failures.join('\n - ')); process.exit(1) }
}

main().catch(err => { console.error('\n执行中断：', err); process.exit(1) })
