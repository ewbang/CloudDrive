import { ObjectStorageAdapter } from './providers/ObjectStorageAdapter.js'
import { UpyunClient, UPYUN_PART_SIZE, UPYUN_SINGLE_LIMIT } from './providers/upyunClient.js'
import { sliceStream } from './LocalAdapter.js'
import { mimeOf } from '../utils/helpers.js'
import { StorageUnavailableError } from '../core/errors.js'
import { logger } from '../core/logger.js'
import { buildCdnTarget } from './providers/cdnUrl.js'
import { forceHttpsUrl } from '../utils/browserHttps.js'

/**
 * 又拍云 USS 适配器。
 *
 * 与七牛一样通过官方 REST API 直连，使用签名认证（HMAC-SHA1 + 密码 MD5），
 * 不引入第三方 SDK。USS 有真实目录概念，因此 mkdir/remove/scan 走原生目录接口；
 * 大于 32MB 的文件走并行式断点续传（initiate → upload parts → complete）。
 */
/**
 * 从一份归一化凭据构造 USS 客户端；设置面板的「测试连接」与正式挂载共用。
 * 参数形态与 normalizeUssSettings() 的输出一致。
 */
export function createUssClient(creds) {
  return new UpyunClient({
    service: creds.service,
    operator: creds.operator,
    password: creds.password,
    apiHost: creds.apiDomain || undefined,
    domain: creds.domain || undefined,
    publicAccess: creds.publicAccess,
    secure: creds.secure,
    // 只影响「测试连接」的探测文件位置：设置面板传来的对象前缀，
    // 让仅被授权到子目录的操作员也能完成写入/删除验证。
    probePrefix: creds.prefix || ''
  })
}

export class UssAdapter extends ObjectStorageAdapter {
  constructor(mount, config) {
    super(mount, config)
    this.creds = {
      service: mount.service || config.uss?.service || '',
      operator: mount.operator || config.uss?.operator || '',
      password: mount.password || config.uss?.password || '',
      domain: mount.domain || config.uss?.domain || '',
      apiDomain: mount.apiDomain || config.uss?.apiDomain || '',
      publicAccess: mount.publicAccess ?? config.uss?.publicAccess ?? false,
      secure: mount.secure !== false
    }
    const missing = ['service', 'operator', 'password']
      .filter(k => !this.creds[k])
    if (missing.length) {
      this.available = false
      this.unavailableReason = `USS 配置缺失: ${missing.map(k => ({
        service: '服务名', operator: '操作员', password: '操作员密码'
      }[k])).join(', ')}`
    }
    this.client = null
  }

  async init() {
    if (!this.available) { logger.warn('USS 挂载已跳过', { mount: this.mount.path, reason: this.unavailableReason }); return this }
    try {
      this.client = createUssClient(this.creds)
      logger.info('USS 挂载就绪', {
        mount: this.mount.path, service: this.creds.service,
        domain: this.creds.domain || '(API 直连)'
      })
    } catch (err) {
      this.available = false
      this.unavailableReason = `USS 客户端初始化失败: ${err.message}`
      logger.warn('USS 挂载不可用', { mount: this.mount.path, reason: this.unavailableReason })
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
    let iter = ''
    let last = null
    do {
      const { entries, next } = await this.client.listDir(dirPrefix, iter)
      for (const e of entries) {
        out.push({
          name: e.name,
          key: dirPrefix + e.name + (e.isDir ? '/' : ''),
          isDir: e.isDir,
          size: e.size,
          mtime: e.mtime,
          mime: e.mime
        })
      }
      if (next && next === last) break
      last = next
      iter = next
    } while (iter)
    return out
  }

  async _listAll(prefix) {
    this._ensure()
    return this.client.listAll(prefix)
  }

  async _objectMeta(key) {
    this._ensure()
    const h = await this.client.head(key)
    if (!h) return null
    // USS 的目录是真实对象，HEAD 会回 x-upyun-file-type: folder。
    // 必须把 isDir 透传给基类 stat()，否则空目录（没有任何子对象）会被
    // 判成「不存在」，导致新建的空文件夹无法删除。
    if (h.isDir) return { isDir: true, size: 0, mtime: h.mtime, mime: 'application/x-directory' }
    let mime = h.mime
    if (!mime || /octet-stream|application\/binary/i.test(String(mime))) mime = mimeOf(key)
    return { isDir: false, size: h.size, mtime: h.mtime, mime }
  }

  async _readStream(key, { from, to, hasRange }) {
    this._ensure()
    const res = await this.client.download(key, hasRange ? { start: from, end: to } : {})
    let stream = res.stream
    let partial = res.status === 206
    if (hasRange && res.status !== 206) { stream = sliceStream(stream, from, to); partial = true }
    return { stream, partial }
  }

  async _writeObject(key, source, mime) {
    this._ensure()
    if (source.size <= UPYUN_SINGLE_LIMIT) {
      const { body, length } = this._singleBody(source)
      await this.client.putSingle(key, body, length, mime)
      return
    }
    const uuid = await this.client.initiateMultipart(key, source.size, mime)
    try {
      let partId = 0
      for await (const chunk of this._chunks(source, UPYUN_PART_SIZE)) {
        await this.client.uploadPart(key, uuid, partId++, chunk)
      }
      await this.client.completeMultipart(key, uuid)
    } catch (err) {
      // 中止未完成的分片任务；这里不能调用 deleteDir —— 对象还没生成，
      // 且 deleteDir 会给路径补斜杠，把文件当成目录去删，必然 404。
      await this.client.abortMultipart(key, uuid)
      throw err
    }
  }

  async _deleteKeys(keys, options) { return this._ensure().deleteKeys(keys, options) }
  async _copyKeys(pairs, options) { return this._ensure().copyKeys(pairs, options) }
  async _mkdirKey(dirPrefix) { return this._ensure().mkdir(dirPrefix) }

  /**
   * 删除目录树：先删文件（基类已做），再从深到浅同步删空目录。
   *
   * 顺序必须由深到浅，否则父目录永远「非空」；每一层还要容忍短暂的可见性延迟
   * （刚删完文件，服务端仍认为目录非空），否则删除大目录会在中途 403 失败，
   * 留下一个删了一半的目录树。
   */
  async _deleteDirs(rel) {
    const client = this._ensure()
    const dirs = []
    const collect = async (dir) => {
      let iter = ''
      do {
        const { entries, next } = await client.listDir(dir, iter)
        for (const e of entries) if (e.isDir) { const sub = dir + e.name + '/'; dirs.push(sub); await collect(sub) }
        iter = next
      } while (iter)
    }
    await collect(this._dirPrefix(rel))
    dirs.push(this._dirPrefix(rel))
    const depth = d => d.split('/').filter(Boolean).length
    for (const d of dirs.sort((a, b) => depth(b) - depth(a))) await this._deleteDirWithRetry(d)
  }

  /** 删空目录；「目录非空」多半是刚删的对象尚未完全同步，短暂重试即可。 */
  async _deleteDirWithRetry(dir, attempts = 3) {
    const client = this._ensure()
    let lastErr = null
    for (let i = 0; i < attempts; i++) {
      try { await client.deleteDir(dir); return }
      catch (err) {
        lastErr = err
        const notEmpty = /not.?empty|40300003|directory not empty/i.test(`${err?.body || ''} ${err?.message || ''}`)
        if (!notEmpty || i === attempts - 1) throw err
        await new Promise(r => setTimeout(r, 120 * (i + 1)))
      }
    }
    throw lastErr
  }

  /** USS 有真实目录，递归列举可让空目录也进入全局搜索。 */
  async *scan(rel = '/') {
    const client = this._ensure()
    const walk = async function* (self, dir) {
      let iter = ''
      do {
        const { entries, next } = await client.listDir(dir, iter)
        for (const e of entries) {
          if (e.isDir) {
            yield { rel: self._toVirtual(dir + e.name), isDir: true, size: 0, mtime: null }
            for await (const child of walk(self, dir + e.name + '/')) yield child
          } else {
            yield { rel: self._toVirtual(dir + e.name), isDir: false, size: e.size, mtime: e.mtime }
          }
        }
        iter = next
      } while (iter)
    }
    for await (const item of walk(this, this._dirPrefix(rel))) yield item
  }

  /** CDN 直链：绑定了自定义域名就用它，否则尝试又拍默认域名。 */
  cdnTarget(rel) {
    return buildCdnTarget({
      host: this.creds.domain || `${this.creds.service}.b0.upaiyun.com`,
      secure: this.creds.secure,
      key: this._key(rel),
      provider: 'uss'
    })
  }

  /** 私有服务不生成外链（由服务端代理下载）；公开服务且绑定域名时返回明文直链。 */
  async presignedUrl(rel) {
    this._ensure()
    return this.client.publicUrl(this._key(rel))
  }

  /**
   * FORM API 直传：无论大小都用一个表单请求，file 字段必须排在最后。
   * 上传地址强制 HTTPS：又拍上传端点支持 TLS，而关闭「使用 HTTPS 访问」后票据会带 http，
   * 浏览器端会被 CSP 的 connect-src 拦下。
   */
  async presignUpload(rel, { size = 0, mime = 'application/octet-stream', expires = 1800 } = {}) {
    const client = this._ensure()
    const ticket = client.formUploadTicket(this._key(rel), { size, mime, expires })
    return { mode: 'single', method: 'POST', url: forceHttpsUrl(ticket.url), headers: {}, fields: ticket.fields,
      fileField: ticket.fileField, fileName: ticket.fileName, mime: ticket.mime }
  }
}
