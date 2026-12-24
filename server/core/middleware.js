/**
 * 全局 HTTP 中间件：请求 ID 追踪、CORS、安全响应头、错误处理、Range 解析等。
 * 这些中间件在 app.js 中按固定顺序装配，对所有请求生效（含未被路由命中的 404）。
 */
import crypto from 'node:crypto'
import { requestContext, logger } from './logger.js'
import { AppError, normalizeError, NotFoundError } from './errors.js'

export function requestIdMiddleware(req, res, next) {
  const requestId = req.headers['x-request-id'] || crypto.randomUUID()
  res.setHeader('X-Request-Id', requestId)
  requestContext.run(requestId, () => {
    const started = Date.now()
    res.on('finish', () => {
      logger.info('http', {
        method: req.method,
        path: req.originalUrl.split('?')[0],
        status: res.statusCode,
        durationMs: Date.now() - started,
        ip: req.ip
      })
    })
    next()
  })
}

/** CORS 使用显式来源白名单，生产环境禁止通配符。 */
/** 取 URL 的 host（含端口）；非法 URL 返回空串，避免异常影响请求链路。 */
function hostOf(value) {
  try { return new URL(String(value)).host } catch { return '' }
}

export function corsMiddleware(getConfig) {
  return (req, res, next) => {
    const origin = req.headers.origin
    if (!origin) return next() // 同源 GET 与非浏览器请求不带 Origin
    const cfg = getConfig()
    const allowed = new Set([
      ...(cfg.server.corsOrigins || []),
      ...(cfg.nodeEnv !== 'production' ? ['http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:5052', 'http://127.0.0.1:5052'] : [])
    ])
    // 同一服务的不同主机名（含自定义 BASE_URL）自动视为同源
    const reqHost = String(req.get('host') || '')
    const selfOrigin = `${req.protocol}://${reqHost}`
    if (origin === selfOrigin) {
      allowed.add(origin)
    } else if (reqHost && hostOf(origin) === reqHost) {
      // 反向代理最常见的一种漏配：Nginx 转了 Host（或用了 $host），但没有 X-Forwarded-Proto，
      // 或后端没开 TRUST_PROXY，于是 req.protocol 永远是 http，https 页面同源 POST 被判成跨站，
      // 表现为「页面能打开、一提交登录就 请求来源未被允许」。
      // 主机名一致即同源：CORS 防的是其它站点，不是协议降级。
      allowed.add(origin)
    }
    if (!allowed.has(origin)) {
      logger.warn('CORS 拒绝来源', {
        origin,
        host: reqHost,
        protocol: req.protocol,
        forwardedHost: req.headers['x-forwarded-host'] || null,
        forwardedProto: req.headers['x-forwarded-proto'] || null,
        hint: '若来自反向代理，请确认 proxy_set_header Host $host 且后端 TRUST_PROXY=true'
      })
      return res.status(403).json({ error: { code: 'CORS_DENIED', message: '请求来源未被允许' } })
    }
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
    res.setHeader('Access-Control-Allow-Credentials', 'true')
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, X-Request-Id, Range, X-File-Size, X-Upload-Id, X-Chunk-Index')
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, Content-Range, Accept-Ranges, X-Request-Id')
    if (req.method === 'OPTIONS') return res.sendStatus(204)
    next()
  }
}

/**
 * 安全响应头。用工厂形式注入 getConfig，避免中间件层反向依赖配置模块造成循环引用。
 * ONLYOFFICE 的 api.js 由外部 Document Server 加载、编辑器又是一个跨站 iframe，
 * 因此 script-src / frame-src 必须动态放行当前配置的 Document Server origin；
 * 地址在网页端改动后热重载即时生效，无需重启。
 */
export function securityHeaders(getConfig) {
  return (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'SAMEORIGIN')
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    // 私有网盘默认不欢迎搜索引擎：分享页与直链一旦被收录，提取码之外的目录信息
    // （文件名、分享标题）就会长期留存在搜索结果里且无法快速清除。
    // 这是响应头层面的兜底，配合 /robots.txt 的 Disallow: / 一起生效。
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet')
    // 文档预览要放行的外部来源按引擎区分：
    //   ONLYOFFICE  — 父页面直接加载它的 api.js / 样式 / 字体，因此 script/style/font/frame 都要放行；
    //   kkFileView  — 只用 iframe 呈现整页，只需 frame-src；
    //   微软在线预览 — 同样只用 iframe，且它内部会跳子域，放行通配子域。
    // 未启用（或公共服务的同意未勾选）时一律不放行，避免"配置了就等于允许外发"。
    const scriptOrigins = []
    const frameOrigins = []
    try {
      const preview = getConfig()?.preview || {}
      const raw = String(preview.officeEngine || '').toLowerCase()
      const engine = ['onlyoffice', 'kkfileview', 'microsoft'].includes(raw) ? raw : 'onlyoffice'
      if (preview.onlyOfficeEnabled === true) {
        const push = (value, bucket) => {
          try {
            const u = new URL(String(value || ''))
            if (/^https?:$/.test(u.protocol)) bucket.push(u.origin)
          } catch { /* 非法地址不放行 */ }
        }
        if (engine === 'onlyoffice') {
          push(preview.onlyOfficeUrl, scriptOrigins)
          push(preview.onlyOfficeUrl, frameOrigins)
        } else if (engine === 'kkfileview') {
          push(preview.kkFileViewUrl, frameOrigins)
        } else {
          frameOrigins.push('https://view.officeapps.live.com', 'https://*.officeapps.live.com')
        }
      }
    } catch { /* 配置非法时不放行任何外部来源 */ }
    const scriptSrc = scriptOrigins.length ? ` ${scriptOrigins.join(' ')}` : ''
    const frameSrc = frameOrigins.length ? ` ${frameOrigins.join(' ')}` : ''
    // 前端模板由 Vite 预编译，运行时不需要 unsafe-inline / unsafe-eval；移除后可阻断
    // 被内联执行的上传文件用 eval 绕过限制。样式仍保留 unsafe-inline（Vue 动态样式需要）。
    // connect-src 禁止明文 http：直传、预览请求一律走 HTTPS，避免混合内容与令牌泄露。
    res.setHeader('Content-Security-Policy', [
      "default-src 'self'",
      `script-src 'self' blob:${scriptSrc}`,
      `style-src 'self' 'unsafe-inline'${scriptSrc}`,
      "img-src 'self' data: blob: http: https:",
      "media-src 'self' blob: data: http: https:",
      `font-src 'self' data:${scriptSrc}`,
      "connect-src 'self' https: wss:",
      "worker-src 'self' blob:",
      `frame-src 'self' blob:${frameSrc}`,
      "object-src 'none'",
      "base-uri 'self'"
    ].join('; '))
    next()
  }
}

export function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)
}

export function notFoundHandler(req, res) {
  res.status(404).json({ error: new NotFoundError('接口不存在').toJSON() })
}

export function errorHandler(err, req, res, _next) {
  const normalized = normalizeError(err)
  if (normalized.status >= 500) {
    logger.error('请求处理失败', {
      code: normalized.code,
      message: normalized.message,
      internal: err?.message,
      stack: process.env.NODE_ENV === 'development' ? err?.stack : undefined
    })
  } else {
    logger.warn('请求被拒绝', { code: normalized.code, message: normalized.message })
  }
  if (res.headersSent) return
  const body = { error: normalized.toJSON() }
  // 版本冲突时把服务端当前 revision 放到响应体顶层，供前端重新加载后再保存
  if (normalized.revision !== undefined) body.revision = normalized.revision
  res.status(normalized.status).json(body)
}

export function parseRangeHeader(value, total) {
  if (!value) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(value).trim())
  if (!m) return null
  let start, end
  if (m[1] === '') {
    const suffix = Number(m[2])
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    start = Math.max(0, total - suffix)
    end = total - 1
  } else {
    start = Number(m[1])
    end = m[2] === '' ? total - 1 : Number(m[2])
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) return { unsatisfiable: true }
  return { start, end: Math.min(end, total - 1) }
}

export function requireFields(body, fields) {
  for (const f of fields) {
    if (body?.[f] === undefined || body?.[f] === null || body?.[f] === '') {
      throw new AppError('BAD_REQUEST', `缺少必填参数: ${f}`, 400)
    }
  }
}
