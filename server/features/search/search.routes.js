/**
 * 全局搜索路由：提供 /api/search（按关键词检索）与 /api/search/invalidate（强制重建快照）。
 * 全部需要登录，搜索结果会按目录加密与隐藏规则过滤，不泄露无权查看的文件。
 */
import express from 'express'
import { asyncHandler } from '../../core/middleware.js'
import { createSearchController } from './search.controller.js'

export function createSearchRouter(ctx, requireAuth) {
  const router = express.Router()
  const c = createSearchController(ctx)
  router.use(requireAuth)

  router.get('/', asyncHandler(c.search))
  router.post('/invalidate', asyncHandler(c.invalidate))

  return router
}
