import express from 'express'
import { asyncHandler } from '../../core/middleware.js'
import { BadRequestError, UnauthorizedError } from '../../core/errors.js'

/**
 * 文件收集 · 管理端：创建任务、改访问码/有效期/目标目录、停用、删除、查看提交记录。
 * 与「分享记录」对称：那边是把文件发出去，这边是把文件收进来。
 */
export function createCollectRouter(ctx, requireAuth) {
  const router = express.Router()
  const collects = ctx.collects
  router.use(requireAuth)

  router.get('/', asyncHandler(async (req, res) => {
    res.json(collects.list(req.query, req))
  }))

  router.post('/', asyncHandler(async (req, res) => {
    res.status(201).json(await collects.create(req.body || {}, req))
  }))

  router.get('/:id', asyncHandler(async (req, res) => {
    res.json(collects.get(req.params.id, req))
  }))

  router.patch('/:id', asyncHandler(async (req, res) => {
    res.json(await collects.update(req.params.id, req.body || {}, req))
  }))

  router.delete('/:id', asyncHandler(async (req, res) => {
    res.json(collects.remove(req.params.id))
  }))

  router.get('/:id/items', asyncHandler(async (req, res) => {
    res.json(collects.items(req.params.id, req.query))
  }))

  return router
}

/**
 * 文件收集 · 访客端：完全免登录。
 *
 * 只暴露三件事：看任务信息、用访问码换 Cookie、上传文件。
 * 访客不能列目录、不能下载、不能删除——收集口只进不出。
 */
export function createPublicCollectRouter(ctx) {
  const router = express.Router()
  const collects = ctx.collects

  router.get('/:id', asyncHandler(async (req, res) => {
    res.json(collects.publicOpen(req, res))
  }))

  router.post('/:id/verify', asyncHandler(async (req, res) => {
    const code = String(req.body?.code ?? '')
    if (!code) throw new UnauthorizedError('请输入访问码')
    res.json(collects.verify(req, res, { code }))
  }))

  /** 单文件流式上传：请求体是原始字节，文件名通过 query 传入。 */
  router.post('/:id/upload', asyncHandler(async (req, res) => {
    const rec = collects.requireActive(req.params.id)
    const name = String(req.query.name || '').trim()
    if (!name) throw new BadRequestError('缺少文件名')
    const result = await collects.receiveUpload(req, rec, { name, note: req.query.note })
    res.status(201).json(result)
  }))

  return router
}
