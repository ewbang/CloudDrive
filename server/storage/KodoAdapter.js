import { ObjectStorageAdapter } from './providers/ObjectStorageAdapter.js'
import { QiniuClient, QINIU_PART_SIZE } from './providers/qiniuClient.js'
import { sliceStream } from './LocalAdapter.js'
import { mimeOf } from '../utils/helpers.js'
import { StorageUnavailableError } from '../core/errors.js'
import { logger } from '../core/logger.js'
import { buildCdnTarget } from './providers/cdnUrl.js'
import { forceHttpsUrl } from '../utils/browserHttps.js'

/**
 * 七牛云 KODO 适配器。
 *
 * 直接走官方 REST API（管理凭证 v2 + 上传凭证 + mkblk/mkfile），不引入 qiniu SDK：
 * SDK 的 putStream 在缺少 knownLength 时会退回 chunked，而 KODO 要求精确 Content-Length。
 * 这里由适配层保证长度，小对象表单上传、大对象 4MB 分块，内存恒定且无需落临时文件。
 */
/**
 * 从一份归一化凭据构造 KODO 客户端。
 * 设置面板的「测试连接」与正式挂载共用这个工厂，避免「测试通过但读写失败」的域名偏差。
 * 参数形态与 normalizeKodoSettings() 的输出一致，可直接传网页表单值。
 */
export function createKodoClient(creds) {
  return new QiniuClient({
    accessKey: creds.accessKey,
    secretKey: creds.secretKey,
    bucket: creds.bucket,
    domain: creds.domain,
    region: creds.region,
    uploadHost: creds.uploadDomain || undefined,
    rsHost: creds.apiDomain ? creds.apiDomain.replace(/^rsf\./, 'rs.') : undefined,
    rsfHost: creds.apiDomain ? creds.apiDomain.replace(/^rs\./, 'rsf.') : undefined,
    isPrivate: !creds.publicAccess,
    secure: creds.secure
  })
}

export class KodoAdapter extends ObjectStorageAdapter {
  constructor(mount, config) {
    super(mount, config)
    this.creds = {
      accessKey: mount.accessKey || config.kodo?.accessKey || '',
      secretKey: mount.secretKey || config.kodo?.secretKey || '',
      bucket: mount.bucket || config.kodo?.bucket || '',
      domain: mount.domain || config.kodo?.domain || '',
      region: mount.region || config.kodo?.region || '',
      uploadDomain: mount.uploadDomain || config.kodo?.uploadDomain || '',
      apiDomain: mount.apiDomain || config.kodo?.apiDomain || '',
      publicAccess: mount.publicAccess ?? config.kodo?.publicAccess ?? false,
      secure: mount.secure !== false
    }
    const missing = ['accessKey', 'secretKey', 'bucket', 'domain']
      .filter(k => !this.creds[k])
    if (missing.length) {
      this.available = false
      this.unavailableReason = `KODO 配置缺失: ${missing.map(k => ({
        accessKey: 'AccessKey', secretKey: 'SecretKey', bucket: '空间名', domain: '下载域名'
      }[k])).join(', ')}`
    }
    this.client = null
  }

  async init() {
    if (!this.available) { logger.warn('KODO 挂载已跳过', { mount: this.mount.path, reason: this.unavailableReason }); return this }
    try {
      this.client = createKodoClient(this.creds)
      logger.info('KODO 挂载就绪', {
        mount: this.mount.path, bucket: this.creds.bucket,
        domain: this.creds.domain, region: this.creds.region || '(默认)'
      })
    } catch (err) {
      this.available = false
      this.unavailableReason = `KODO 客户端初始化失败: ${err.message}`
      logger.warn('KODO 挂载不可用', { mount: this.mount.path, reason: this.unavailableReason })
    }
    return this
  }

  _ensure() {
    if (!this.available || !this.client) throw new StorageUnavailableError(`存储后端 ${this.mount.path} 不可用（${this.unavailableReason}）`)
    return this.client
  }

  async _listDir(dirPrefix) {
    this._ensure()
    const out = []
    let marker = ''
    let last = null
    do {
      const r = await this.client.list({ prefix: dirPrefix, delimiter: '/', marker })
      for (const p of r.prefixes || []) {
        const name = String(p).slice(dirPrefix.length).replace(/\/$/, '')
        if (!name || name.includes('/')) continue
        out.push({ name, key: p, isDir: true, size: 0, mtime: null, mime: '' })
      }
      for (const o of r.items || []) {
        if (!o.name || o.name === dirPrefix) continue
        const name = o.name.slice(dirPrefix.length)
        if (!name || name.includes('/') || name.endsWith('/')) continue
        out.push({ name, key: o.name, isDir: false, size: o.size, mtime: o.mtime, mime: o.mime })
      }
      if (r.marker && r.marker === last) break
      last = r.marker
      marker = r.marker || ''
    } while (marker)
    return out
  }

  async _listAll(prefix) {
    this._ensure()
    return this.client.listAll(prefix)
  }

  async _objectMeta(key) {
    this._ensure()
    const m = await this.client.stat(key)
    if (!m) return null
    let mime = m.mime
    if (!mime || /octet-stream|application\/binary/i.test(String(mime))) mime = mimeOf(key)
    return { size: m.size, mtime: m.mtime, mime }
  }

  async _readStream(key, { from, to, hasRange }) {
    this._ensure()
    const res = await this.client.download(key, hasRange ? { start: from, end: to } : {})
    let stream = res.stream
    let partial = res.status === 206
    // 服务端忽略了 Range：本地裁剪，保证视频拖拽的字节范围仍然正确
    if (hasRange && res.status !== 206) { stream = sliceStream(stream, from, to); partial = true }
    return { stream, partial }
  }

  async _writeObject(key, source, mime) {
    this._ensure()
    if (source.size <= QINIU_PART_SIZE) {
      const { body, length } = this._singleBody(source)
      await this.client.uploadForm(key, body, length, mime)
      return
    }
    const ctxs = []
    for await (const chunk of this._chunks(source, QINIU_PART_SIZE)) {
      ctxs.push(await this.client.mkblk(key, chunk))
    }
    await this.client.mkfile(key, source.size, mime, ctxs)
  }

  async _deleteKeys(keys) { return this._ensure().deleteKeys(keys) }
  async _copyKeys(pairs, options) { return this._ensure().copyKeys(pairs, options) }

  /** KODO 没有真实目录，用「以 / 结尾的零字节对象」占位，空目录才不会消失。 */
  async _mkdirKey(dirPrefix) { return this._ensure().uploadForm(dirPrefix, Buffer.alloc(0), 0, 'application/x-directory') }

  /**
   * CDN 直链：七牛的「下载域名」就是 CDN 域名（必填）。
   * 填的是自定义 CDN 域名时直接可用；填的是七牛测试域名时 buildCdnTarget 会标为默认域名。
   */
  cdnTarget(rel) {
    return buildCdnTarget({
      host: this.creds.domain,
      secure: this.creds.secure,
      key: this._key(rel),
      provider: 'kodo'
    })
  }

  async presignedUrl(rel, { expires = 3600, download = false, filename = '' } = {}) {
    this._ensure()
    return this.client.downloadUrl(this._key(rel), {
      expires,
      attname: download ? (filename || rel.split('/').filter(Boolean).pop() || 'download') : ''
    })
  }

  /**
   * 七牛直传用上传凭证（UpToken）而非 URL 签名：浏览器带 Authorization 头直接 PUT。
   * 小文件走表单上传（file 必须是最后一个字段），大文件走 v2 分片。
   *
   * 返回的 url 一律经 forceHttpsUrl 升级：上传域名恒走 HTTPS，不受「使用 HTTPS 访问」
   * 开关影响，否则关闭开关后浏览器会被 CSP 的 connect-src 拦下。
   */
  async presignUpload(rel, { size = 0, mime = 'application/octet-stream', partSize = 0, uploadId = '', expires = 3600 } = {}) {
    const client = this._ensure()
    const key = this._key(rel)
    // 凭证里写 fsizeLimit：即使浏览器绕过前端直接 PUT，七牛服务端也会拒绝超限对象
    const token = client.uploadToken(key, size, expires)
    if (!partSize || size <= partSize) {
      return {
        mode: 'single', method: 'POST', url: forceHttpsUrl(client._uploadUrl('/')),
        headers: {}, fields: { token, key },
        fileField: 'file', fileName: key.split('/').pop() || 'file', mime
      }
    }
    // uploadId 已存在时只重签凭证（用于慢网刷新），不能再 init 一次
    const uid = uploadId || await client.initMultipartV2(key)
    const total = Math.ceil(size / partSize)
    const parts = Array.from({ length: total }, (_, i) => {
      const t = client.partUploadTicket(key, uid, i + 1)
      return {
        index: i, url: forceHttpsUrl(t.url), headers: t.headers,
        size: Math.min(partSize, size - i * partSize)
      }
    })
    return {
      mode: 'multipart', method: 'PUT', uploadId: uid, partSize, parts, mime,
      completeToken: token, headers: { 'Content-Type': 'application/octet-stream' }
    }
  }

  async completeUpload(rel, ticket, parts = []) {
    if (!ticket?.uploadId) return null
    const list = parts.slice().sort((a, b) => a.index - b.index)
      .map(p => ({ partNumber: p.index + 1, etag: p.etag }))
    if (!list.length) throw new Error('七牛分片完成失败：没有已上传分片')
    await this._ensure().completeMultipartV2(this._key(rel), ticket.uploadId, list, ticket.mime, ticket.completeToken)
    return this.stat(rel)
  }

  async abortUpload(rel, ticket) {
    if (!ticket?.uploadId) return
    try { await this._ensure().abortMultipartV2(this._key(rel), ticket.uploadId) } catch { /* 清理失败不阻塞 */ }
  }
}
