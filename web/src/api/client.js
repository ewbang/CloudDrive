import { reactive } from 'vue'

/**
 * ============================================================================
 *  API 请求封装（client.js）
 * ============================================================================
 * 统一封装两类请求：api()（fetch，用于普通 JSON 接口）与 uploadRequest()（XHR，
 * 因为 fetch 暂不能暴露 upload.onprogress，大文件上传进度必须走 XHR）。
 *
 * 本文件与上传性能优化相关的关键设计：429 自动退避重试。
 * ── 为什么 429 重试是安全的 ────────────────────────────────────────────────
 * 429 表示请求被限流器【挡下、未执行】，因此重试不会改变任何服务端状态，不依赖
 * 接口幂等性。批量上传（文件夹上传的 mkdir / 列表刷新 / 分片上传等）在限流下靠
 * 这里自动让路：若服务端返回 Retry-After 或 RateLimit-Reset 则按它等待，否则走
 * 指数退避（1s→2s→4s→8s，封顶 8s）+ 0~500ms 随机抖动，避免并发任务同一时刻齐齐
 * 重试形成「重试风暴」。普通接口最多重试 3 次，上传（更易撞限流）最多 5 次。
 *
 * 401 则走另一条路：尝试用 httpOnly 刷新令牌续期一次（refreshToken），失败才清空
 * 令牌并触发 onAuthLost。FOLDER_LOCKED 不重试刷新（应弹密码框）。
 * ============================================================================
 */

export class ApiError extends Error {
  constructor(code, message, status = 0, details = null) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
    this.details = details
  }
}

/** 访问令牌只保存在内存中；刷新令牌是 httpOnly session Cookie，关闭浏览器即失效。 */
const session = reactive({ token: null })
let onAuthLost = null

/**
 * 限流退避的可视状态。
 *
 * 自动退避本身是对的，但静默等待会让用户以为「卡死了」——上传到第 N 个文件突然没反应，
 * 只能靠数文件个数猜原因。这里把等待时长暴露出来，由上传面板显示。
 */
export const rateLimitState = reactive({ waiting: false, waitSeconds: 0, until: 0, hits: 0 })
let rateLimitTimer = null

function markRateLimited(waitMs) {
  rateLimitState.waiting = true
  rateLimitState.waitSeconds = Math.max(1, Math.round(waitMs / 1000))
  rateLimitState.until = Date.now() + waitMs
  rateLimitState.hits++
  clearTimeout(rateLimitTimer)
  rateLimitTimer = setTimeout(() => {
    rateLimitState.waiting = false
    rateLimitState.waitSeconds = 0
  }, waitMs + 300)
}

export function setAuthLostHandler(fn) { onAuthLost = fn }
export function getToken() { return session.token }
export function setToken(token) { session.token = token }
export function clearToken() { session.token = null }
export const authSession = session

async function readError(res) {
  let data = {}
  try { data = await res.json() } catch { /* ignore */ }
  const e = data?.error || {}
  return new ApiError(e.code || 'HTTP_ERROR', e.message || `请求失败 (${res.status})`, res.status, e.details || null)
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

/**
 * 429（限流）后的退避时长。优先级：
 * 1) Retry-After（秒）—— 服务端明确告知；
 * 2) RateLimit: ... reset=N（draft-7，窗口剩余秒数）；
 * 3) 指数退避 1s/2s/4s/8s（封顶 8s）+ 0~500ms 抖动，避免并发任务同一时刻齐齐重试。
 * 批量上传（尤其文件夹）会产生大量请求，撞到全局限流时靠这里自动让路，而不是直接失败。
 */
function rateLimitDelayMs(attempt, getHeader) {
  const retryAfter = Number(getHeader?.('retry-after'))
  if (retryAfter > 0) return Math.min(retryAfter, 30) * 1000
  const m = /reset=(\d+)/.exec(getHeader?.('ratelimit') || '')
  if (m) return Math.min(Number(m[1]) + 1, 30) * 1000
  const base = Math.min(1000 * 2 ** attempt, 8000)
  return base + Math.floor(Math.random() * 500)
}

let refreshPromise = null
export async function refreshToken() {
  if (!refreshPromise) {
    refreshPromise = (async () => {
      const res = await fetch('/api/auth/refresh', { method: 'POST', credentials: 'same-origin' })
      if (!res.ok) throw await readError(res)
      const data = await res.json()
      setToken(data.accessToken)
      return data.accessToken
    })().finally(() => { refreshPromise = null })
  }
  return refreshPromise
}

export async function bootstrapSession() {
  try { await refreshToken(); return true }
  catch { clearToken(); return false }
}

export async function login(username, password, captcha = {}) {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({
      username, password,
      captchaId: captcha.id || undefined,
      captchaCode: captcha.code || undefined
    })
  })
  if (!res.ok) throw await readError(res)
  const data = await res.json()
  setToken(data.accessToken)
  return data
}

export async function logout() {
  try { await api('/api/auth/logout', { method: 'POST' }) } catch { /* ignore */ }
  clearToken()
}

/**
 * 统一请求封装：自动附加 Bearer、401 自动刷新并重试一次。
 * FOLDER_LOCKED 不触发刷新（应弹密码框）；4xx 不重试，5xx 由调用方决定是否重试。
 */
export async function api(path, options = {}) {
  const { method = 'GET', body, headers = {}, signal, raw = false, skipAuth = false, _retried = false, _attempt = 0 } = options
  const h = { ...headers }
  let payload = body
  // 注意：ArrayBufferView 是 Web IDL 类型名、不是 JS 全局构造函数，必须用 ArrayBuffer.isView()
  const isRawBody = typeof body === 'string' || body instanceof Blob || body instanceof ArrayBuffer || ArrayBuffer.isView(body)
  if (body !== undefined && body !== null && !isRawBody) {
    h['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  if (!skipAuth && session.token) h.Authorization = `Bearer ${session.token}`
  const res = await fetch(path, { method, headers: h, body: payload, credentials: 'same-origin', signal })

  if (res.status === 401 && !skipAuth) {
    let payload401 = {}
    try { payload401 = await res.clone().json() } catch { /* ignore */ }
    const code = payload401?.error?.code
    if (code === 'FOLDER_LOCKED') {
      const e = payload401.error || {}
      throw new ApiError('FOLDER_LOCKED', e.message || '该目录已加密', 401, e.details || null)
    }
    if (!_retried) {
      try {
        await refreshToken()
        return api(path, { ...options, _retried: true })
      } catch (err) {
        clearToken()
        onAuthLost?.()
        throw err
      }
    }
  }
  // 429 说明请求被限流器挡下、未被执行，重试是安全的（不依赖接口幂等性）。
  // 批量操作（文件夹上传的 mkdir/列表刷新等）撞限流时自动退避，最多重试 3 次。
  if (res.status === 429 && _attempt < 3) {
    const waitMs = rateLimitDelayMs(_attempt, name => res.headers.get(name))
    markRateLimited(waitMs)
    await sleep(waitMs)
    return api(path, { ...options, _attempt: _attempt + 1 })
  }
  if (!res.ok) throw await readError(res)
  if (raw) return res
  if (res.status === 204) return null
  const type = res.headers.get('content-type') || ''
  return type.includes('application/json') ? res.json() : res.text()
}

/** 上传专用：XHR 才能提供 upload.onprogress；同样支持 401 刷新重试与取消。 */
export function uploadRequest(url, blob, options = {}) {
  const { method = 'POST', headers = {}, onProgress, signal, _retried = false, _attempt = 0 } = options
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open(method, url)
    xhr.withCredentials = true
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v)
    if (!options.skipAuth && session.token) xhr.setRequestHeader('Authorization', `Bearer ${session.token}`)
    if (xhr.upload) xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress?.(e.loaded, e.total) }
    xhr.onload = async () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try { resolve(JSON.parse(xhr.responseText || '{}')) } catch { resolve({}) }
        return
      }
      // 429 未被执行，可安全重试：批量上传撞限流时退避后再传，最多 5 次。
      if (xhr.status === 429 && _attempt < 5) {
        const delay = rateLimitDelayMs(_attempt, name => xhr.getResponseHeader(name))
        markRateLimited(delay)
        setTimeout(() => {
          uploadRequest(url, blob, { ...options, _attempt: _attempt + 1 }).then(resolve, reject)
        }, delay)
        return
      }
      if (xhr.status === 401 && !options.skipAuth && !_retried) {
        try {
          await refreshToken()
          resolve(await uploadRequest(url, blob, { ...options, _retried: true }))
        } catch (err) { clearToken(); onAuthLost?.(); reject(err) }
        return
      }
      let e = {}
      try { e = JSON.parse(xhr.responseText).error || {} } catch { /* ignore */ }
      reject(new ApiError(e.code || 'UPLOAD_FAILED', e.message || `上传失败 (${xhr.status})`, xhr.status, e.details || null))
    }
    xhr.onerror = () => reject(new ApiError('NETWORK_ERROR', '网络连接中断，请检查服务是否可用', 0))
    xhr.onabort = () => reject(new ApiError('ABORTED', '上传已取消', 0))
    if (signal) {
      if (signal.aborted) { xhr.abort(); return }
      signal.addEventListener('abort', () => xhr.abort(), { once: true })
    }
    xhr.send(blob)
  })
}

/**
 * 读取直传响应里的 ETag。各厂商给法不同：
 *   - 七牛分片 v2：PUT /uploads/<id>/<n> 的响应体就是 {"etag":"...", "md5":"..."}，
 *     并没有 ETag 响应头，更没有在 CORS 里暴露它；
 *   - OSS / COS：ETag 在响应头，需要桶的 CORS Expose Headers 明确暴露才能读到。
 * 所以先读响应体，再读响应头。
 *
 * 注意：跨域请求里直接 getResponseHeader('etag') 读取未被暴露的头，即使返回 null
 * 也会让浏览器在控制台打印 "Refused to get unsafe header "etag""。先用
 * getAllResponseHeaders()（只含浏览器允许读取的头）判断存在性，避免这个噪音。
 */
export function responseETag(xhr) {
  const text = typeof xhr.responseText === 'string' ? xhr.responseText.trim() : ''
  if (text && (text.startsWith('{') || text.startsWith('['))) {
    try {
      const data = JSON.parse(text)
      const etag = data?.etag ?? data?.ETag ?? data?.data?.etag ?? data?.data?.ETag
      if (typeof etag === 'string' && etag) return etag
    } catch { /* 非 JSON 响应（如 XML 错误体），继续看响应头 */ }
  }
  const exposed = typeof xhr.getAllResponseHeaders === 'function' ? xhr.getAllResponseHeaders() : ''
  if (!/(?:^|\r?\n)etag\s*:/i.test(exposed || '')) return ''
  return xhr.getResponseHeader('ETag') || xhr.getResponseHeader('etag') || ''
}

/**
 * 直传对象存储：绝不能带上本站的 Bearer / Cookie —— 第三方域名会把令牌泄露给云厂商，
 * 而且预签名请求携带额外 Authorization 头会被判为签名不匹配。
 * 返回 ETag（分片 complete 需要），云厂商大小写不一，两种都取。
 */
export function directRequest(url, blob, { method = 'PUT', headers = {}, fields = null, fileField = 'file', fileName = 'file', onProgress, signal } = {}) {
  return new Promise((resolve, reject) => {
    // 直传地址必须是 HTTPS：生产 CSP 的 connect-src 只放行 https，明文 http 请求会被浏览器
    // 直接拦掉（控制台 "violates ... connect-src"），而 HTTPS 页面发 http 也属于混合内容。
    // 服务端已统一签发 https，这里再兜一层：旧票据、或某个 provider 漏改时不会直接卡死。
    const target = /^http:\/\//i.test(url) ? 'https://' + url.slice(7) : url
    if (target !== url) console.warn('[CloudDrive] 直传地址是明文 http，已按 HTTPS 发起：', url)
    let body = blob
    if (fields) {
      const form = new FormData()
      for (const [k, v] of Object.entries(fields)) form.append(k, v)
      // FORM API 要求 file 必须是最后一个字段
      form.append(fileField, blob, fileName)
      body = form
    }
    const xhr = new XMLHttpRequest()
    xhr.open(method, target)
    xhr.withCredentials = false
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v)
    if (xhr.upload) xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress?.(e.loaded, e.total) }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve({ etag: responseETag(xhr), status: xhr.status })
      } else {
        reject(new ApiError('DIRECT_UPLOAD_FAILED', `上传到对象存储失败 (${xhr.status})`, xhr.status))
      }
    }
    // 预签名 URL 是服务器用有效凭据签出来的，URL 本身不会连不上。浏览器只给
    // status 0 而对 CORS 拒绝又不暴露详情时，几乎必然是桶没配跨域：直接提示
    // 配置 CORS，不要笼统说「网络错误」，也不要回落中转（会占用服务器带宽）。
    xhr.onerror = () => reject(new ApiError('CORS_NOT_CONFIGURED', '跨域（CORS）未配置：请在对象存储控制台为存储桶添加跨域规则，允许当前站点来源的 PUT/POST 请求', 0))
    xhr.onabort = () => reject(new ApiError('ABORTED', '上传已取消', 0))
    if (signal) {
      if (signal.aborted) { xhr.abort(); return }
      signal.addEventListener('abort', () => xhr.abort(), { once: true })
    }
    xhr.send(body)
  })
}

/** 带 Bearer 的 SSE：EventSource 无法携带 Authorization，改用 fetch 流解析。 */
export async function openEventStream(path, { onEvent, signal } = {}) {
  const headers = { Accept: 'text/event-stream' }
  if (session.token) headers.Authorization = `Bearer ${session.token}`
  const res = await fetch(path, { headers, credentials: 'same-origin', signal })
  if (!res.ok) throw await readError(res)
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const blocks = buffer.split('\n\n')
    buffer = blocks.pop() || ''
    for (const block of blocks) {
      let event = 'message', data = ''
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim()
        else if (line.startsWith('data:')) data += line.slice(5).trim()
        else if (line.startsWith(':')) { /* heartbeat */ }
      }
      if (data) {
        try { onEvent?.(event, JSON.parse(data)) } catch { /* ignore malformed */ }
      }
    }
  }
}
