import { Readable } from 'node:stream'
import { StorageAdapter, makeEntry } from './StorageAdapter.js'
import { mimeOf } from '../utils/helpers.js'
import { StorageUnavailableError, NotFoundError, ConflictError, BadRequestError } from '../core/errors.js'
import { logger } from '../core/logger.js'
import { sliceStream } from './LocalAdapter.js'
import { buildCdnTarget } from './providers/cdnUrl.js'
import { forceHttpsUrl } from '../utils/browserHttps.js'

/** 目录复制/删除的并发上限：COS 单桶带宽有限，过高反而触发 429。 */
const COPY_CONCURRENCY = 8
/** 分片上传的单片大小。COS 要求除最后一片外不小于 1MB，5MB 是官方推荐值。 */
const PART_SIZE = 5 * 1024 * 1024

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

/** COS SDK 的错误对象层级比 OSS 深一层：真实错误码在 err.error.Code。 */
function normalizeError(err, key) {
  if (!err) return new Error('COS 请求失败')
  const code = err?.error?.Code || err?.code || ''
  const status = Number(err?.statusCode || err?.status || 0)
  const out = new Error(err?.error?.Message || err?.message || code || 'COS 请求失败')
  out.code = code
  out.status = status
  out.key = key
  return out
}

function isNotFound(err) {
  return Number(err?.status) === 404 || /NoSuchKey|NoSuchBucket|NotFound/i.test(String(err?.code || ''))
}

/**
 * 腾讯云 COS 适配器。
 *
 * 与 OssAdapter 保持同一套契约：上层只认 StorageAdapter，不感知厂商差异。
 * 凭据只来自后端环境变量 / SQLite（AES-256-GCM 加密），绝不下发前端；
 * SDK 为可选依赖，未安装或未配置凭据时该挂载标记为不可用，其他挂载不受影响。
 *
 * 大文件写入走「已知长度直接 PUT、未知长度流式分片」两条路径：
 * 分块上传的合并流没有 Content-Length，若强行 putObject 会被 SDK 拒绝，
 * 因此这里边读边切片，内存占用被限制在 PART_SIZE 量级。
 */
export class CosAdapter extends StorageAdapter {
  constructor(mount, config) {
    super(mount, config)
    this.prefix = String(mount.prefix || '').replace(/^\/+|\/+$/g, '')
    this.creds = {
      secretId: mount.secretId || mount.secretID || config.cos?.secretId || '',
      secretKey: mount.secretKey || config.cos?.secretKey || '',
      sessionToken: mount.sessionToken || config.cos?.sessionToken || '',
      bucket: mount.bucket || config.cos?.bucket || '',
      region: mount.region || config.cos?.region || '',
      domain: mount.domain || config.cos?.domain || '',
      secure: mount.secure !== false
    }
    const missing = ['secretId', 'secretKey', 'bucket', 'region'].filter(k => !this.creds[k])
    if (missing.length) {
      this.available = false
      this.unavailableReason = `COS 凭据缺失: ${missing.map(k => ({ secretId: 'SecretId', secretKey: 'SecretKey', bucket: 'Bucket', region: 'Region' }[k])).join(', ')}`
    }
    this.client = null
  }

  async init() {
    if (!this.available) { logger.warn('COS 挂载已跳过', { mount: this.mount.path, reason: this.unavailableReason }); return this }
    try {
      const mod = await import('cos-nodejs-sdk-v5')
      const COS = mod.default || mod
      const options = {
        SecretId: this.creds.secretId,
        SecretKey: this.creds.secretKey,
        Protocol: this.creds.secure ? 'https:' : 'http:',
        Timeout: 120000
      }
      // 自定义域名：SDK 会把 Domain 用于所有 API 请求与 getObjectUrl 生成的预签名直链，
      // 不再拼 {Bucket}.cos.{Region}.myqcloud.com
      if (this.creds.domain) options.Domain = this.creds.domain
      // 临时密钥（STS）字段在 COS 中叫 SecurityToken
      if (this.creds.sessionToken) options.SecurityToken = this.creds.sessionToken
      this.client = new COS(options)
      logger.info('COS 挂载就绪', {
        mount: this.mount.path, bucket: this.creds.bucket, region: this.creds.region,
        domain: this.creds.domain || '(默认)'
      })
    } catch (err) {
      this.available = false
      this.unavailableReason = `cos-nodejs-sdk-v5 SDK 不可用: ${err.message}`
      logger.warn('COS 挂载不可用', { mount: this.mount.path, reason: this.unavailableReason })
    }
    return this
  }

  _ensure() {
    if (!this.available || !this.client) throw new StorageUnavailableError(`存储后端 ${this.mount.path} 不可用（${this.unavailableReason}）`)
    return this.client
  }

  /** 统一调用：补齐 Bucket/Region，并把回调式 SDK 包成 Promise。 */
  _call(method, params = {}) {
    const client = this._ensure()
    const full = { Bucket: this.creds.bucket, Region: this.creds.region, ...params }
    return new Promise((resolve, reject) => {
      client[method](full, (err, data) => (err ? reject(normalizeError(err, full.Key)) : resolve(data)))
    })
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

  /** 拉取某个前缀下的全部对象（不带 delimiter），用于目录删除 / 扫描 / 递归复制。 */
  async _listAll(prefix) {
    const out = []
    let marker
    do {
      const res = await this._call('getBucket', { Prefix: prefix, MaxKeys: 1000, Marker: marker })
      for (const o of res.Contents || []) out.push({ name: o.Key, size: Number(o.Size) || 0, mtime: o.LastModified })
      const truncated = res.IsTruncated === true || res.IsTruncated === 'true'
      marker = truncated ? (res.NextMarker || (out.length ? out[out.length - 1].name : undefined)) : undefined
    } while (marker)
    return out
  }

  async list(rel) {
    const dirPrefix = this._dirPrefix(rel)
    const entries = []
    let marker
    do {
      const res = await this._call('getBucket', {
        Prefix: dirPrefix, Delimiter: '/', MaxKeys: 1000, Marker: marker
      })
      for (const cp of res.CommonPrefixes || []) {
        const full = cp.Prefix || ''
        const name = full.slice(dirPrefix.length).replace(/\/$/, '')
        if (!name || name.includes('/')) continue
        entries.push(makeEntry({ name, rel: dirPrefix + name + '/', isDir: true, mime: 'application/x-directory' }))
      }
      for (const o of res.Contents || []) {
        if (!o.Key || o.Key === dirPrefix) continue
        const name = o.Key.slice(dirPrefix.length)
        if (!name || name.includes('/') || name.endsWith('/')) continue
        entries.push(makeEntry({ name, rel: o.Key, isDir: false, size: o.Size, mtime: o.LastModified, mime: mimeOf(name) }))
      }
      const truncated = res.IsTruncated === true || res.IsTruncated === 'true'
      marker = truncated ? (res.NextMarker || (res.Contents?.length ? res.Contents[res.Contents.length - 1].Key : undefined)) : undefined
    } while (marker)
    return entries.map(e => ({ ...e, path: this._toVirtual(e.path) }))
  }

  /**
   * 对象元数据。COS 的 headObject 在没有权限时返回 403 而不是 404，
   * 因此这里把「403 且无内容」也按不存在处理，避免目录被判成文件。
   */
  async _objectMeta(key) {
    const res = await this._call('headObject', { Key: key })
    const h = res?.headers || {}
    const byExt = mimeOf(key)
    let mime = h['content-type'] || byExt
    if (/octet-stream|application\/binary/i.test(String(mime))) mime = byExt
    return {
      size: Number(h['content-length']) || 0,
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
      if (!isNotFound(err)) throw err
    }
    if (meta) return makeEntry({ name, rel, isDir: false, size: meta.size, mtime: meta.mtime, mime: meta.mime })
    const children = await this._listAll(this._dirPrefix(rel))
    if (children.length === 0) return null
    return makeEntry({ name, rel, isDir: true, mime: 'application/x-directory' })
  }

  async read(rel, { start, end } = {}) {
    this._ensure()
    const st = await this.stat(rel)
    if (!st) throw new NotFoundError('文件不存在')
    if (st.isDir) throw new BadRequestError('目录不能作为文件读取')
    const total = st.size
    const hasRange = Number.isInteger(start) && start >= 0
    const from = hasRange ? Math.min(start, Math.max(0, total - 1)) : 0
    const to = hasRange && Number.isInteger(end) ? Math.min(end, total - 1) : total - 1
    const key = this._key(rel)
    let stream
    try {
      stream = this.client.getObjectStream({
        Bucket: this.creds.bucket,
        Region: this.creds.region,
        Key: key,
        ...(hasRange ? { Range: `bytes=${from}-${to}` } : {})
      })
    } catch (err) {
      if (!hasRange) throw normalizeError(err, key)
      stream = this.client.getObjectStream({ Bucket: this.creds.bucket, Region: this.creds.region, Key: key })
      stream = sliceStream(stream, from, to)
    }
    return {
      stream: stream instanceof Readable ? stream : Readable.from(stream),
      size: to - from + 1,
      total,
      mime: st.mime,
      partial: hasRange,
      start: from,
      end: to
    }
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

  async write(rel, stream, { overwrite = false, size = null } = {}) {
    const client = this._ensure()
    if (!overwrite) {
      const exists = await this.stat(rel)
      if (exists) throw new ConflictError('同名文件已存在')
    }
    const key = this._key(rel)
    await this._putStream(client, key, stream, Number(size) > 0 ? Number(size) : null)
    return this.stat(rel)
  }

  async writeBuffer(rel, buffer, { overwrite = false } = {}) {
    return this.write(rel, Readable.from([buffer]), { overwrite, size: buffer.length })
  }

  /**
   * 已知长度：单次 PUT，最省往返。
   * 未知长度（分块合并流）：multipart 边读边传，内存峰值约等于 PART_SIZE。
   */
  async _putStream(client, key, stream, size) {
    if (size) {
      await this._call('putObject', { Key: key, Body: stream, ContentLength: size })
      return
    }
    const init = await this._call('multipartInit', { Key: key })
    const uploadId = init?.UploadId
    if (!uploadId) throw new Error('COS 分片上传初始化失败：未返回 UploadId')
    const parts = []
    let pending = []
    let pendingBytes = 0
    let partNumber = 1
    const flush = async (buffer) => {
      const res = await this._call('uploadPart', {
        Key: key, UploadId: uploadId, PartNumber: partNumber,
        Body: buffer, ContentLength: buffer.length
      })
      parts.push({ PartNumber: partNumber, ETag: res?.ETag })
      partNumber++
    }
    try {
      for await (const chunk of stream) {
        pending.push(chunk)
        pendingBytes += chunk.length
        if (pendingBytes < PART_SIZE) continue
        const merged = Buffer.concat(pending, pendingBytes)
        let offset = 0
        // 一次读进来的量可能超过单片，切成整片上传，余量留到下一轮
        while (merged.length - offset >= PART_SIZE) {
          await flush(merged.subarray(offset, offset + PART_SIZE))
          offset += PART_SIZE
        }
        const rest = merged.subarray(offset)
        pending = rest.length ? [Buffer.from(rest)] : []
        pendingBytes = rest.length
      }
      if (pendingBytes > 0 || parts.length === 0) {
        await flush(Buffer.concat(pending, pendingBytes))
      }
      await this._call('completeMultipartUpload', {
        Key: key, UploadId: uploadId, MultipartUpload: { Parts: parts }
      })
    } catch (err) {
      await this._call('abortMultipartUpload', { Key: key, UploadId: uploadId }).catch(() => {})
      throw err
    }
  }

  async mkdir(rel) {
    await this._ensure()
    const st = await this.stat(rel)
    if (st) throw new ConflictError('同名文件夹已存在')
    // COS 没有真实目录，用「以 / 结尾的零字节对象」作为占位，空目录才不会被“蒸发”
    await this._call('putObject', { Key: this._dirPrefix(rel), Body: Buffer.alloc(0), ContentLength: 0 })
    return this.stat(rel)
  }

  async mkdirp(rel) {
    if (rel === '/' || rel === '') return null
    return this.mkdir(rel).catch(e => (e instanceof ConflictError ? null : Promise.reject(e)))
  }

  async remove(rel) {
    await this._ensure()
    const st = await this.stat(rel)
    if (!st) throw new NotFoundError('文件或目录不存在')
    const keys = st.isDir ? (await this._listAll(this._dirPrefix(rel))).map(o => o.name) : [this._key(rel)]
    await this._deleteKeys(keys)
  }

  async _deleteKeys(keys) {
    for (let i = 0; i < keys.length; i += 1000) {
      await this._call('deleteMultipleObject', {
        Objects: keys.slice(i, i + 1000).map(k => ({ Key: k }))
      })
    }
  }

  _copySource(key) {
    const host = `${this.creds.bucket}.cos.${this.creds.region}.myqcloud.com`
    const encoded = key.split('/').map(encodeURIComponent).join('/')
    return `${host}/${encoded}`
  }

  async _transfer(src, dst, { keepSource }) {
    await this._ensure()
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
    const copied = []
    try {
      await mapLimit(pairs, COPY_CONCURRENCY, async ([from, to]) => {
        await this._call('putObjectCopy', { Key: to, CopySource: this._copySource(from) })
        copied.push(to)
      })
    } catch (err) {
      if (copied.length) {
        logger.warn('COS 批量复制中断，回滚已复制对象', { copied: copied.length, error: err.message })
        await this._deleteKeys(copied).catch(() => {})
      }
      throw err
    }
    if (!keepSource) await this._deleteKeys(pairs.map(([from]) => from))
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

  /** 全量扫描：一次 list 拉全前缀对象，再从 key 反推目录，请求数为「对象数 / 1000」。 */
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

  /** CDN 直链：自定义域名优先，否则用 <Bucket>.cos.<Region>.myqcloud.com。 */
  cdnTarget(rel) {
    const fallback = `${this.creds.bucket}.cos.${this.creds.region}.myqcloud.com`
    return buildCdnTarget({
      host: this.creds.domain || fallback,
      secure: this.creds.secure,
      key: this._key(rel),
      provider: 'cos'
    })
  }

  async presignedUrl(rel, { expires = 3600, download = false, filename = '' } = {}) {
    const client = this._ensure()
    const params = {
      Bucket: this.creds.bucket,
      Region: this.creds.region,
      Key: this._key(rel),
      Sign: true,
      Expires: expires
    }
    if (download) {
      params.Query = {
        'response-content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename || rel.split('/').pop())}`
      }
    }
    return new Promise((resolve, reject) => {
      client.getObjectUrl(params, (err, data) => {
        if (err) reject(normalizeError(err, params.Key))
        else resolve(data.Url)
      })
    })
  }

  /**
   * getObjectUrl 是回调式 API，Promise 化后供直传票据复用。
   * 返回值统一升级为 HTTPS：SDK 的 Protocol 跟随「使用 HTTPS 访问」开关，关掉后会签出
   * http 直传地址，被生产 CSP 的 connect-src 拦下（开发模式不带 CSP，所以本地正常）。
   */
  _signedPutUrl(params, expires = 1800) {
    return new Promise((resolve, reject) => {
      this._ensure().getObjectUrl({
        Bucket: this.creds.bucket, Region: this.creds.region,
        Method: 'PUT', Sign: true, Expires: expires, ...params
      }, (err, data) => {
        if (err) reject(normalizeError(err, params.Key))
        else resolve(forceHttpsUrl(data.Url))
      })
    })
  }

  async presignUpload(rel, { size = 0, mime = 'application/octet-stream', partSize = 0, expires = 1800, uploadId = '' } = {}) {
    const key = this._key(rel)
    const type = mime || 'application/octet-stream'
    // Headers 参与 COS 签名，浏览器必须发送同样的 Content-Type。
    const common = { Key: key, Headers: { 'Content-Type': type } }
    if (!partSize || size <= partSize) {
      return { mode: 'single', method: 'PUT', url: await this._signedPutUrl(common, expires), headers: { 'Content-Type': type } }
    }
    const uid = uploadId || (await this._call('multipartInit', { Key: key })).UploadId
    const total = Math.ceil(size / partSize)
    const parts = []
    for (let i = 0; i < total; i++) {
      parts.push({
        index: i,
        url: await this._signedPutUrl({ ...common, Query: { partNumber: String(i + 1), uploadId: uid } }, expires),
        headers: { 'Content-Type': type },
        size: Math.min(partSize, size - i * partSize)
      })
    }
    return { mode: 'multipart', method: 'PUT', uploadId: uid, partSize, parts, headers: { 'Content-Type': type } }
  }

  async completeUpload(rel, ticket, parts = []) {
    if (!ticket?.uploadId) return null
    const Parts = parts.slice().sort((a, b) => a.index - b.index)
      .map(p => ({ PartNumber: p.index + 1, ETag: p.etag }))
    if (!Parts.length) throw new Error('COS 分片完成失败：没有已上传分片')
    await this._call('multipartComplete', { Key: this._key(rel), UploadId: ticket.uploadId, Parts })
    return this.stat(rel)
  }

  async abortUpload(rel, ticket) {
    if (!ticket?.uploadId) return
    try { await this._call('multipartAbort', { Key: this._key(rel), UploadId: ticket.uploadId }) } catch { /* 清理失败不阻塞 */ }
  }

  async quota() { return null }
}
