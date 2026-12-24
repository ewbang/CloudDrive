import express from 'express'
import { asyncHandler } from '../../core/middleware.js'
import { BadRequestError, UnauthorizedError } from '../../core/errors.js'
import { serveFileStream } from '../../utils/httpStream.js'
import { streamZip } from '../../utils/zipStream.js'
import { logger } from '../../core/logger.js'

/**
 * 分享记录（管理端）：创建 / 列表 / 修改提取码与有效期 / 取消分享。
 * 与 /api/share/link 的直链是两套东西：直链是一次性签发的裸地址，这里是可管理的分享记录。
 */
export function createShareRecordsRouter(ctx, requireAuth) {
  const router = express.Router()
  const records = ctx.shareRecords
  router.use(requireAuth)

  router.get('/', asyncHandler(async (req, res) => {
    res.json(records.list(req.query, req))
  }))

  router.post('/', asyncHandler(async (req, res) => {
    const { path, code, expireMode, expireDays, expireDate, requireCode } = req.body || {}
    if (!path) throw new BadRequestError('缺少文件路径')
    res.status(201).json(await records.create({ path, code, expireMode, expireDays, expireDate, requireCode }, req))
  }))

  router.post('/batch-delete', asyncHandler(async (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : []
    res.json(records.removeMany(ids))
  }))

  router.get('/:id', asyncHandler(async (req, res) => {
    res.json(records.get(req.params.id, req))
  }))

  router.patch('/:id', asyncHandler(async (req, res) => {
    res.json(records.update(req.params.id, req.body || {}, req))
  }))

  router.delete('/:id', asyncHandler(async (req, res) => {
    res.json(records.remove(req.params.id))
  }))

  return router
}

/**
 * 访客端接口：不需要登录，凭提取码换取一个 httpOnly Cookie。
 * 分享是否有效、提取码是否正确全部在 service 里判定，这里只做参数搬运。
 */
export function createPublicShareRouter(ctx) {
  const router = express.Router()
  const records = ctx.shareRecords

  router.get('/:id', asyncHandler(async (req, res) => {
    res.json(records.publicOpen(req, res))
  }))

  router.post('/:id/verify', asyncHandler(async (req, res) => {
    const code = String(req.body?.code ?? '')
    if (!code) throw new UnauthorizedError('请输入提取码')
    res.json(records.verify(req, res, { code }))
  }))

  router.get('/:id/list', asyncHandler(async (req, res) => {
    const rec = records.requireActive(req.params.id)
    res.json(await records.listDir(req, rec, String(req.query.path || '')))
  }))

  return router
}

/**
 * 下载端点挂在 /s 下而不是 /api：浏览器直接跳转下载，无需前端 fetch。
 * 提取码校验靠前面 verify 种下的 Cookie，未验证一律 401。
 */
export function createShareDownloadRouter(ctx) {
  const router = express.Router()
  const records = ctx.shareRecords

  router.get('/s/:id/raw', asyncHandler(async (req, res) => {
    const rec = records.requireActive(req.params.id)
    const { target, stat } = await records.authorizeDownload(req, rec, String(req.query.path || ''))
    if (stat.isDir) throw new BadRequestError('文件夹请使用打包下载')
    // 只计首个分片：视频/大文件会被浏览器拆成多个 Range 请求，逐个计数会让下载次数虚高。
    // 与 /fd/<token> 的口径保持一致。
    const isHead = req.method === 'HEAD'
    const rangeHeader = String(req.headers.range || '')
    const firstChunk = !rangeHeader || /^bytes=0-/.test(rangeHeader)
    if (!isHead && firstChunk) records.bumpDownload(rec.id)
    logger.audit('share.record.download', { id: rec.id, ip: req.ip })
    // 复用直链通道：加密目录仍会先出密码页，隐藏规则对分享放行（分享本身就是显式授权）。
    // download: true —— 这个路由就是「下载」，必须声明 attachment，否则 PDF/图片/文本
    // 会被浏览器直接内联渲染（云存储 302 时也要求签名里带 response-content-disposition）。
    if (ctx.share) return ctx.share.serveDirect(req, res, target, { fromToken: true, download: true })
    return serveFileStream(req, res, { repo: ctx.repo, path: target, download: true })
  }))

  router.get('/s/:id/zip', asyncHandler(async (req, res) => {
    const rec = records.requireActive(req.params.id)
    const { target, stat } = await records.authorizeDownload(req, rec, String(req.query.path || ''))
    const filename = `${stat.name || rec.name}.zip`
    records.bumpDownload(rec.id)
    logger.audit('share.record.download', { id: rec.id, kind: stat.isDir ? 'zip' : 'zip-file', ip: req.ip })
    await streamZip(res, ctx.repo, [target], { filename })
  }))

  return router
}
