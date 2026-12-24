import { api, uploadRequest, directRequest, ApiError } from './client.js'

const q = path => encodeURIComponent(path)

export const authApi = {
  login: (username, password, captcha) => api('/api/auth/login', {
    method: 'POST', skipAuth: true,
    body: { username, password, captchaId: captcha?.id, captchaCode: captcha?.code }
  }),
  captcha: () => api('/api/auth/captcha', { skipAuth: true }),
  passwordInfo: () => api('/api/auth/password'),
  changePassword: (currentPassword, newPassword) => api('/api/auth/password', {
    method: 'POST', body: { currentPassword, newPassword }
  }),
  revertPassword: currentPassword => api('/api/auth/password/revert', {
    method: 'POST', body: { currentPassword }
  }),
  logout: () => api('/api/auth/logout', { method: 'POST' }),
  me: () => api('/api/auth/me'),
  unlockFolder: (path, password, target) => api('/api/auth/folders/unlock', { method: 'POST', body: { path, password, target } }),
  encryptFolder: (path, password) => api('/api/auth/folders/encrypt', { method: 'POST', body: { path, password } }),
  decryptFolder: (path, password) => api('/api/auth/folders/decrypt', { method: 'POST', body: { path, password } })
}

export const filesApi = {
  list: (path, showHidden = false, fresh = false) => api(`/api/files?path=${q(path)}&showHidden=${showHidden ? 1 : 0}${fresh ? '&fresh=1' : ''}`),
  stat: path => api(`/api/files/stat?path=${q(path)}`),
  properties: path => api(`/api/files/properties?path=${q(path)}`),
  mkdir: (path, name) => api('/api/files/mkdir', { method: 'POST', body: { path, name } }),
  rename: (path, name) => api('/api/files/rename', { method: 'POST', body: { path, name } }),
  checkDelete: paths => api('/api/files/delete-check', { method: 'POST', body: { paths } }),
  remove: (paths, permanent) => api('/api/files/delete', { method: 'POST', body: { paths, permanent } }),
  trash: () => api('/api/files/trash'),
  trashAction: (action, ids) => api('/api/files/trash/' + action, { method: 'POST', body: { ids } }),
  move: (paths, target) => api('/api/files/move', { method: 'POST', body: { paths, target } }),
  copy: (paths, target) => api('/api/files/copy', { method: 'POST', body: { paths, target } }),
  hide: (paths, hidden) => api('/api/files/hide', { method: 'POST', body: { paths, hidden } }),
  text: path => api(`/api/text?path=${q(path)}`),
  uploadTicket: body => api('/api/upload/ticket', { method: 'POST', body }),
  uploadTicketComplete: body => api('/api/upload/ticket/complete', { method: 'POST', body }),
  uploadTicketTouch: ticketId => api('/api/upload/ticket/touch', { method: 'POST', body: { ticketId } }),
  uploadTicketRefresh: ticketId => api('/api/upload/ticket/refresh', { method: 'POST', body: { ticketId } }),
  uploadInit: body => api('/api/upload/init', { method: 'POST', body }),
  uploadStatus: uploadId => api(`/api/upload/status?uploadId=${q(uploadId)}`),
  uploadComplete: uploadId => api('/api/upload/complete', { method: 'POST', body: { uploadId } }),
  uploadCancel: uploadId => api(`/api/upload/${q(uploadId)}`, { method: 'DELETE' })
}

/** 全局搜索：服务端实时扫描存储，key 名与路径均为虚拟路径。 */
export const searchApi = {
  query: (keyword, { limit = 30, path = '/', showHidden = false } = {}) =>
    api(`/api/search?q=${q(keyword)}&limit=${limit}&path=${q(path)}&showHidden=${showHidden ? 1 : 0}`),
  invalidate: () => api('/api/search/invalidate', { method: 'POST' })
}

export const siteApi = {
  site: () => api('/api/config/site')
}

/** 全量站点配置（SQLite 存储）：保存后立即热生效，无需重启服务。 */
export const settingsApi = {
  get: () => api('/api/config/all'),
  deployment: () => api('/api/config/deployment'),
  /**
   * expectedRevision 来自打开面板时读到的 revision。服务端发现配置已被别的页面改过时
   * 返回 409 SETTINGS_CONFLICT，避免两个窗口静默互相覆盖。旧调用不传则照常保存。
   */
  save: (values, expectedRevision = null) => api('/api/config/all', {
    method: 'PUT',
    ...(expectedRevision != null ? { headers: { 'If-Match': String(expectedRevision) } } : {}),
    body: { values, ...(expectedRevision != null ? { expectedRevision } : {}) }
  }),
  reset: () => api('/api/config/all/reset', { method: 'POST', body: {} })
}

/** ONLYOFFICE Document Server 在线预览（只读）：地址与 JWT 密钥在站点设置里可动态修改。 */
export const officeApi = {
  settings: () => api('/api/office/settings'),
  config: path => api(`/api/office/config?path=${q(path)}`),
  test: url => api('/api/office/test', { method: 'POST', body: { url } }),
  // 传空字符串表示清除。密钥只写不读，响应里只返回是否已配置。
  setJwt: secret => api('/api/office/jwt', { method: 'POST', body: { secret } })
}

// SQLite 数据库下载与恢复
export const backupApi = {
  list: () => api('/api/config/backup/databases'),
  create: () => api('/api/config/backup/databases', { method: 'POST' }),
  download: name => api(`/api/config/backup/databases/${q(name)}`, { raw: true }),
  remove: name => api(`/api/config/backup/databases/${q(name)}`, { method: 'DELETE' }),
  restoreDatabase: file => api('/api/config/backup/database', {
    method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' }
  }),
}

/** 网页端阿里云 OSS 动态配置：同样存于 SQLite，独立接口供快捷面板使用。 */
export const ossApi = {
  get: () => api('/api/config/oss'),
  save: body => api('/api/config/oss', { method: 'PUT', body }),
  test: body => api('/api/config/oss/test', { method: 'POST', body }),
  /** 浏览桶内目录：body = { path, ...当前表单值 }，用于「选择根路径」 */
  browse: body => api('/api/config/oss/browse', { method: 'POST', body }),
  remove: () => api('/api/config/oss', { method: 'DELETE' })
}

/** 网页端腾讯云 COS 动态配置：接口形态与 OSS 一致，两块云存储可并存。 */
export const cosApi = {
  get: () => api('/api/config/cos'),
  save: body => api('/api/config/cos', { method: 'PUT', body }),
  test: body => api('/api/config/cos/test', { method: 'POST', body }),
  browse: body => api('/api/config/cos/browse', { method: 'POST', body }),
  remove: () => api('/api/config/cos', { method: 'DELETE' })
}

/** 网页端七牛云 KODO 动态配置：服务端内置 REST 客户端，无需安装 SDK。 */
export const kodoApi = {
  get: () => api('/api/config/kodo'),
  save: body => api('/api/config/kodo', { method: 'PUT', body }),
  test: body => api('/api/config/kodo/test', { method: 'POST', body }),
  browse: body => api('/api/config/kodo/browse', { method: 'POST', body }),
  remove: () => api('/api/config/kodo', { method: 'DELETE' })
}

/** 网页端又拍云 USS 动态配置：接口形态与 KODO 一致。 */
export const ussApi = {
  get: () => api('/api/config/uss'),
  save: body => api('/api/config/uss', { method: 'PUT', body }),
  test: body => api('/api/config/uss/test', { method: 'POST', body }),
  browse: body => api('/api/config/uss/browse', { method: 'POST', body }),
  remove: () => api('/api/config/uss', { method: 'DELETE' })
}

export const shareApi = {
  link: (path, type = 'permanent', expires = null) => api('/api/share/link', { method: 'POST', body: { path, type, expires } }),
  qr: (url, size) => api(`/api/share/qr?url=${q(url)}&size=${size || ''}`)
}

/**
 * 免登录下载链接：管理员对单个文件签发，任何人拿到 /fd/<token> 即可下载，
 * 不需要账号、Cookie 或提取码。可设置有效期，也能随时撤销。
 */
export const downloadLinksApi = {
  /** expiresIn 为秒数；'forever' 或 null 表示永久有效 */
  create: (path, expiresIn = null) => api('/api/share/download-link', { method: 'POST', body: { path, expiresIn } }),
  list: path => api(`/api/share/download-links?path=${q(path)}`),
  revoke: id => api(`/api/share/download-links/${q(id)}`, { method: 'DELETE' }),
  /** CDN 直链描述（只读）：自定义域名优先；本地返回 available=false */
  cdn: (path, expiresIn = null) => api(`/api/share/cdn-link?path=${q(path)}&expiresIn=${q(expiresIn ?? '')}`)
}

/**
 * 分享记录（类百度网盘）：可管理的分享 = 短链 /s/<id> + 提取码 + 有效期。
 * 与 shareApi.link 的直链不同，记录能改码、续期、取消并统计浏览量。
 */
export const shareRecordsApi = {
  list: ({ keyword = '', status = 'all', sort = 'created', dir = 'desc', page = 1, pageSize = 50 } = {}) =>
    api(`/api/shares?keyword=${q(keyword)}&status=${q(status)}&sort=${q(sort)}&dir=${q(dir)}&page=${page}&pageSize=${pageSize}`),
  create: body => api('/api/shares', { method: 'POST', body }),
  update: (id, body) => api(`/api/shares/${q(id)}`, { method: 'PATCH', body }),
  remove: id => api(`/api/shares/${q(id)}`, { method: 'DELETE' }),
  removeMany: ids => api('/api/shares/batch-delete', { method: 'POST', body: { ids } })
}

/** 访客端：分享页在未登录状态下也能用，因此全部 skipAuth。 */
export const publicShareApi = {
  get: id => api(`/api/public/shares/${q(id)}`, { skipAuth: true }),
  verify: (id, code) => api(`/api/public/shares/${q(id)}/verify`, { method: 'POST', body: { code }, skipAuth: true }),
  list: (id, path = '') => api(`/api/public/shares/${q(id)}/list?path=${q(path)}`, { skipAuth: true })
}

/**
 * 文件收集：生成免登录的提交入口，对方不需要账号即可上传到指定目录。
 * 与分享相反——分享把文件送出去，收集把文件收进来。
 */
export const collectsApi = {
  list: ({ keyword = '', status = 'all', page = 1, pageSize = 50 } = {}) =>
    api(`/api/collects?keyword=${q(keyword)}&status=${q(status)}&page=${page}&pageSize=${pageSize}`),
  create: body => api('/api/collects', { method: 'POST', body }),
  update: (id, body) => api(`/api/collects/${q(id)}`, { method: 'PATCH', body }),
  remove: id => api(`/api/collects/${q(id)}`, { method: 'DELETE' }),
  items: (id, { page = 1, pageSize = 50 } = {}) =>
    api(`/api/collects/${q(id)}/items?page=${page}&pageSize=${pageSize}`)
}

/** 收集页访客端：只读信息 + 访问码校验，上传走 uploadToCollect 的原始字节通道。 */
export const publicCollectApi = {
  get: id => api(`/api/public/collects/${q(id)}`, { skipAuth: true }),
  verify: (id, code) => api(`/api/public/collects/${q(id)}/verify`, { method: 'POST', body: { code }, skipAuth: true })
}

/**
 * 向收集任务上传单个文件。
 * 不走 uploadRequest：那条通道会自动刷新登录态并在失败时踢回登录页，
 * 而访客本来就没有登录态，401 在这里只代表访问码失效。
 */
export function uploadToCollect(collectId, file, { note = '', onProgress, signal } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    const params = new URLSearchParams({ name: file.name })
    if (note) params.set('note', note)
    xhr.open('POST', `/api/public/collects/${q(collectId)}/upload?${params}`)
    xhr.withCredentials = true
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    xhr.setRequestHeader('X-File-Size', String(file.size))
    if (xhr.upload) xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress?.(e.total ? e.loaded / e.total : 0) }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try { resolve(JSON.parse(xhr.responseText || '{}')) } catch { resolve({}) }
        return
      }
      let err = {}
      try { err = JSON.parse(xhr.responseText).error || {} } catch { /* ignore */ }
      reject(new ApiError(err.code || 'UPLOAD_FAILED', err.message || `上传失败 (${xhr.status})`, xhr.status))
    }
    xhr.onerror = () => reject(new ApiError('NETWORK_ERROR', '网络连接中断，请检查网络后重试', 0))
    xhr.onabort = () => reject(new ApiError('ABORTED', '已取消上传', 0))
    if (signal) {
      if (signal.aborted) { xhr.abort(); return }
      signal.addEventListener('abort', () => xhr.abort(), { once: true })
    }
    xhr.send(file)
  })
}

/** 登录日志：列表（含总数/分页）与统计卡；clear 传 '30d' 或留空表示清空全部。 */
export const loginLogsApi = {
  list: ({ page = 1, pageSize = 10, result = 'all', range = 'all', keyword = '' } = {}) =>
    api(`/api/auth/login-logs?page=${page}&pageSize=${pageSize}&result=${q(result)}&range=${q(range)}&keyword=${q(keyword)}`),
  stats: () => api('/api/auth/login-logs/stats'),
  clear: before => api(`/api/auth/login-logs${before ? `?before=${q(before)}` : ''}`, { method: 'DELETE' })
}

export function rawUrl(path, { thumb = false, download = false, inline = false } = {}) {
  return `/api/raw?path=${q(path)}${thumb ? '&thumb=1' : ''}${download ? '&download=1' : ''}${inline ? '&inline=1' : ''}`
}

/**
 * 预览器专用：取回原始字节交给解析器（PDF.js）。
 *
 * 不用临时直链（/dl/...）的原因：直链响应带 Content-Disposition，浏览器会把
 * 它判定为「下载」，fetch 于是拿不到响应体（Chrome 会合成空响应并中断），
 * 预览器只能报错。这里走 inline 通道，响应只声明 Content-Type。
 */
export async function rawBytes(path) {
  const res = await api(rawUrl(path, { inline: true }), { raw: true })
  const buf = await res.arrayBuffer()
  if (!buf.byteLength) throw new ApiError('EMPTY_CONTENT', '文件内容为空或读取失败，请稍后重试', res.status)
  return buf
}

/** 需要 Authorization 的二进制内容：取回后转 blob URL，供 <img>/<audio>/pdf.js 使用。 */
export async function rawBlob(path, { thumb = false } = {}) {
  const res = await api(rawUrl(path, { thumb }), { raw: true })
  const blob = await res.blob()
  // 后端若返回 200 但内容为空（例如存储元数据异常），不要生成破图 URL，直接给出可读错误
  if (!blob.size) throw new ApiError('EMPTY_CONTENT', '文件内容为空或读取失败，请稍后重试', res.status)
  return URL.createObjectURL(blob)
}

/** 为媒体预览签发临时直链：浏览器 <video>/<audio> 可直接发 Range 请求拖拽进度。 */
export async function tempMediaUrl(path, expires = 3600) {
  const result = await shareApi.link(path, 'temp', expires)
  return result.relativeUrl
}

export function downloadPaths(paths) {
  const query = paths.map(q).join(',')
  const url = `/api/download?paths=${query}`
  // 用 fetch + blob 走 Bearer 鉴权，避免直接 location 跳转丢失 Authorization
  return api(url, { raw: true }).then(async res => {
    const disposition = res.headers.get('content-disposition') || ''
    const match = /filename\*=UTF-8''([^;]+)/i.exec(disposition)
    const filename = match ? decodeURIComponent(match[1]) : 'clouddrive.zip'
    const blob = await res.blob()
    const href = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = href; a.download = filename
    document.body.appendChild(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(href), 30000)
    return filename
  })
}

/**
 * 单文件下载：签发 5 分钟的临时直链后让浏览器直接导航。
 * 云存储会在 /dl/ 上 302 到对象存储的预签名地址（带 attachment），文件字节
 * 既不经过服务器，也不会像 fetch+blob 那样在浏览器里驻留一份完整副本。
 * 本地存储没有外链，/dl/ 依旧走服务器流式代理，行为不变。
 */
export async function downloadSingle(path) {
  const link = await shareApi.link(path, 'temp', 300)
  const base = link.relativeUrl || link.url || ''
  const a = document.createElement('a')
  a.href = `${base}${base.includes('?') ? '&' : '?'}direct=1&download=1`
  a.download = path.split('/').pop() || 'download'
  document.body.appendChild(a); a.click(); a.remove()
}

export async function uploadFile(options) {
  const { file, path, name, relative = '', conflict, onProgress, signal, onSession } = options

  // 云存储统一走直传票据：浏览器直接把字节发给对象存储，服务器不接收文件体。
  // 本地存储返回 relay，直接走中继路径。
  const ticket = await filesApi.uploadTicket({
    path, name, relative, size: file.size, mime: file.type || 'application/octet-stream', conflict
  })
  if (ticket.mode === 'skipped') return { skipped: true, path: ticket.path }
  if (ticket.mode === 'single' || ticket.mode === 'multipart') {
    return uploadDirect(ticket, file, { onProgress, signal, onSession })
  }
  return uploadRelay({ ...options, onProgress, signal, onSession })
}

/** 服务端中继上传（仅本地存储使用；云存储一律直传，失败也不回落）。 */
async function uploadRelay({ file, path, name, relative = '', conflict, chunkSize = 0, resumeId = null, onProgress, signal, onSession }) {
  if (chunkSize > 0 && file.size > chunkSize) {
    return uploadChunked({ file, path, name, relative, conflict, onProgress, signal, resumeId, onSession })
  }
  const params = new URLSearchParams({ path, name, relative })
  if (conflict) params.set('conflict', conflict)
  return uploadRequest(`/api/upload?${params}`, file, {
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Size': String(file.size) },
    onProgress: (loaded, total) => onProgress?.(total ? loaded / total : 0),
    signal
  })
}

/**
 * 直传：单文件一次请求；分片逐片 PUT 到对象存储，最后把 ETag 交回服务器合成。
 * 任一分片失败都主动取消票据，避免云端残留未完成的分片任务。
 *
 * 慢网大文件可能传几十分钟：每 2 分钟给服务端发心跳维持会话；预签名地址
 * 默认 1 小时有效，收到 401/403 时按原 uploadId 重新签发后重试当前片一次，
 * 已经传完的片不受影响（服务端保留 uploadId 与 ETag）。
 *
 * 直传失败只报错，不回落到服务器中转——否则会悄悄占满服务器带宽，违背直传的初衷。
 * 最常见的失败原因是桶没配 CORS（浏览器 OPTIONS 预检被拒，XHR status 0），
 * 此时由 directRequest 抛出明确的「跨域未配置」提示，让用户去云厂商控制台修配置。
 */
async function uploadDirect(ticket, file, { onProgress, signal, onSession } = {}) {
  let current = ticket
  let heartbeatError = null
  const heartbeat = setInterval(() => {
    filesApi.uploadTicketTouch(current.ticketId).catch(err => {
      heartbeatError = err
      clearInterval(heartbeat)
    })
  }, 120_000)
  const stopHeartbeat = () => clearInterval(heartbeat)
  if (signal) signal.addEventListener('abort', stopHeartbeat, { once: true })

  onSession?.(current.ticketId)
  const totalBytes = file.size || 1
  // 签名刷新会替换 current.parts 数组，ETag 按 index 单独保存，避免写进被丢弃的旧数组。
  const etags = new Map()
  let loaded = 0

  /** index < 0 表示单文件；签名过期时重签并重试一次。 */
  const send = async (blob, index, onSending) => {
    if (heartbeatError) throw heartbeatError
    const isPart = index >= 0
    const target = isPart ? current.parts?.[index] : current
    if (isPart && !target) throw new ApiError('TICKET_CHANGED', '直传票据已变化，请重新上传')
    const opts = {
      method: isPart ? (current.method || 'PUT') : current.method,
      headers: target.headers || current.headers,
      onProgress: onSending,
      signal
    }
    if (!isPart) {
      opts.fields = current.fields
      opts.fileField = current.fileField
      opts.fileName = current.fileName || file.name
    }
    try {
      return await directRequest(target.url, blob, opts)
    } catch (err) {
      if (err.status !== 401 && err.status !== 403) throw err
      // 401/403 可能是签名过期，也可能是权限被撤销；重签后仍失败就如实抛错。
      const fresh = await filesApi.uploadTicketRefresh(current.ticketId)
      current = { ...current, ...fresh }
      const retry = isPart ? current.parts?.[index] : current
      return directRequest(retry.url, blob, { ...opts, headers: retry.headers || current.headers })
    }
  }

  try {
    if (current.mode !== 'multipart') {
      const blob = file.slice(0, file.size || undefined)
      await send(blob, -1, done => onProgress?.(Math.min(1, done / totalBytes)))
    } else {
      // 3 路并发：服务端按 index 收集、乱序无关；串行上传时单文件几十片会把慢网
      // 的往返延迟累加成几分钟。某片失败时停止派发新片，正在传的片最多再完成 2 个。
      const queue = [...current.parts]
      let cursor = 0
      let failed = false
      const worker = async () => {
        while (!failed && cursor < queue.length) {
          const part = queue[cursor++]
          if (signal?.aborted) throw new ApiError('ABORTED', '上传已取消')
          const start = part.index * current.partSize
          const blob = file.slice(start, Math.min(file.size, start + current.partSize))
          const res = await send(blob, part.index, done => onProgress?.(Math.min(1, (loaded + done) / totalBytes)))
          etags.set(part.index, res.etag)
          if (!res.etag) {
            throw new ApiError('ETAG_NOT_EXPOSED', '对象存储没有返回分片 ETag：请在存储桶跨域（CORS）规则中暴露 ETag 响应头后重试')
          }
          loaded += blob.size
          onProgress?.(Math.min(1, loaded / totalBytes))
        }
      }
      await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker)).catch(err => {
        failed = true
        throw err
      })
    }
    const result = await filesApi.uploadTicketComplete({
      ticketId: current.ticketId,
      parts: current.parts?.map(p => ({ index: p.index, etag: etags.get(p.index) })) || []
    })
    onSession?.(null)
    return result
  } catch (err) {
    await filesApi.uploadCancel(current.ticketId).catch(() => {})
    onSession?.(null)
    // 不回落中转：直传失败就如实报错，由 directRequest 给出 CORS / 签名等具体提示。
    throw err
  } finally {
    stopHeartbeat()
  }
}

async function uploadChunked({ file, path, name, relative = '', conflict, onProgress, signal, resumeId, onSession }) {
  let uploadId = resumeId
  let status = null
  if (uploadId) {
    try { status = await filesApi.uploadStatus(uploadId) } catch { uploadId = null }
  }
  if (!uploadId) {
    const init = await filesApi.uploadInit({ path, name, relative, size: file.size, conflict })
    uploadId = init.uploadId
    status = init
    onSession?.(uploadId)
  }
  const cs = status.chunkSize
  const total = status.totalChunks
  const done = new Set(status.uploaded || [])
  onProgress?.(done.size / total)
  // 本地中继分片同样并发 3 路；服务端按 index 写入 .part，天然支持乱序到达。
  const pending = Array.from({ length: total }, (_, i) => i).filter(i => !done.has(i))
  let cursor = 0
  let failed = false
  const worker = async () => {
    while (!failed && cursor < pending.length) {
      const i = pending[cursor++]
      if (signal?.aborted) throw new ApiError('ABORTED', '上传已取消')
      const blob = file.slice(i * cs, Math.min(file.size, (i + 1) * cs))
      await uploadRequest(`/api/upload/chunk?uploadId=${q(uploadId)}&index=${i}`, blob, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        signal
      })
      done.add(i)
      onProgress?.(done.size / total)
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, pending.length) }, worker)).catch(err => {
    failed = true
    throw err
  })
  const result = await filesApi.uploadComplete(uploadId)
  onSession?.(null)
  return result
}

export { ApiError }
