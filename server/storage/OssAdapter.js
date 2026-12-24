import { Readable } from 'node:stream'
import { StorageAdapter, makeEntry } from './StorageAdapter.js'
import { mimeOf } from '../utils/helpers.js'
import { StorageUnavailableError, NotFoundError, ConflictError, BadRequestError } from '../core/errors.js'
import { logger } from '../core/logger.js'
import { sliceStream } from './LocalAdapter.js'
import { buildCdnTarget, hostOnly } from './providers/cdnUrl.js'
import { forceHttpsUrl } from '../utils/browserHttps.js'

/**
 * ali-oss 6.x 的 head() / getObjectMeta() 返回 { status, res, meta }，
 * 响应头在 res.headers（不同版本/封装层级位置不一），顶层没有 headers 字段。
 * 统一提取为小写键对象，避免读不到 content-length 而把文件当成 0 字节。
 */
function headersOf(result) {
  const out = {}
  for (const src of [result?.headers, result?.res?.headers, result?.res?.res?.headers]) {
    if (!src || typeof src !== 'object') continue
    for (const [k, v] of Object.entries(src)) {
      const key = k.toLowerCase()
      if (out[key] === undefined && v !== undefined) out[key] = Array.isArray(v) ? v[0] : v
    }
  }
  return out
}

/** 目录复制/删除的并发上限：兼顾吞吐与 OSS 端限流。 */
const COPY_CONCURRENCY = 8

/** 有限并发遍历；任一任务失败即停止派发，已启动的任务跑完后统一抛出首个错误。 */
async function mapLimit(items, limit, worker) {
  let cursor = 0
  let failed = null
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed) {
      const index = cursor++
      if (index >= items.length) return
      try { await worker(items[index], index) } catch (err) { failed = failed || err; return }
    }
  })
  await Promise.all(workers)
  if (failed) throw failed
}

/**
 * 阿里云 OSS 适配器。凭据仅来自后端环境变量 / config.yaml，绝不下发前端。
 * SDK 为可选依赖：未安装或未配置凭据时挂载标记为不可用，其余挂载仍可正常工作。
 * 大文件分片续传由上层分块上传会话完成，最终以流式 putStream 写入，避免内存溢出。
 */
export class OssAdapter extends StorageAdapter {
  constructor(mount, config) {
    super(mount, config)
    this.prefix = String(mount.prefix || '').replace(/^\/+|\/+$/g, '')
    this.creds = {
      region: mount.region || config.oss?.region || '',
      accessKeyId: mount.accessKeyId || '',
      accessKeySecret: mount.accessKeySecret || '',
      securityToken: mount.securityToken || '',
      bucket: mount.bucket || '',
      endpoint: mount.endpoint || '',
      domain: mount.domain || config.oss?.domain || '',
      secure: mount.secure !== false
    }
    const missing = ['accessKeyId', 'accessKeySecret', 'bucket', 'endpoint'].filter(k => !this.creds[k])
    if (missing.length) {
      this.available = false
      this.unavailableReason = `OSS 凭据缺失: ${missing.join(', ')}`
    }
    this.client = null
  }

  async init() {
    if (!this.available) { logger.warn('OSS 挂载已跳过', { mount: this.mount.path, reason: this.unavailableReason }); return this }
    try {
      const mod = await import('ali-oss')
      const OSS = mod.default || mod
      const options = { ...this.creds, timeout: '120s' }
      delete options.domain
      // 自定义域名（CNAME）：endpoint 换成域名，并让 SDK 不再把 bucket 拼到 host 前面。
      // 预签名 URL 由同一个 client 生成，因此直链也会自动使用这个域名。
      if (this.creds.domain) {
        options.endpoint = this.creds.domain
        options.cname = true
      }
      // 阿里云 SDK 的 STS 临时凭据字段名为 stsToken
      if (options.securityToken) options.stsToken = options.securityToken
      delete options.securityToken
      this.client = new OSS(options)
      logger.info('OSS 挂载就绪', {
        mount: this.mount.path, bucket: this.creds.bucket,
        domain: this.creds.domain || '(默认)'
      })
    } catch (err) {
      this.available = false
      this.unavailableReason = `ali-oss SDK 不可用: ${err.message}`
      logger.warn('OSS 挂载不可用', { mount: this.mount.path, reason: this.unavailableReason })
    }
    return this
  }

  _ensure() {
    if (!this.available || !this.client) throw new StorageUnavailableError(`存储后端 ${this.mount.path} 不可用（${this.unavailableReason}）`)
    return this.client
  }

  _key(rel) {
    const clean = String(rel || '/').replace(/^\/+/, '')
    const p = this.prefix ? this.prefix + '/' : ''
    return p + clean
  }

  _dirPrefix(rel) {
    const clean = String(rel || '/').replace(/^\/+|\/+$/g, '')
    const p = this.prefix ? this.prefix + '/' : ''
    return clean ? `${p}${clean}/` : p
  }

  _toVirtual(key) {
    let k = key
    if (this.prefix && k.startsWith(this.prefix + '/')) k = k.slice(this.prefix.length + 1)
    return '/' + k.replace(/^\/+/, '')
  }

  async _listAll(prefix) {
    const client = this._ensure()
    const keys = []
    let token = null
    do {
      const query = { prefix, 'max-keys': 1000 }
      if (token) query['continuation-token'] = token
      const res = await client.listV2(query, { timeout: 60000 })
      for (const o of res.objects || []) keys.push({ name: o.name, size: Number(o.size), mtime: o.lastModified })
      token = res.isTruncated ? res.nextContinuationToken : null
    } while (token)
    return keys
  }

  async list(rel) {
    const client = this._ensure()
    const dirPrefix = this._dirPrefix(rel)
    const entries = []
    let token = null
    do {
      const query = { prefix: dirPrefix, delimiter: '/', 'max-keys': 1000 }
      if (token) query['continuation-token'] = token
      const res = await client.listV2(query, { timeout: 60000 })
      for (const p of res.prefixes || []) {
        const name = p.slice(dirPrefix.length).replace(/\/$/, '')
        if (!name) continue
        entries.push(makeEntry({ name, rel: dirPrefix + name + '/', isDir: true, mime: 'application/x-directory' }))
      }
      for (const o of res.objects || []) {
        if (!o.name || o.name === dirPrefix) continue
        const name = o.name.slice(dirPrefix.length)
        if (!name || name.includes('/') || name.endsWith('/')) continue
        entries.push(makeEntry({ name, rel: o.name, isDir: false, size: o.size, mtime: o.lastModified, mime: mimeOf(name) }))
      }
      token = res.isTruncated ? res.nextContinuationToken : null
    } while (token)
    // 统一转换成挂载内虚拟路径
    return entries.map(e => ({ ...e, path: this._toVirtual(e.path) }))
  }

  /**
   * 读取对象元数据。ali-oss 6.x 的 head() 不返回顶层 headers，必须从 res.headers 取；
   * 若仍拿不到 content-length（例如对象开启了 gzip），再用 getObjectMeta() 兜底。
   */
  async _objectMeta(key) {
    const client = this._ensure()
    const h = headersOf(await client.head(key))
    let size = Number(h['content-length'])
    if (!Number.isFinite(size)) {
      try {
        const mh = headersOf(await client.getObjectMeta(key))
        size = Number(mh['content-length'])
      } catch (err) {
        logger.warn('OSS 对象元数据兜底失败', { key, error: err.message })
      }
    }
    const byExt = mimeOf(key)
    let mime = h['content-type'] || byExt
    // OSS 对象常被存为 octet-stream，按扩展名还原，否则前端预览/播放器无法识别类型
    if (/octet-stream|application\/binary/i.test(String(mime))) mime = byExt
    return {
      size: Number.isFinite(size) && size >= 0 ? size : 0,
      mtime: h['last-modified'] || null,
      mime
    }
  }

  async stat(rel) {
    if (rel === '/') return makeEntry({ name: '', rel: '/', isDir: true, mime: 'application/x-directory' })
    this._ensure()
    const name = rel.split('/').filter(Boolean).pop()
    const key = this._key(rel)
    let meta = null
    try {
      meta = await this._objectMeta(key)
    } catch (err) {
      if (err.status !== 404 && err.code !== 'NoSuchKeyError') throw err
    }
    if (meta) return makeEntry({ name, rel, isDir: false, size: meta.size, mtime: meta.mtime, mime: meta.mime })
    const children = await this._listAll(this._dirPrefix(rel))
    if (children.length === 0) return null
    return makeEntry({ name, rel, isDir: true, mime: 'application/x-directory' })
  }

  async read(rel, { start, end } = {}) {
    const client = this._ensure()
    const st = await this.stat(rel)
    if (!st) throw new NotFoundError('文件不存在')
    if (st.isDir) throw new BadRequestError('目录不能作为文件读取')
    const total = st.size
    const hasRange = Number.isInteger(start) && start >= 0
    const from = hasRange ? Math.min(start, Math.max(0, total - 1)) : 0
    const to = hasRange && Number.isInteger(end) ? Math.min(end, total - 1) : total - 1
    const key = this._key(rel)
    let stream
    let partial = false
    try {
      if (hasRange) {
        const res = await client.getStream(key, { headers: { Range: `bytes=${from}-${to}` } })
        stream = res.stream || res
        partial = true
      } else {
        const res = await client.getStream(key)
        stream = res.stream || res
      }
    } catch (err) {
      if (!hasRange) throw err
      // SDK 不支持 Range 时退化为全量流 + 字节裁剪（仍可拖拽播放，只是首字节多传一点）
      const res = await client.getStream(key)
      stream = sliceStream(res.stream || res, from, to)
      partial = true
    }
    return { stream: stream instanceof Readable ? stream : Readable.from(stream), size: to - from + 1, total, mime: st.mime, partial, start: from, end: to }
  }

  async readText(rel, maxBytes = 5 * 1024 * 1024) {
    const st = await this.stat(rel)
    if (!st || st.isDir) throw new NotFoundError('文件不存在')
    const { stream } = await this.read(rel)
    const chunks = []
    let len = 0
    for await (const c of stream) {
      const buf = Buffer.from(c)
      const remain = maxBytes - len
      if (remain <= 0) break
      chunks.push(buf.subarray(0, remain)); len += Math.min(buf.length, remain)
    }
    const buf = Buffer.concat(chunks)
    const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(buf)
    let text = utf8, encoding = 'utf-8'
    if ((utf8.match(/\uFFFD/g) || []).length > 0) {
      try {
        const gbk = new TextDecoder('gbk').decode(buf)
        if ((gbk.match(/\uFFFD/g) || []).length < (utf8.match(/\uFFFD/g) || []).length) { text = gbk; encoding = 'gbk' }
      } catch { /* keep utf-8 */ }
    }
    return { text, truncated: st.size > maxBytes, size: st.size, encoding }
  }

  async write(rel, stream, { overwrite = false } = {}) {
    const client = this._ensure()
    if (!overwrite) {
      const exists = await this.stat(rel)
      if (exists) throw new ConflictError('同名文件已存在')
    }
    const key = this._key(rel)
    await client.putStream(key, stream, { timeout: 600000 })
    return this.stat(rel)
  }

  async writeBuffer(rel, buffer, { overwrite = false } = {}) {
    return this.write(rel, Readable.from([buffer]), { overwrite })
  }

  async mkdir(rel) {
    const client = this._ensure()
    const st = await this.stat(rel)
    if (st) throw new ConflictError('同名文件夹已存在')
    const key = this._dirPrefix(rel)
    await client.put(key, Buffer.alloc(0))
    return this.stat(rel)
  }

  async mkdirp(rel) { return rel === '/' || rel === '' ? null : this.mkdir(rel).catch(e => e instanceof ConflictError ? null : Promise.reject(e)) }

  async remove(rel) {
    const client = this._ensure()
    const st = await this.stat(rel)
    if (!st) throw new NotFoundError('文件或目录不存在')
    const keys = st.isDir ? (await this._listAll(this._dirPrefix(rel))).map(o => o.name) : [this._key(rel)]
    await this._deleteKeys(client, keys)
  }

  async _deleteKeys(client, keys) {
    for (let i = 0; i < keys.length; i += 1000) {
      await client.deleteMulti(keys.slice(i, i + 1000), { quiet: true })
    }
  }

  async _transfer(src, dst, { keepSource }) {
    const client = this._ensure()
    const st = await this.stat(src)
    if (!st) throw new NotFoundError('源文件或目录不存在')
    if (await this.stat(dst)) throw new ConflictError('目标位置已存在同名文件')
    if (dst.startsWith(src + '/')) throw new BadRequestError('不能把目录移动到其自身内部')
    const pairs = []
    if (st.isDir) {
      const objects = await this._listAll(this._dirPrefix(src))
      for (const o of objects) {
        const suffix = o.name.slice(this._dirPrefix(src).length)
        pairs.push([o.name, this._dirPrefix(dst) + suffix])
      }
    } else pairs.push([this._key(src), this._key(dst)])
    // 目录复制/移动改为有限并发：串行 await 时 1000 个对象要等上千次往返。
    // 任一对象失败则停止后续复制，并回滚已写入的目标对象，避免留下“半个目录”。
    const copied = []
    try {
      await mapLimit(pairs, COPY_CONCURRENCY, async ([from, to]) => {
        await client.copy(to, from)
        copied.push(to)
      })
    } catch (err) {
      if (copied.length) {
        logger.warn('OSS 批量复制中断，回滚已复制对象', { copied: copied.length, error: err.message })
        await this._deleteKeys(client, copied).catch(() => {})
      }
      throw err
    }
    if (!keepSource) await this._deleteKeys(client, pairs.map(([from]) => from))
    return this.stat(dst)
  }

  async rename(src, dst) { return this._transfer(src, dst, { keepSource: false }) }
  async copy(src, dst) { return this._transfer(src, dst, { keepSource: true }) }

  async *walk(rel) {
    const st = await this.stat(rel)
    if (!st) throw new NotFoundError('文件或目录不存在')
    if (!st.isDir) { yield { rel, isDir: false, size: st.size }; return }
    const objects = await this._listAll(this._dirPrefix(rel))
    for (const o of objects) {
      if (o.name.endsWith('/')) continue
      yield { rel: this._toVirtual(o.name), isDir: false, size: o.size }
    }
  }

  /**
   * 全量扫描：listV2 不带 delimiter 一次拉全桶对象，再从对象 key 前缀反推目录。
   * 相比逐目录 list，请求数从「目录数」降到「对象数 / 1000」，这是全局搜索在 OSS 上可用的前提。
   */
  async *scan(rel = '/') {
    const objects = await this._listAll(this._dirPrefix(rel))
    const baseDepth = rel === '/' ? 0 : rel.replace(/^\/+|\/+$/g, '').split('/').length
    const seen = new Set()
    for (const o of objects) {
      const vrel = this._toVirtual(o.name)
      const isPlaceholder = o.name.endsWith('/')
      const parts = vrel.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
      const dirCount = isPlaceholder ? parts.length : parts.length - 1
      for (let i = baseDepth + 1; i <= dirCount; i++) {
        const dirRel = '/' + parts.slice(0, i).join('/')
        if (seen.has(dirRel)) continue
        seen.add(dirRel)
        yield { rel: dirRel, isDir: true, size: 0, mtime: null }
      }
      if (isPlaceholder) continue
      yield { rel: vrel, isDir: false, size: Number(o.size) || 0, mtime: o.mtime || null }
    }
  }

  /** CDN 直链：填了自定义域名就用它，否则用 <Bucket>.<Endpoint> 这个默认外网域名。 */
  cdnTarget(rel) {
    const endpoint = hostOnly(this.creds.endpoint)
    const fallback = endpoint.startsWith(this.creds.bucket + '.')
      ? endpoint
      : `${this.creds.bucket}.${endpoint}`
    return buildCdnTarget({
      host: this.creds.domain || fallback,
      secure: this.creds.secure,
      key: this._key(rel),
      provider: 'oss'
    })
  }

  async presignedUrl(rel, { expires = 3600, download = false, filename = '' } = {}) {
    const client = this._ensure()
    const options = { expires, method: 'GET' }
    if (download) options.response = { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename || rel.split('/').pop())}` }
    return client.signatureUrl(this._key(rel), options)
  }

  /**
   * 签发浏览器直传票据。ali-oss 的 signatureUrl 会把 options 里的 content-type / x-oss-*
   * 一起放进签名，所以浏览器必须原样发送 headers，否则 OSS 返回 403 SignatureDoesNotMatch。
   *
   * 协议强制升级为 HTTPS：signatureUrl 跟随 client 的 secure 配置，关掉「使用 HTTPS 访问」
   * 后会签出 http 直传地址，被生产 CSP 的 connect-src 拦下（开发模式不带 CSP，所以本地正常）。
   */
  async presignUpload(rel, { size = 0, mime = 'application/octet-stream', partSize = 0, expires = 1800, uploadId = '' } = {}) {
    const client = this._ensure()
    const key = this._key(rel)
    const type = mime || 'application/octet-stream'
    const sign = (extra = {}) => forceHttpsUrl(client.signatureUrl(key, {
      method: 'PUT', expires, 'Content-Type': type, ...extra
    }))
    if (!partSize || size <= partSize) {
      return { mode: 'single', method: 'PUT', url: sign(), headers: { 'Content-Type': type } }
    }
    const uid = uploadId || (await client.initMultipartUpload(key)).uploadId
    const total = Math.ceil(size / partSize)
    const parts = Array.from({ length: total }, (_, i) => ({
      index: i,
      url: sign({ subResource: { uploadId: uid, partNumber: i + 1 } }),
      headers: { 'Content-Type': type },
      size: Math.min(partSize, size - i * partSize)
    }))
    return { mode: 'multipart', method: 'PUT', uploadId: uid, partSize, parts, headers: { 'Content-Type': type } }
  }

  /** 只在收到全部分片 ETag 后调 complete，OSS 才会把对象真正合成可见文件。 */
  async completeUpload(rel, ticket, parts = []) {
    const client = this._ensure()
    if (!ticket?.uploadId) return null
    const sorted = parts.slice().sort((a, b) => a.index - b.index)
      .map(p => ({ number: p.index + 1, etag: p.etag }))
    if (!sorted.length) throw new Error('OSS 分片完成失败：没有已上传分片')
    await client.completeMultipartUpload(this._key(rel), ticket.uploadId, sorted)
    return this.stat(rel)
  }

  async abortUpload(rel, ticket) {
    if (!ticket?.uploadId) return
    try { await this._ensure().abortMultipartUpload(this._key(rel), ticket.uploadId) } catch { /* 清理失败不阻塞 */ }
  }

  async quota() { return null }
}
