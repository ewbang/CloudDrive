import crypto from 'node:crypto'
import { rawRequest, ensureOk, parseJson, b64url, CloudHttpError } from './httpClient.js'

/**
 * 七牛云 KODO REST 客户端（零第三方依赖）。
 *
 * 覆盖：管理凭证 Qiniu v2 签名、上传凭证、表单上传、mkblk/mkfile 分片上传、
 * 列举/元数据/批量删除/复制/移动、私有空间下载凭证。
 * 签名公式已用官方文档示例核对：
 *   POST /move/... \nHost: rs.qiniu.com\n\n → 1uLvuZM6l6oCzZFqkJ6oI4oFMVQ=
 *
 * 三个容易踩坑的官方约束（都曾导致「能列目录但传不了、看不了」）：
 *   1. /stat 只接受 GET，用 POST 会返回 405「请求方式错误」；
 *   2. 上传域名必须与空间地域匹配，否则返回 400 "incorrect region, please use <正确域名>"；
 *   3. 私有下载凭证对「不含 &token= 的完整 URL」签名，token 必须是最后一个参数。
 */

export const QINIU_PART_SIZE = 4 * 1024 * 1024   // 七牛 v1 分片：每块上限 4MB

function hmacSha1(secret, text) {
  return crypto.createHmac('sha1', secret).update(text, 'utf8').digest()
}

/** 官方地域码 → 源站上传域名。用户也可填 uploadDomain 直接覆盖。 */
const ZONE_UP_HOSTS = {
  z0: 'up.qiniup.com', 'cn-east-1': 'up.qiniup.com', 'east-china-1': 'up.qiniup.com',
  z1: 'up-z1.qiniup.com', 'cn-north-1': 'up-z1.qiniup.com', 'north-china-1': 'up-z1.qiniup.com',
  z2: 'up-z2.qiniup.com', 'cn-south-1': 'up-z2.qiniup.com', 'south-china-1': 'up-z2.qiniup.com',
  na0: 'up-na0.qiniup.com', 'us-north-1': 'up-na0.qiniup.com',
  as0: 'up-as0.qiniup.com', 'ap-southeast-1': 'up-as0.qiniup.com',
  'cn-east-2': 'up-cn-east-2.qiniup.com',
  'ap-southeast-2': 'up-ap-southeast-2.qiniup.com',
  'ap-southeast-3': 'up-ap-southeast-3.qiniup.com'
}

function hostOnly(value, fallback) {
  let s = String(value || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  if (s.includes('/')) s = s.split('/')[0]
  return s || fallback
}

/**
 * 把七牛的错误响应翻译成能直接照做的中文原因。
 * 七牛用 HTTP 状态码 + JSON error 双重表达，只看状态码会把「地域不匹配」
 * 误说成「密钥填错了」。返回 null 表示没有更具体的解释。
 */
export function describeQiniuError(err) {
  const status = Number(err?.status || 0)
  const raw = String(err?.body || err?.message || '')
  let msg = raw
  try {
    const parsed = JSON.parse(raw)
    msg = parsed?.error || parsed?.msg || parsed?.message || raw
  } catch { /* 非 JSON 响应，直接用原文 */ }
  const text = `${msg} ${raw}`

  if (status === 405 || /request method error/i.test(text)) {
    return '管理接口使用了错误的 HTTP 方法（七牛 stat 只接受 GET）：请更新到最新版 CloudDrive；若已更新，检查「管理 API 域名」是否被代理改写'
  }
  if (/incorrect region/i.test(text)) {
    return '上传域名与空间所属地域不匹配：请在「地域」中选择空间所在区域，或在「上传域名」填入提示里的 up-*.qiniup.com；程序也会自动纠正并重试'
  }
  if (/download token auth failed|token out of date|token expired/i.test(text)) {
    return '私有下载凭证校验失败：检查「下载域名」是否绑定该空间、「使用 HTTPS 访问」是否与域名证书一致，以及服务器时钟是否准确'
  }
  if (/bad token|token not specified|invalid token/i.test(text)) {
    return '上传凭证无效：检查 AccessKey / SecretKey，以及服务器时钟与标准时间是否相差超过 15 分钟'
  }
  if (/key doesn't match scope/i.test(text)) return '上传凭证中的文件名与实际 key 不一致'
  if (/ExpUser|not allowed|实名/i.test(text)) return '七牛账号尚未完成实名认证，体验用户只能上传图片 / 音视频 / 文本'
  if (status === 631 || /no such bucket|bucket not exist/i.test(text)) return '空间不存在，或该密钥没有被授予此空间的管理权限'
  if (status === 612) return '对象不存在（可能已被删除）'
  if (status === 404) return '资源或接口不存在：检查空间名、管理 API 域名与下载域名是否填对'
  if (status === 614) return '目标文件已存在且空间禁止覆盖'
  if (status === 419) return '七牛账号被冻结'
  if (status === 401 || status === 403) return '密钥不正确、签名不匹配，或该密钥没有被授予此空间的管理权限'
  if (status === 400) return `请求格式被七牛拒绝：${String(msg).slice(0, 120)}`
  return null
}

/** ensureOk 的七牛版：把官方错误码挂到 message 上，日志与前端都能直接看到原因。 */
function ensureQiniuOk(method, url, res, okCodes) {
  try { return ensureOk(method, url, res, okCodes) }
  catch (err) {
    const hint = describeQiniuError(err)
    if (hint) err.message = `${err.message}（${hint}）`
    throw err
  }
}

/**
 * 从 400 incorrect region 的响应体里提取正确上传域名。
 * 真实响应形如 {"error":"incorrect region, please use up-z1.qiniup.com"}。
 * 只允许纯主机名（可带端口），避免把错误文本里的其它内容当成域名。
 */
function extractUploadHost(text) {
  const m = /please\s+use\s+([a-z0-9.-]+(?::\d+)?)/i.exec(String(text || ''))
  if (!m) return ''
  const host = m[1].replace(/^https?:\/\//i, '').replace(/\/.*$/, '')
  return /^[a-z0-9.-]+(?::\d+)?$/i.test(host) ? host : ''
}

export class QiniuClient {
  constructor(options = {}) {
    this.accessKey = String(options.accessKey || '')
    this.secretKey = String(options.secretKey || '')
    this.bucket = String(options.bucket || '')
    this.domain = hostOnly(options.domain, '')
    this.region = String(options.region || '').trim()
    this.secure = options.secure !== false
    this.isPrivate = options.isPrivate !== false
    this.scheme = this.secure ? 'https:' : 'http:'
    this.rsHost = hostOnly(options.rsHost, 'rs.qiniuapi.com')
    this.rsfHost = hostOnly(options.rsfHost, 'rsf.qiniuapi.com')
    this.uploadHost = hostOnly(options.uploadHost, ZONE_UP_HOSTS[this.region.toLowerCase()] || 'up.qiniup.com')
    /** 因 incorrect region 自动纠正后的域名，供设置面板回写（仅当前进程生效）。 */
    this.autoCorrectedUploadHost = ''
    this.timeout = Number(options.timeout) > 0 ? Number(options.timeout) : 120_000
  }

  /** 管理凭证 v2：Method + Path + Host + (Content-Type) + 两个换行 + body。 */
  _sign(method, pathWithQuery, host, contentType = '', body = '') {
    let str = `${method} ${pathWithQuery}\nHost: ${host}`
    if (contentType) str += `\nContent-Type: ${contentType}`
    str += '\n\n'
    if (body && contentType !== 'application/octet-stream') str += body
    return b64url(hmacSha1(this.secretKey, str))
  }

  async _manage(method, host, pathWithQuery, { contentType = '', body = '' } = {}) {
    const url = `${this.scheme}//${host}${pathWithQuery}`
    const headers = {
      Authorization: `Qiniu ${this.accessKey}:${this._sign(method, pathWithQuery, host, contentType, body)}`
    }
    if (contentType) headers['Content-Type'] = contentType
    const res = await rawRequest(url, { method, headers, body: body || null, timeout: this.timeout })
    ensureQiniuOk(method, url, res)
    return res
  }

  /** 列举：POST /list?bucket=...，响应含 items 与 commonPrefixes。 */
  async list({ prefix = '', delimiter = '', marker = '', limit = 1000 } = {}) {
    const q = new URLSearchParams({ bucket: this.bucket, prefix, limit: String(limit) })
    if (delimiter) q.set('delimiter', delimiter)
    if (marker) q.set('marker', marker)
    const res = await this._manage('POST', this.rsfHost, `/list?${q.toString()}`)
    const data = parseJson(res, {}) || {}
    return {
      items: (data.items || []).map(o => ({
        name: o.key,
        size: Number(o.fsize) || 0,
        mtime: Number(o.putTime) ? new Date(Number(o.putTime) / 10000).toISOString() : null,
        mime: o.mimeType || '',
        hash: o.hash || ''
      })),
      prefixes: data.commonPrefixes || [],
      marker: data.marker || ''
    }
  }

  /** 全量列举某个前缀（不带 delimiter），用于目录删除、扫描与递归复制。 */
  async listAll(prefix = '') {
    const out = []
    let marker = ''
    do {
      const r = await this.list({ prefix, marker })
      out.push(...r.items)
      marker = r.marker || ''
    } while (marker)
    return out
  }

  /**
   * 对象元数据。官方接口是 GET /stat/<EncodedEntryURI>，
   * 用 POST 会返回 405，进而让「上传前重名检查 / 预览 / 下载」全部失败。
   * 不存在时返回 null（612 / 404）。
   */
  async stat(key) {
    const entry = this._entry(key)
    try {
      const res = await this._manage('GET', this.rsHost, `/stat/${entry}`, {
        contentType: 'application/x-www-form-urlencoded'
      })
      const d = parseJson(res, {}) || {}
      return {
        size: Number(d.fsize) || 0,
        mtime: Number(d.putTime) ? new Date(Number(d.putTime) / 10000).toISOString() : null,
        mime: d.mimeType || '',
        hash: d.hash || ''
      }
    } catch (err) {
      if (err instanceof CloudHttpError && (err.status === 404 || err.status === 612)) return null
      throw err
    }
  }

  _entry(key) { return b64url(`${this.bucket}:${key}`) }

  /** batch 单请求最多 1000 个操作，自动分批；返回全部 code 供调用方检查。 */
  async batch(ops) {
    const codes = []
    for (let i = 0; i < ops.length; i += 1000) {
      const body = ops.slice(i, i + 1000).map(o => `op=${o}`).join('&')
      const res = await this._manage('POST', this.rsHost, '/batch', {
        contentType: 'application/x-www-form-urlencoded', body
      })
      const arr = parseJson(res, []) || []
      for (const item of (Array.isArray(arr) ? arr : [])) codes.push(Number(item.code) || 0)
    }
    return codes
  }

  async deleteKeys(keys) {
    const ops = keys.map(k => `/delete/${this._entry(k)}`)
    if (!ops.length) return
    const codes = await this.batch(ops)
    const bad = codes.filter(c => c !== 200 && c !== 612)
    if (bad.length) throw new Error(`七牛批量删除有 ${bad.length} 个失败，错误码 ${bad[0]}`)
  }

  /** 服务端复制 / 移动，不经过本机流量。 */
  async copyKeys(pairs, { removeSource = false } = {}) {
    if (!pairs.length) return
    const ops = pairs.map(([from, to]) =>
      `/${removeSource ? 'move' : 'copy'}/${this._entry(from)}/${this._entry(to)}`)
    const codes = await this.batch(ops)
    const bad = codes.filter(c => c !== 200)
    if (bad.length) throw new Error(`七牛批量${removeSource ? '移动' : '复制'}有 ${bad.length} 个失败，错误码 ${bad[0]}`)
  }

  /** 上传凭证：scope 精确到 key，有效期 1 小时，允许覆盖（上层已做同名检查）。 */
  /**
   * 上传凭证。scope 限定到单个 key，insertOnly=0 允许覆盖。
   * fsizeLimit 写进 policy 后，七牛会在服务端拒绝超过声明大小的请求；
   * 这是「客户端 size 不可信」的第一道防线，完成阶段仍有 HEAD 复核兜底。
   */
  uploadToken(key, fsizeLimit = 0, expires = 3600) {
    const policy = {
      scope: `${this.bucket}:${key}`,
      deadline: Math.floor(Date.now() / 1000) + Math.max(60, Number(expires) || 3600),
      insertOnly: 0,
      detectMime: 0
    }
    const limit = Number(fsizeLimit)
    if (Number.isFinite(limit) && limit > 0) policy.fsizeLimit = limit
    const encoded = b64url(JSON.stringify(policy))
    return `${this.accessKey}:${b64url(hmacSha1(this.secretKey, encoded))}:${encoded}`
  }

  /** 返回浏览器直传用的 UpToken 头，不暴露 SecretKey。 */
  upTokenHeader(key) { return `UpToken ${this.uploadToken(key)}` }

  /**
   * 分片上传 v2（官方 multipart upload）：服务端只负责 init / complete 这类元数据请求，
   * 分片字节由浏览器带 UpToken 头直接 PUT 到上传域名，不经过本服务器。
   */
  async initMultipartV2(key) {
    const encoded = b64url(key)
    const path = `/buckets/${encodeURIComponent(this.bucket)}/objects/${encoded}/uploads`
    const res = await this._uploadRequest(path, {
      method: 'POST',
      headers: { Authorization: this.upTokenHeader(key), 'Content-Length': '0' }
    })
    const data = parseJson(res, {}) || {}
    if (!data.uploadId) throw new Error('七牛分片初始化未返回 uploadId')
    return data.uploadId
  }

  /** 返回一个分片的直传地址与必须携带的头；partNumber 从 1 开始。 */
  partUploadTicket(key, uploadId, partNumber) {
    const encoded = b64url(key)
    return {
      url: this._uploadUrl(`/buckets/${encodeURIComponent(this.bucket)}/objects/${encoded}/uploads/${encodeURIComponent(uploadId)}/${partNumber}`),
      headers: { Authorization: this.upTokenHeader(key), 'Content-Type': 'application/octet-stream' }
    }
  }

  async completeMultipartV2(key, uploadId, parts, mime = 'application/octet-stream', token = '') {
    const encoded = b64url(key)
    const path = `/buckets/${encodeURIComponent(this.bucket)}/objects/${encoded}/uploads/${encodeURIComponent(uploadId)}`
    const body = Buffer.from(JSON.stringify({
      parts: parts.slice().sort((a, b) => a.partNumber - b.partNumber)
        .map(p => ({ partNumber: p.partNumber, etag: p.etag })),
      mimeType: mime
    }), 'utf8')
    const res = await this._uploadRequest(path, {
      method: 'POST',
      headers: {
        Authorization: token ? `UpToken ${token}` : this.upTokenHeader(key),
        'Content-Type': 'application/json',
        'Content-Length': String(body.length)
      },
      body
    })
    return parseJson(res, {}) || {}
  }

  async abortMultipartV2(key, uploadId) {
    if (!uploadId) return
    try {
      const encoded = b64url(key)
      await this._uploadRequest(
        `/buckets/${encodeURIComponent(this.bucket)}/objects/${encoded}/uploads/${encodeURIComponent(uploadId)}`,
        { method: 'DELETE', headers: { Authorization: this.upTokenHeader(key), 'Content-Length': '0' } }
      )
    } catch { /* 清理失败不阻塞主流程 */ }
  }

  _uploadUrl(p) { return `${this.scheme}//${this.uploadHost}${p}` }

  /**
   * 统一发上传请求。七牛在上传域名与空间地域不符时返回 400 incorrect region，
   * 错误体自带正确域名；这里提取后切换 uploadHost 并重试一次。
   * body 一律是 Buffer，重试可以安全复用；Content-Length 精确可控。
   */
  async _uploadRequest(path, { headers, body, method = 'POST' } = {}) {
    let res = await rawRequest(this._uploadUrl(path), { method, headers, body, timeout: this.timeout })
    if (res.status === 400 && /incorrect region/i.test(res.body?.toString('utf8') || '')) {
      const hinted = extractUploadHost(res.body.toString('utf8'))
      if (hinted && hinted !== this.uploadHost) {
        // 运行时纠正始终生效（用户手工填错时也能传上去），但不改写持久配置；
        // 设置面板会在用户未填上传域名时把该值回写，见 KodoSettingsService.save()。
        this.uploadHost = hinted
        this.autoCorrectedUploadHost = hinted
        res = await rawRequest(this._uploadUrl(path), { method, headers, body, timeout: this.timeout })
      }
    }
    ensureQiniuOk(method, this._uploadUrl(path), res)
    return res
  }

  /**
   * 表单上传（≤4MB）。把 Readable 收成 Buffer 后拼完整 multipart：
   * Content-Length 天然精确，且区域纠正重试时可以复用同一份请求体。
   * 内存峰值等于分片阈值 4MB，与 mkblk 的块大小一致。
   */
  async uploadForm(key, body, length, mime = 'application/octet-stream') {
    let payload
    if (Buffer.isBuffer(body)) payload = body
    else if (body == null) payload = Buffer.alloc(0)
    else {
      const chunks = []
      for await (const c of body) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
      payload = Buffer.concat(chunks)
    }
    const token = this.uploadToken(key)
    const boundary = `----CloudDrive${crypto.randomBytes(12).toString('hex')}`
    const filename = (key.split('/').pop() || 'file').replace(/["\r\n]/g, '_')
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="token"\r\n\r\n${token}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="key"\r\n\r\n${key}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${mime}\r\n\r\n`, 'utf8')
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
    const full = Buffer.concat([head, payload, tail])
    const res = await this._uploadRequest('/', {
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': String(full.length)
      },
      body: full
    })
    return parseJson(res, {}) || {}
  }

  /** 创建一个 4MB 以内的块并返回 ctx；每个块只发一次 mkblk，不使用 bput。 */
  async mkblk(key, chunk) {
    const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    const res = await this._uploadRequest(`/mkblk/${chunkBuf.length}`, {
      headers: {
        Authorization: `UpToken ${this.uploadToken(key)}`,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(chunkBuf.length)
      },
      body: chunkBuf
    })
    const d = parseJson(res, {}) || {}
    if (!d.ctx) throw new Error('七牛 mkblk 未返回 ctx，分片上传中断')
    return d.ctx
  }

  /** 把已上传的块按顺序合并成对象；size 为文件总字节数。 */
  async mkfile(key, size, mime, ctxs) {
    const body = Buffer.from(ctxs.join(','), 'utf8')
    const res = await this._uploadRequest(
      `/mkfile/${size}/key/${b64url(key)}/mimeType/${b64url(mime)}`,
      {
        headers: {
          Authorization: `UpToken ${this.uploadToken(key)}`,
          'Content-Type': 'text/plain',
          'Content-Length': String(body.length)
        },
        body
      }
    )
    return parseJson(res, {}) || {}
  }

  /**
   * 下载 URL。私有空间按官方下载凭证对整个 URL 做 HMAC-SHA1，
   * token 必须放在 query 最后（其后的参数会被服务端忽略），attname 因此放在 token 之前。
   * 公开空间不需要任何签名参数，带 ?e= 反而可能被 CDN 防盗链规则误判。
   */
  downloadUrl(key, { expires = 3600, attname = '' } = {}) {
    if (!this.domain) throw new Error('七牛未配置下载域名，无法生成访问地址')
    const encodedKey = key.split('/').map(s => encodeURIComponent(s)).join('/')
    const base = `${this.scheme}//${this.domain}/${encodedKey}`
    if (!this.isPrivate) {
      return attname ? `${base}?attname=${encodeURIComponent(attname)}` : base
    }
    const deadline = Math.floor(Date.now() / 1000) + Math.max(60, Number(expires) || 3600)
    let url = `${base}?e=${deadline}`
    if (attname) url += `&attname=${encodeURIComponent(attname)}`
    url += `&token=${this.accessKey}:${b64url(hmacSha1(this.secretKey, url))}`
    return url
  }

  /** 流式下载；返回 node IncomingMessage（本身即 Readable），支持 Range。 */
  async download(key, { start, end, expires = 3600 } = {}) {
    const url = this.downloadUrl(key, { expires })
    const headers = {}
    if (Number.isInteger(start) && Number.isInteger(end)) headers.Range = `bytes=${start}-${end}`
    const res = await rawRequest(url, { method: 'GET', headers, timeout: this.timeout, streamResponse: true })
    if (res.status !== 200 && res.status !== 206) {
      // 排空错误响应体，既避免 socket 挂住，也让错误翻译能读到七牛的 error 字段
      const chunks = []
      try { for await (const c of res.stream) chunks.push(c) } catch { /* noop */ }
      const err = new CloudHttpError('GET', url, res.status, Buffer.concat(chunks), res.headers)
      const hint = describeQiniuError(err)
      if (hint) err.message = `${err.message}（${hint}）`
      throw err
    }
    return res
  }

  /**
   * 端到端探测：只读列举已不足以发现问题（只读密钥可以「测试通过但传不了」）。
   * 这里真实写入一个隐藏小对象 → GET /stat 回读 → 私有/公开直链下载 → 删除，
   * 逐段验证写入、元数据、下载域名与管理权限，结束后不留残留对象。
   */
  async probe() {
    const listed = await this.list({ limit: 1 })
    const result = {
      bucket: this.bucket,
      objects: listed.items.length,
      uploadHost: this.uploadHost,
      autoCorrectedUploadHost: '',
      writable: false, readable: false, downloadable: false, deletable: false,
      probeError: ''
    }
    const key = `.clouddrive-probe-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
    const payload = Buffer.from('clouddrive connectivity probe', 'utf8')
    try {
      await this.uploadForm(key, payload, payload.length, 'text/plain')
      result.writable = true
      const meta = await this.stat(key)
      result.readable = !!meta && meta.size === payload.length
      try {
        const res = await rawRequest(this.downloadUrl(key, { expires: 120 }), { method: 'GET', timeout: 15_000 })
        result.downloadable = res.status === 200 && Buffer.isBuffer(res.body) && res.body.equals(payload)
        if (!result.downloadable && !result.probeError) {
          result.probeError = '下载域名不可达或返回内容不符，检查域名绑定、HTTPS 设置与私有/公开空间类型'
        }
      } catch (err) {
        result.probeError = describeQiniuError(err) || err.message
      }
    } catch (err) {
      result.probeError = describeQiniuError(err) || err.message
    } finally {
      result.uploadHost = this.uploadHost
      result.autoCorrectedUploadHost = this.autoCorrectedUploadHost
      // 只有确实写过对象才谈得上「删除权限已验证」，否则 batch 的 612 会误报成功
      if (result.writable) {
        try { await this.deleteKeys([key]); result.deletable = true } catch { /* 权限不足时保留状态 */ }
      }
    }
    return result
  }
}
