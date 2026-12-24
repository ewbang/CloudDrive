import crypto from 'node:crypto'
import { rawRequest, ensureOk, parseJson, CloudHttpError } from './httpClient.js'

/**
 * 又拍云 USS（云存储）REST 客户端（零第三方依赖）。
 *
 * 认证采用官方「签名认证」而不是 Basic Auth：密码的 MD5 作为 HMAC 密钥，
 * 请求头里不出现可逆的操作员口令。签名公式已用官方文档示例核对：
 *   HMAC-SHA1(md5('password123'), 'PUT&/upyun-temp/demo.jpg&...&<md5>')
 *   → YUaAZX+WNAcJdNGHS5SBlITME5A=
 */

export const UPYUN_PART_SIZE = 4 * 1024 * 1024       // 并行式断点续传：1M 的整数倍
export const UPYUN_SINGLE_LIMIT = 32 * 1024 * 1024   // 32MB 以内一次 PUT 完成
/**
 * 连接探测的诊断版本号。设置面板会显示它，用于区分「跑的是修好的代码」
 * 与「服务器/浏览器还在用旧版本」——旧版本没有这个字段。
 * v2：删除判定三态（ok/denied/unknown）
 * v3：删除探测改用同步 DELETE，并回传真实状态码与业务码
 * v4：识别 42900007 并发写锁并退避重试，不再把它算成「未能验证」
 */
export const PROBE_VERSION = 4
const LIST_END = 'g2gCZAAEbmV4dGQAA2VvZg'

function md5(text) { return crypto.createHash('md5').update(String(text), 'utf8').digest('hex') }
function hmacSha1(secret, text) { return crypto.createHmac('sha1', secret).update(text, 'utf8').digest('base64') }

/**
 * FORM API 的待签串：Method&URI&Date&Policy&Content-MD5。
 *
 * 官方文档明确「非必选参数为空时，连同后面的 & 一起不参与签名」。Policy 是必选
 * 参数（即使为空也占一个位置），Content-MD5 非必选，为空时不能留尾随 &。
 * 直传不带 Content-MD5，之前写死 `...&${policy}&` 多出一个 &，又拍云返回 401，
 * 而服务端 REST API 走 _auth() 的 filter(Boolean) 拼接所以一直是好的。
 */
export function formSignText(uri, date, policy, contentMd5 = '') {
  const parts = ['POST', uri, date, policy]
  if (contentMd5) parts.push(contentMd5)
  return parts.join('&')
}

function hostOnly(value, fallback) {
  let s = String(value || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  if (s.includes('/')) s = s.split('/')[0]
  return s || fallback
}

async function drainResponse(res) {
  const chunks = []
  for await (const c of res.stream) chunks.push(c)
  return { status: res.status, headers: res.headers, body: Buffer.concat(chunks) }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

/**
 * 又拍云的并发写锁：**同一个对象**在上一次 PUT / DELETE 尚未处理完时，
 * 紧接着的写或删会返回 429 / 42900007 `concurrent put or delete`。
 *
 * 这不是权限问题，也不是代码写错——只是同一路径的两个写操作撞在了一起。
 * 「测试连接」先 PUT 一个探测文件、紧接着删掉它，正好是触发这个锁的典型姿势；
 * 用户真正在网盘里删文件通常间隔较久，所以表现为「能删，但测试连接报错」。
 */
export function isConcurrentConflict(err) {
  if (!err) return false
  if (Number(err.status) === 429) return true
  return /42900007|concurrent put or delete/i.test(`${String(err.body || '')} ${String(err.message || '')}`)
}

/**
 * 值得重试的瞬时错误：并发锁、5xx、连接被重置 / 超时。
 * 权限拒绝（40100017）、对象不存在（404）、参数错误一律不重试——重试也没用，
 * 只会让用户多等几秒再看到同样的错误。
 */
export function isTransientUpyunError(err) {
  if (!err) return false
  if (isConcurrentConflict(err)) return true
  const status = Number(err.status || 0)
  if (status >= 500 && status <= 599) return true
  return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|socket hang up|timeout/i
    .test(`${String(err.code || '')} ${String(err.message || '')}`)
}

/**
 * 退避重试（200ms → 400ms → 800ms …）。只在瞬时错误上重试，其余直接抛。
 * @param {(attempt:number)=>Promise<any>} fn
 */
async function retryTransient(fn, { attempts = 4, baseDelay = 200 } = {}) {
  let lastErr
  for (let i = 0; i < attempts; i++) {
    try { return await fn(i) }
    catch (err) {
      lastErr = err
      if (!isTransientUpyunError(err) || i === attempts - 1) throw err
      await sleep(baseDelay * 2 ** i)
    }
  }
  throw lastErr
}

/**
 * 把又拍云的错误码翻译成「照着做就能解决」的中文原因；非又拍云特征返回 null。
 *
 * 又拍云把操作员权限拆成「可读取 / 可写入 / 可删除」三项：只读操作员能列
 * 目录、能下载文件，但 PUT 上传必定返回 40100017 user need permission。这是
 * 「能读到云端文件却传不上去」最常见的非代码原因，必须在错误信息里点名，
 * 否则用户只会看到一句 `PUT ... 返回 401`。
 */
export function describeUpyunError(err) {
  if (!err) return null
  const text = `${String(err.body || '')} ${String(err.message || '')}`
  if (/40100017|user need permission/i.test(text)) {
    // 又拍云对三种权限缺失去用同一个错误码（40100017 user need permission），
    // 官方文档明确：上传失败要勾「可写入」，删除失败要勾「可删除」。
    // 因此必须按请求方法区分，否则 DELETE 被拒时会被误导去勾「可写入」。
    const method = String(err.method || '').toUpperCase()
      || (String(err.message || '').match(/^([A-Z]+)\s/) || [])[1] || ''
    if (method === 'DELETE') {
      return '操作员缺少「可删除」权限：DELETE 请求被拒绝。请在又拍云控制台 → 云存储 → 操作员授权中为该操作员勾选「可删除」（删除、移动与覆盖文件都依赖它）'
    }
    if (method === 'GET' || method === 'HEAD') {
      return '操作员缺少「可读取」权限：请在又拍云控制台 → 云存储 → 操作员授权中为该操作员勾选「可读取」'
    }
    return '操作员缺少「可写入」权限：请在又拍云控制台 → 云存储 → 操作员授权中为该操作员勾选「可写入」（删除文件还需要「可删除」）'
  }
  if (/42900007|concurrent put or delete/i.test(text) || Number(err.status) === 429) {
    // 同一对象上的写 / 删撞车；稍等即可，绝不能引导用户去改权限
    return '又拍云对同一文件的并发操作有限制（42900007 concurrent put or delete）：该文件正在被写入或删除，稍后重试即可，与操作员权限无关'
  }
  if (/40100006|user not exists/i.test(text)) {
    return '操作员不存在，或该操作员未被授权到这个服务：请在控制台 → 云存储 → 操作员授权中确认授权范围'
  }
  if (/40100009|user password error|40100005|signature error/i.test(text)) {
    return '操作员密码不正确或签名不匹配：这里要填「操作员密码」，不是账号登录密码'
  }
  if (/40100001|need date header|40100002|date offset/i.test(text)) {
    return '请求时间校验失败：请校准服务器系统时间，又拍云要求 Date 与标准时间偏差在允许范围内'
  }
  if (/40400001|file or directory not found/i.test(text)) {
    return '服务名或路径不存在：请核对服务名，并确认对象前缀对应的目录已在空间中建立'
  }
  if (/40300026|need content-length|40001002|wrong content-length/i.test(text)) {
    return '上传请求缺少精确的 Content-Length：请检查反向代理是否改写了请求体或改成了 chunked'
  }
  if (/40100013|40100015|bucket read only|bucket blocked/i.test(text)) {
    return '该服务处于停用或只读状态：请在又拍云控制台检查服务状态与账户欠费情况'
  }
  return null
}

export class UpyunClient {
  constructor(options = {}) {
    this.service = String(options.service || '').replace(/^\/+|\/+$/g, '')
    this.operator = String(options.operator || '')
    this.password = String(options.password || '')
    this.passwordMd5 = md5(this.password)
    this.apiHost = hostOnly(options.apiHost, 'v0.api.upyun.com')
    this.domain = hostOnly(options.domain, '')
    this.secure = options.secure !== false
    this.scheme = this.secure ? 'https:' : 'http:'
    this.publicAccess = options.publicAccess === true
    /** 连接探测写入的目录，跟随网页配置的「对象前缀」，避免操作员仅被授权到子目录时误判。 */
    const probePrefix = String(options.probePrefix || '').replace(/^\/+/, '').replace(/\/+$/, '')
    this.probePrefix = probePrefix ? probePrefix + '/' : ''
    this.timeout = Number(options.timeout) > 0 ? Number(options.timeout) : 120_000
  }

  /** 请求路径：/服务名/对象名，逐段编码，目录保留结尾斜杠。 */
  _uri(key = '') {
    const parts = String(key || '').split('/').map(s => encodeURIComponent(s)).join('/')
    return `/${encodeURIComponent(this.service)}/${parts.replace(/^\//, '')}`
  }

  _auth(method, uri, date, contentMd5 = '') {
    const value = [method, uri, date, contentMd5].filter(Boolean).join('&')
    return `UPYUN ${this.operator}:${hmacSha1(this.passwordMd5, value)}`
  }

  async _request(method, key, {
    headers = {}, body = null, contentLength = null, streamResponse = false, timeout = this.timeout,
    okCodes = [200, 201, 204, 206]
  } = {}) {
    const uri = this._uri(key)
    const url = `${this.scheme}//${this.apiHost}${uri}`
    const date = new Date().toUTCString()
    const allHeaders = {
      Authorization: this._auth(method, uri, date, headers['Content-MD5'] || ''),
      Date: date,
      ...headers
    }
    if (contentLength != null) allHeaders['Content-Length'] = String(contentLength)
    const res = await rawRequest(url, { method, headers: allHeaders, body, timeout, streamResponse })
    if (okCodes.includes(res.status)) return res
    // 错误响应体在流模式还没被读取，先排空连接再抛，避免 socket 挂住
    const errorRes = streamResponse ? await drainResponse(res) : res
    try {
      ensureOk(method, url, errorRes, okCodes)
    } catch (err) {
      // 把 40100017 / 40400001 等又拍云错误码翻成人话，上传失败时不必再去查文档
      const hint = describeUpyunError(err)
      if (hint) err.message = `${hint}（${err.message}）`
      throw err
    }
    return res
  }

  /** 分页列举一个目录；返回 {entries:[{name,size,mtime,isDir}], iter}。 */
  async listDir(prefix = '', iter = '') {
    const dirKey = prefix && !prefix.endsWith('/') ? prefix + '/' : prefix
    const headers = { Accept: 'application/json', 'X-List-Limit': '1000' }
    if (iter) headers['X-List-Iter'] = iter
    let res
    try {
      res = await this._request('GET', dirKey, { headers })
    } catch (err) {
      // 真实 USS 对不存在的目录返回 404 / 40400001（目录是真实对象，不像对象存储
      // 的空前缀）。上传前 stat() 会拿「文件名/」去列举以判断它是不是目录，
      // mkdirp / 删除 / 扫描也会碰到尚未建立的子目录——这类 404 语义就是「空」，
      // 若直接抛出，上传请求根本到不了 PUT，表现为「能读文件却传不上去」。
      // 根目录（dirKey 为空）的 404 仍保留为错误，避免把「服务名写错」伪装成空空间。
      if (dirKey && err instanceof CloudHttpError && err.status === 404) return { entries: [], next: '' }
      throw err
    }
    const raw = res.body?.toString('utf8') || ''
    let files = []
    let next = ''
    if (raw.trim().startsWith('{')) {
      const data = parseJson(res, {}) || {}
      files = data.files || []
      next = data.iter || ''
    } else {
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        const [name, type, length, lastModified] = line.split('\t')
        if (!name) continue
        files.push({ name, type: type === 'F' ? 'folder' : 'application/octet-stream', length: Number(length) || 0, last_modified: Number(lastModified) || 0 })
      }
      next = String(res.headers['x-upyun-list-iter'] || '')
    }
    const entries = files.map(f => ({
      name: f.name,
      isDir: f.type === 'folder' || f.type === 'F',
      size: Number(f.length) || 0,
      mtime: Number(f.last_modified) ? new Date(Number(f.last_modified) * 1000).toISOString() : null,
      mime: f.type && f.type !== 'folder' && f.type !== 'F' ? f.type : ''
    }))
    return { entries, next: next === LIST_END ? '' : next }
  }

  /** 递归列举某个前缀下的全部对象（用于删除、扫描、复制）。 */
  async listAll(prefix = '') {
    const out = []
    const walk = async (dir) => {
      let iter = ''
      do {
        const { entries, next } = await this.listDir(dir, iter)
        for (const e of entries) {
          const key = dir + e.name + (e.isDir ? '/' : '')
          if (e.isDir) await walk(key)
          else out.push({ name: key, size: e.size, mtime: e.mtime, mime: e.mime })
        }
        iter = next
      } while (iter)
    }
    await walk(prefix)
    return out
  }

  /** 文件/目录元数据；404 返回 null。 */
  async head(key) {
    try {
      const res = await this._request('HEAD', key)
      const h = res.headers || {}
      const type = h['x-upyun-file-type'] || ''
      return {
        isDir: type === 'folder',
        size: Number(h['x-upyun-file-size']) || 0,
        mtime: Number(h['x-upyun-file-date']) ? new Date(Number(h['x-upyun-file-date']) * 1000).toISOString() : null,
        mime: h['content-type'] || ''
      }
    } catch (err) {
      if (err instanceof CloudHttpError && err.status === 404) return null
      throw err
    }
  }

  /** 创建目录（又拍云有真实目录概念，不需要零字节占位对象）。 */
  async mkdir(key) {
    await this._request('POST', key.replace(/\/+$/, ''), {
      headers: { folder: 'true', 'X-Upyun-Folder': 'true' }, contentLength: 0
    })
  }

  /**
   * 删除对象。
   *
   * 默认**同步**删除：官方文档说明异步删除（x-upyun-async: true）会延期执行，
   * 而「先删目录里的文件、紧接着删这个目录」是删除文件夹的固定顺序，
   * 异步删除会让目录在那一刻仍然非空，目录删除被 403 拒绝 —— 表现为
   * 「文件删掉了，但文件夹怎么都删不掉」。只有单次批量很大时才由调用方
   * 显式要求异步，此时不要紧跟着删目录。
   *
   * 42900007 concurrent put or delete 会对**同一对象**的连续写删生效，
   * 用户刚上传完立刻删除、或连续删同一路径时会遇到。它是瞬时锁，
   * 退避重试即可，不能直接抛给用户。
   */
  async deleteKeys(keys, { async = false } = {}) {
    for (const key of keys) {
      const k = String(key || '').replace(/^\/+/, '')
      if (!k) continue
      try {
        await retryTransient(() => this._request('DELETE', k, async ? { headers: { 'X-Upyun-Async': 'true' } } : {}))
      } catch (err) {
        // 404 表示对象已不存在，删除是幂等的
        if (err instanceof CloudHttpError && err.status === 404) continue
        throw err
      }
    }
  }

  /**
   * 同步删除空目录。
   *
   * 路径**必须带结尾斜杠**：又拍云的目录是独立对象，官方 REST API 的删除目录
   * 请求形如 `DELETE /<service>/<dir>/`；去掉斜杠后服务端会把它当文件处理，
   * 返回 404 / 40400001。旧实现去掉了斜杠并静默忽略 404，于是「提示删除成功、
   * 刷新后空文件夹还在」。异步删除有延迟，删目录也必须走同步。
   */
  async deleteDir(key) {
    const k = String(key || '').replace(/^\/+/, '')
    if (!k) return
    const dirKey = k.endsWith('/') ? k : k + '/'
    try { await retryTransient(() => this._request('DELETE', dirKey)) }
    catch (err) { if (!(err instanceof CloudHttpError && err.status === 404)) throw err }
  }

  /** 服务端复制 / 移动：PUT 目标路径 + 源路径头，Content-Length 固定 0。 */
  async copyKeys(pairs, { removeSource = false } = {}) {
    for (const [from, to] of pairs) {
      const headers = { 'Content-Length': '0', 'X-Upyun-Metadata-Directive': 'copy' }
      headers[removeSource ? 'X-Upyun-Move-Source' : 'X-Upyun-Copy-Source'] = this._uri(from)
      await this._request('PUT', to, { headers, contentLength: 0 })
    }
  }

  /**
   * 单次 PUT 上传。body 可为 Buffer / Readable / null，length 必须精确等于实际字节数，
   * 由调用方通过 Content-Length 保证（又拍云不接受 chunked）。
   */
  async putSingle(key, body, length, mime = 'application/octet-stream') {
    return this._request('PUT', key, {
      headers: { 'Content-Type': mime }, contentLength: length, body
    })
  }

  /** 初始化并行式断点续传，返回服务端分配的 X-Upyun-Multi-Uuid。 */
  async initiateMultipart(key, size, mime = 'application/octet-stream') {
    const init = await this._request('PUT', key, {
      headers: {
        'X-Upyun-Multi-Stage': 'initiate',
        'X-Upyun-Multi-Disorder': 'true',
        'X-Upyun-Multi-Length': String(size),
        'X-Upyun-Multi-Part-Size': String(UPYUN_PART_SIZE),
        'X-Upyun-Multi-Type': mime
      },
      contentLength: 0
    })
    const uuid = init.headers['x-upyun-multi-uuid']
    if (!uuid) throw new Error('又拍云断点续传初始化失败：未返回 X-Upyun-Multi-Uuid')
    return uuid
  }

  /** 上传一个分片；partId 从 0 递增，服务端允许乱序但我们仍按序发送。 */
  async uploadPart(key, uuid, partId, chunk) {
    return this._request('PUT', key, {
      headers: {
        'X-Upyun-Multi-Stage': 'upload',
        'X-Upyun-Multi-Uuid': uuid,
        'X-Upyun-Part-Id': String(partId)
      },
      contentLength: chunk.length,
      body: chunk
    })
  }

  /** 中止未完成的分片任务；服务端 24 小时后才自动清理，主动 abort 可立刻释放。 */
  async abortMultipart(key, uuid) {
    if (!uuid) return
    try {
      await this._request('PUT', key, {
        headers: { 'X-Upyun-Multi-Stage': 'abort', 'X-Upyun-Multi-Uuid': uuid },
        contentLength: 0
      })
    } catch { /* 清理失败不影响原始错误 */ }
  }

  /** 完成断点续传；失败时中止半成品任务。 */
  async completeMultipart(key, uuid) {
    try {
      return await this._request('PUT', key, {
        headers: { 'X-Upyun-Multi-Stage': 'complete', 'X-Upyun-Multi-Uuid': uuid },
        contentLength: 0
      })
    } catch (err) {
      // 这里必须用 abort 而不是 deleteDir：对象尚未完成，删除文件没有意义，
      // 而且 deleteDir 会补斜杠，把文件路径当目录请求，永远得到 404。
      await this.abortMultipart(key, uuid)
      throw err
    }
  }

  /** 流式下载；Range 由服务端支持，返回 206。 */
  async download(key, { start, end } = {}) {
    const headers = {}
    if (Number.isInteger(start) && Number.isInteger(end)) headers.Range = `bytes=${start}-${end}`
    return this._request('GET', key, { headers, streamResponse: true, okCodes: [200, 206] })
  }

  /** 公开空间且绑定了域名时可生成明文直链；私有空间返回 null，由服务端代理下载。 */
  publicUrl(key) {
    if (!this.publicAccess || !this.domain) return null
    const encodedKey = key.split('/').map(s => encodeURIComponent(s)).join('/')
    return `${this.scheme}//${this.domain}/${encodedKey}`
  }

  /**
   * 连接探测：列举根目录 + 一次真实写入 / 回读 / 删除。
   *
   * 只做只读列举是不够的：又拍云操作员权限分「可读取 / 可写入 / 可删除」，
   * 只读操作员能列目录、能下载，但上传必定 40100017。
   *
   * 删除判定必须精确。官方 REST API：删除成功 200、删除不存在的对象
   * 404 / 40400001、缺「可删除」401 / 40100017。旧实现写成
   * `try { DELETE } catch { deletable = false }`，把 404（刚上传对象的可见性
   * 延迟 / 已被清理）、5xx、超时统统当成「操作员没有可删除权限」；而正式删除
   * 路径 deleteKeys() 对 404 是忽略的，于是用户在网盘里删得掉文件，测试连接
   * 却一直误报。现在只在明确的权限拒绝时才下结论，其余情况回传可诊断的错误。
   *
   * 结果里带 probeVersion 与 deleteProbe（真实状态码 / 业务码）：面板会把它们
   * 一并显示，用户能一眼看出「跑的是不是修好的版本」以及服务端到底回了什么。
   *
   * v4 起：同一 key 上「刚 PUT 完立刻 DELETE」会撞又拍云的并发写锁
   * （42900007 concurrent put or delete，官方对同一对象的连续写删有限制）。
   * 这既不是权限问题也不是代码错误，用户网盘里删文件是正常的。现在先补足
   * 最小间隔，再退避重试；真的一直被锁也只是提示「稍后重试」，绝不说缺权限。
   */
  /**
   * FORM API 直传票据：服务端只生成 policy 与 authorization，文件字节由浏览器
   * 以 multipart/form-data 直接发到又拍云，不经过本服务器。
   * 签名串按官方文档：POST&/服务名&Date&Policy&（Content-MD5 留空）。
   */
  formUploadTicket(key, { size = 0, mime = 'application/octet-stream', expires = 1800 } = {}) {
    const date = new Date().toUTCString()
    const saveKey = '/' + String(key).replace(/^\/+/, '')
    const params = {
      bucket: this.service,
      'save-key': saveKey,
      expiration: String(Math.floor(Date.now() / 1000) + expires),
      date,
      'content-type': mime || 'application/octet-stream'
    }
    // content-length 必须始终写进 policy：否则浏览器端声明的 size 可以任意小，
    // 实际却上传更大的文件。又拍会按 policy 里的长度校验请求，超限直接拒绝。
    // file 字段必须是最后一个表单字段。
    params['content-length'] = String(Math.max(0, Number(size) || 0))
    const policy = Buffer.from(JSON.stringify(params), 'utf8').toString('base64')
    // URI 必须与浏览器 POST 的路径一致（服务名，不含 API 域名）。
    const signature = hmacSha1(this.passwordMd5, formSignText(`/${this.service}`, date, policy))
    return {
      url: `${this.scheme}//${this.apiHost}/${encodeURIComponent(this.service)}`,
      fields: { policy, authorization: `UPYUN ${this.operator}:${signature}` },
      fileField: 'file',
      fileName: String(key).split('/').pop() || 'file',
      mime: params['content-type']
    }
  }

  async probe() {
    const { entries } = await this.listDir('')
    const result = {
      probeVersion: PROBE_VERSION,
      service: this.service,
      objects: entries.length,
      writable: false,
      readable: false,
      deleteStatus: 'unknown',   // ok 已验证 | denied 明确缺权限 | unknown 未能判定
      deletable: null,           // 对应 true / false / null（未能验证，不等于无权限）
      deleteRetryable: false,    // 因并发锁 / 5xx 等瞬时原因未验证，重试一次多半就好
      deleteError: '',
      deleteProbe: null,         // { method, key, status, code, attempts } —— 供面板回显诊断
      probeError: ''
    }
    // 随机名避免多次测试并发时互相覆盖；写入位置跟随对象前缀，兼容仅授权子目录的操作员
    const key = `${this.probePrefix}.clouddrive-probe-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
    const payload = Buffer.from('clouddrive connectivity probe', 'utf8')

    let putAt = 0
    try {
      await this.putSingle(key, payload, payload.length, 'text/plain')
      putAt = Date.now()
      result.writable = true
    } catch (err) {
      // 传不上去就没有继续验证的意义，保持「连接测试失败」的既有语义
      result.probeError = describeUpyunError(err) || err.message
      throw err
    }

    // PUT 后元数据可能短暂不可见，先 HEAD 轮询再 DELETE，减少 404 干扰。
    // HEAD 失败不阻断整体测试：它只说明「可读取」未验证，删除仍可继续验证。
    for (let i = 0; i < 4; i++) {
      try {
        const h = await this.head(key)
        if (h && !h.isDir && h.size === payload.length) { result.readable = true; break }
      } catch (err) {
        result.probeError = describeUpyunError(err) || err.message
        break
      }
      if (i < 3) await new Promise(r => setTimeout(r, 150))
    }

    // 用与正式删除路径完全一致的同步 DELETE，保证「测出来的结果」就是「实际删除的结果」。
    //
    // 关键：PUT 与 DELETE 打的是同一个 key，间隔太短会撞上又拍云的并发写锁
    // （429 / 42900007 concurrent put or delete）。这不是权限问题，用户网盘里
    // 删文件也完全正常——所以先补足一个最小间隔，再用退避重试消化偶发锁。
    const gap = Math.max(0, 400 - (Date.now() - putAt))
    if (gap) await sleep(gap)

    const record = { method: 'DELETE', key, status: 0, code: '', attempts: 0 }
    try {
      const res = await retryTransient(() => {
        record.attempts++
        return this._request('DELETE', key)
      }, { attempts: 5, baseDelay: 200 })
      record.status = res.status
      result.deleteStatus = 'ok'
    } catch (err) {
      const status = Number(err?.status || 0)
      const text = `${String(err?.body || '')} ${String(err?.message || '')}`
      record.status = status
      record.code = (String(err?.body || '').match(/"code"\s*:\s*(\d+)/) || [])[1] || ''
      if (status === 404) {
        // 对象不存在（已被清理 / 刚上传尚未同步）：请求已通过鉴权，不是权限问题
        result.deleteStatus = 'ok'
        record.code = record.code || '40400001'
      } else if ((status === 401 || status === 403) && /40100017|user need permission/i.test(text)) {
        result.deleteStatus = 'denied'
        result.deleteError = describeUpyunError(err) || String(err.message || '').slice(0, 300)
      } else {
        // 并发锁（已在上面重试过）、5xx、超时：只能说「未能验证」，绝不能断言操作员没权限
        result.deleteStatus = 'unknown'
        result.deleteRetryable = isConcurrentConflict(err) || isTransientUpyunError(err)
        result.deleteError = describeUpyunError(err) || String(err.message || '').slice(0, 300)
      }
    }
    result.deleteProbe = record
    result.deletable = result.deleteStatus === 'ok' ? true : result.deleteStatus === 'denied' ? false : null

    // 删除未确认成功时，用正式删除路径再试一次（忽略 404），尽量不留垃圾
    if (result.deleteStatus !== 'ok') await this.deleteKeys([key]).catch(() => {})
    return result
  }
}
