import express from 'express'
import { asyncHandler } from '../../core/middleware.js'
import { createUploadController } from './upload.controller.js'

export function createUploadRouter(ctx, requireAuth) {
  const router = express.Router()
  const c = createUploadController(ctx)
  router.use(requireAuth)

  // 直传票据：云存储由浏览器直连对象存储，服务器不接收文件字节
  router.post('/ticket', asyncHandler(c.ticket))
  router.post('/ticket/complete', asyncHandler(c.directComplete))
  router.post('/ticket/touch', asyncHandler(c.touch))
  router.post('/ticket/refresh', asyncHandler(c.refresh))

  // 单文件中继：请求体即文件二进制（application/octet-stream），XHR 可提供上传进度
  router.post('/', asyncHandler(c.upload))

  // 分块断点续传会话
  router.post('/init', asyncHandler(c.init))
  router.get('/status', asyncHandler(c.status))
  router.put('/chunk', asyncHandler(c.chunk))
  router.post('/complete', asyncHandler(c.complete))
  router.delete('/:uploadId', asyncHandler(c.cancel))

  return router
}
