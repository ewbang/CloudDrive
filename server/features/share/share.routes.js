import express from 'express'
import { asyncHandler } from '../../core/middleware.js'
import { BadRequestError } from '../../core/errors.js'
import { normalizeVirtual } from '../../utils/virtualPath.js'
import { linkExpiredPage } from './downloadLinks.service.js'

export function createShareApiRouter(ctx, requireAuth) {
  const router = express.Router()
  const share = ctx.share
  const downloadLinks = ctx.downloadLinks
  router.use(requireAuth)

  router.post('/link', asyncHandler(async (req, res) => {
    const { path, type = 'permanent', expires } = req.body || {}
    if (!path) throw new BadRequestError('缺少文件路径')
    res.json(await share.createLink(path, { type, expires }, req))
  }))

  router.get('/qr', asyncHandler(async (req, res) => {
    const { url, size } = req.query
    if (!url) throw new BadRequestError('缺少 url')
    res.json({ dataUrl: await share.qr(String(url), size) })
  }))

  /* ---- 免登录下载链接：签发 / 列出 / 撤销（均需管理员登录） ---- */
  router.post('/download-link', asyncHandler(async (req, res) => {
    const { path, expiresIn = null } = req.body || {}
    if (!path) throw new BadRequestError('缺少文件路径')
    res.json(await downloadLinks.create(path, { expiresIn }, req))
  }))

  /** CDN 直链描述（只读、不落库）：自定义域名优先，私有空间自动回退签名地址。 */
  router.get('/cdn-link', asyncHandler(async (req, res) => {
    const p = req.query.path ? String(req.query.path) : ''
    if (!p) throw new BadRequestError('缺少文件路径')
    res.json(await downloadLinks.cdn(p, { expiresIn: req.query.expiresIn }))
  }))

  router.get('/download-links', asyncHandler(async (req, res) => {
    res.json({ items: downloadLinks.list(req.query.path ? String(req.query.path) : '') })
  }))

  router.delete('/download-links/:id', asyncHandler(async (req, res) => {
    res.json(downloadLinks.revoke(req.params.id))
  }))

  return router
}

/**
 * 直链端点不走 Bearer 鉴权：永久直链 /d/<path>、临时直链 /dl/<token>、
 * 免登录下载链接 /fd/<token>。最后者由 DownloadLinksService 单独校验可撤销的随机 token。
 */
export function createDirectLinkRouter(ctx) {
  const router = express.Router()
  const share = ctx.share
  const downloadLinks = ctx.downloadLinks

  router.all('/d/*', asyncHandler(async (req, res) => {
    const raw = req.params[0] || ''
    const vpath = normalizeVirtual('/' + raw)
    await share.serveDirect(req, res, vpath, { fromToken: false })
  }))

  router.all('/dl/:token', asyncHandler(async (req, res) => {
    const vpath = share.verifyTemp(req.params.token)
    await share.serveDirect(req, res, vpath, { fromToken: true })
  }))

  // 失效链接给浏览器一个可读的页面；下载器 / 脚本仍拿到规范化的 JSON 错误
  router.all('/fd/:token', asyncHandler(async (req, res) => {
    try {
      await downloadLinks.serve(req, res, req.params.token)
    } catch (err) {
      const friendly = err?.code === 'LINK_INVALID' || err?.status === 404
      if (friendly && req.method === 'GET' && req.accepts('html')) {
        return res.status(err.status || 410).type('html').send(linkExpiredPage(err.message))
      }
      throw err
    }
  }))

  return router
}
