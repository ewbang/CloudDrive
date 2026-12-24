import express from 'express'
import cookieParser from 'cookie-parser'
import rateLimit from 'express-rate-limit'
import fs from 'node:fs'
import path from 'node:path'
import { getConfig, getRevision, onConfigChange } from './config/index.js'
import { logger } from './core/logger.js'
import {
  requestIdMiddleware, corsMiddleware, securityHeaders,
  notFoundHandler, errorHandler
} from './core/middleware.js'
import { createAuthMiddleware, createAuthRouter } from './features/auth/auth.routes.js'
import { createFilesRouter, createStreamRouter } from './features/files/files.routes.js'
import { createUploadRouter } from './features/files/upload.routes.js'
import { createShareApiRouter, createDirectLinkRouter } from './features/share/share.routes.js'
import { createShareRecordsRouter, createPublicShareRouter, createShareDownloadRouter } from './features/share/shares.routes.js'
import { createCollectRouter, createPublicCollectRouter } from './features/collect/collect.routes.js'
import { createChatRouter } from './features/chat/chat.routes.js'
import { createSiteRouter } from './features/site/site.routes.js'
import { createSearchRouter } from './features/search/search.routes.js'
import { createOfficeRouter } from './features/office/office.routes.js'

const rateLimitHandler = (req, res) => res.status(429).json({
  error: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' }
})

export function createApp(ctx) {
  const app = express()
  const cfg = getConfig()
  // trust proxy 只信任「回环 + 内网」来源的转发头：既能取到 Nginx 传来的真实 IP 与 https 协议，
  // 又不会在 5052 被公网直连时因伪造 X-Forwarded-For 绕过限流、污染登录审计。
  const applyProxy = config => app.set('trust proxy', config.server.trustProxy === true
    ? ['loopback', 'linklocal', 'uniquelocal'] : false)
  applyProxy(cfg)
  onConfigChange(applyProxy)
  app.disable('x-powered-by')

  app.use(requestIdMiddleware)
  app.use(corsMiddleware(getConfig))
  app.use(securityHeaders(getConfig))
  app.use(cookieParser())
  // 整库备份带 base64 后的数据库，体积远大于普通接口，单独放宽这一条路径；
  // 其余接口仍按 2MB 限制，避免把这个口子变成通用的内存放大器。
  app.use('/api/config/backup', express.json({ limit: '72mb' }))
  app.use(express.json({ limit: '2mb' }))
  app.use(express.urlencoded({ extended: false, limit: '1mb' }))

  // ---- 健康检查（无需鉴权）----
  app.get('/health', (req, res) => res.json({ status: 'ok', uptime: Math.round(process.uptime()), revision: getRevision() }))
  app.get('/ready', async (req, res) => {
    const mounts = ctx.router.mountList()
    const ready = mounts.length > 0 && ctx.meta && ctx.auth
    // 只给就绪状态：挂载点名称/虚拟路径属于内部拓扑，不该在匿名健康检查里泄露。
    res.status(ready ? 200 : 503).json({ ready: !!ready })
  })

  // 私有网盘不参与索引：robots.txt 与响应头 X-Robots-Tag 双重声明，
  // 避免分享链接、目录页被搜索引擎收录后无法撤销。
  app.get('/robots.txt', (req, res) => {
    res.type('text/plain').send('User-agent: *\nDisallow: /\n')
  })

  // ---- 限流 ----
  const s = cfg.security
  // security.rateLimitEnabled=false 时，普通 API 与上传改用直通中间件（不做 IP 计数）。
  // 注意：只影响 apiLimiter / uploadLimiter；登录、验证码、匿名分享与收集仍各自保留独立限流。
  const limiterOff = s.rateLimitEnabled === false
  const passthrough = (req, res, next) => next()
  const apiLimiter = limiterOff ? passthrough : rateLimit({
    windowMs: Number(s.rateLimitWindowMs) || 60000,
    limit: Number(s.rateLimitMax) || 600,
    standardHeaders: 'draft-7', legacyHeaders: false, handler: rateLimitHandler
  })
  // 上传单独放宽额度：文件夹批量上传会产生大量请求（每个文件 1 次，大文件再按分片翻倍），
  // 若与只读接口共用 600/min 会被误伤成 429「操作太频繁」。这里给 /api/upload 单独的 ×4 额度
  // （默认 2400/min）；开启限流时仍按 IP 限流防滥用，关闭时则完全不计数。
  const uploadLimiter = limiterOff ? passthrough : rateLimit({
    windowMs: Number(s.rateLimitWindowMs) || 60000,
    limit: Math.max((Number(s.rateLimitMax) || 600) * 4, 1200),
    standardHeaders: 'draft-7', legacyHeaders: false, handler: rateLimitHandler,
    // 票据路径虽然也匹配 /api/upload 前缀，但由下面的 ticketLimiter 单独计数。
    // 不跳过的话同一请求会被两个桶各扣一次，实际生效的永远是更小的那个额度。
    skip: req => /^\/api\/upload\/ticket(\/|$)/.test(req.originalUrl)
  })
  // 直传票据会同时签发票据并在对象存储 init multipart：比普通请求昂贵得多，
  // 且每张票据都占服务端会话与云端未完成分片。单独限流，避免被刷爆。
  // 额度按"文件数"计：个人网盘批量上传几百个文件是常态，默认档位见 security.ticketRateMax。
  const ticketLimiter = limiterOff ? passthrough : rateLimit({
    windowMs: Number(s.rateLimitWindowMs) || 60000,
    limit: Number(s.ticketRateMax) || 3000,
    standardHeaders: 'draft-7', legacyHeaders: false, handler: rateLimitHandler
  })
  const loginLimiter = rateLimit({ windowMs: 60000, limit: 15, standardHeaders: 'draft-7', legacyHeaders: false, handler: rateLimitHandler })
  // 图形验证码生成单独限流：避免有人无限请求挑战塞满服务端内存
  const captchaLimiter = rateLimit({ windowMs: 60000, limit: 40, standardHeaders: 'draft-7', legacyHeaders: false, handler: rateLimitHandler })
  const directLimiter = rateLimit({
    windowMs: 60000,
    limit: Number(s.directLinkRateMax) || 120,
    standardHeaders: 'draft-7', legacyHeaders: false, handler: rateLimitHandler
  })
  // 分享页面向公网匿名开放，单独限流：既防刷提取码，也避免拖垮主站
  const shareLimiter = rateLimit({
    windowMs: 60000,
    limit: Number(s.shareAccessRateMax) || 120,
    standardHeaders: 'draft-7', legacyHeaders: false, handler: rateLimitHandler
  })
  // 收集口同样匿名开放，但写操作更重：按 IP 限制提交频率，防刷盘
  const collectLimiter = rateLimit({
    windowMs: 60000,
    limit: Number(s.collectRateMax) || 40,
    standardHeaders: 'draft-7', legacyHeaders: false, handler: rateLimitHandler
  })
  const requireAuth = createAuthMiddleware(ctx)

  // ---- 直链与分享下载（匿名可访问，提取码 / 加密 / 隐藏由 share 服务单独校验）----
  // 关键：限流器必须按路径挂载。若写成 app.use(directLimiter, router)（不带路径），
  // Express 会让它在**每个请求**上运行，把整站压到 120 次/分 —— 文件夹批量上传
  // 传到约 120 个请求就会报「操作太频繁」。这里只对 /d、/dl、/fd 套直链限流、/s 套分享下载限流。
  app.use(['/d', '/dl', '/fd'], directLimiter)
  app.use(createDirectLinkRouter(ctx))
  app.use('/s', shareLimiter)
  app.use(createShareDownloadRouter(ctx))

  // ---- REST API ----
  // 登录尝试单独限流：只作用于 POST /api/auth/login。原先整个 /api/auth 共用
  // 15 次/分钟，/me、文件夹解锁等正常请求会挤占额度，密集操作时误伤登录。
  app.post('/api/auth/login', loginLimiter)
  app.get('/api/auth/captcha', captchaLimiter)
  app.use('/api/auth', apiLimiter, createAuthRouter(ctx, requireAuth))
  app.use('/api/chat/guest', rateLimit({ windowMs: 60000, limit: 240, handler: rateLimitHandler }))
  app.post('/api/chat/guest/room/upload', rateLimit({ windowMs: 60000, limit: 15, handler: rateLimitHandler }))
  app.use('/api/chat', apiLimiter, createChatRouter(ctx, requireAuth))
  app.use('/api/files', apiLimiter, createFilesRouter(ctx, requireAuth))
  app.use('/api/search', apiLimiter, createSearchRouter(ctx, requireAuth))
  // 先鉴权再计数：匿名请求直接 401，不占用本机 IP 的票据额度。
  app.use('/api/upload/ticket', requireAuth, ticketLimiter)
  app.use('/api/upload', uploadLimiter, createUploadRouter(ctx, requireAuth))
  app.use('/api/share', apiLimiter, createShareApiRouter(ctx, requireAuth))
  app.use('/api/shares', apiLimiter, createShareRecordsRouter(ctx, requireAuth))
  app.use('/api/collects', apiLimiter, createCollectRouter(ctx, requireAuth))
  app.use('/api/public/shares', shareLimiter, createPublicShareRouter(ctx))
  app.use('/api/public/collects', collectLimiter, createPublicCollectRouter(ctx))
  app.use('/api/config', apiLimiter, createSiteRouter(ctx, requireAuth))
  // /api/office/callback 需对 Document Server 匿名开放，故在通用 /api 路由之前挂载
  app.use('/api/office', apiLimiter, createOfficeRouter(ctx, requireAuth))
  app.use('/api', apiLimiter, createStreamRouter(ctx, requireAuth))

  // ---- 前端静态产物（Vite 构建输出到 public/）----
  const publicDir = cfg.abs.public
  if (!fs.existsSync(path.join(publicDir, 'index.html'))) {
    logger.warn('未找到前端构建产物，请先执行 npm run build；开发模式请访问 Vite 端口 5173', { publicDir })
  }
  // index.html 绝不能被缓存：它引用带内容 hash 的 bundle，一旦浏览器缓存了旧 HTML，
  // 部署新版本后仍会去加载已被删掉的旧 assets，表现为「升级了但界面没变」。
  // 反过来，assets/ 下的文件名自带 hash，可以放心长缓存。
  app.use(express.static(publicDir, {
    index: false,
    maxAge: cfg.nodeEnv === 'production' ? '1h' : 0,
    fallthrough: true,
    setHeaders: (res, filePath) => {
      if (cfg.nodeEnv !== 'production') return
      if (/\.html?$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate')
      } else if (/[\\/]assets[\\/]/.test(filePath)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
      }
    }
  }))

  app.get('*', (req, res, next) => {
    if (/^\/(api|d|dl|fd|health|ready)(\/|$)/.test(req.path)) return next()
    const indexFile = path.join(publicDir, 'index.html')
    if (fs.existsSync(indexFile)) {
      // SPA 入口同样不缓存，理由与上面的静态 index.html 一致
      res.setHeader('Cache-Control', 'no-cache, must-revalidate')
      return res.sendFile(indexFile)
    }
    return res.status(503).type('html').send('<!doctype html><meta charset="utf-8"><h1>前端尚未构建</h1><p>请执行 <code>npm run build</code>，或在开发模式访问 <a href="http://localhost:5173">http://localhost:5173</a>。</p>')
  })

  app.use(notFoundHandler)
  app.use(errorHandler)
  return app
}
