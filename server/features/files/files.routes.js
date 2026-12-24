import express from 'express'
import { asyncHandler } from '../../core/middleware.js'
import { createFilesController } from './files.controller.js'

export function createFilesRouter(ctx, requireAuth) {
  const router = express.Router()
  const c = createFilesController(ctx)
  router.use(requireAuth)

  router.get('/trash', asyncHandler(async (req, res) => res.json(ctx.trash.list(req))))
  for (const action of ['restore', 'purge']) {
    router.post('/trash/' + action, asyncHandler(async (req, res) => {
      res.json(await ctx.trash.apply(req.body.ids, action === 'restore', req))
    }))
  }
  router.get('/', asyncHandler(c.list))
  router.get('/stat', asyncHandler(c.stat))
  router.get('/properties', asyncHandler(c.properties))
  router.post('/mkdir', asyncHandler(c.createFolder))
  router.post('/rename', asyncHandler(c.rename))
  router.post('/delete-check', asyncHandler(c.deleteCheck))
  router.post('/delete', asyncHandler(c.remove))
  router.post('/move', asyncHandler(c.move))
  router.post('/copy', asyncHandler(c.copy))
  router.post('/hide', asyncHandler(c.hide))

  return router
}

/** 流式端点单独挂载：/api/raw、/api/text、/api/download */
export function createStreamRouter(ctx, requireAuth) {
  const router = express.Router()
  const c = createFilesController(ctx)
  router.use(requireAuth)

  router.get('/raw', asyncHandler(c.raw))
  router.head('/raw', asyncHandler(c.raw))
  router.get('/text', asyncHandler(c.text))
  router.get('/download', asyncHandler(c.downloadZip))
  router.post('/download', asyncHandler(c.downloadZip))

  return router
}
