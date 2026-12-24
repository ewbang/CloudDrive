import { BadRequestError } from '../../core/errors.js'

export function createUploadController(ctx) {
  const { uploads } = ctx

  return {
    /** 签发直传票据：云存储走浏览器直连，本地返回 relay 让前端回落到中继。 */
    async ticket(req, res) {
      const b = req.body || {}
      res.json(await uploads.ticket({
        path: b.path || '/', name: b.name || '', relative: b.relative || '',
        size: b.size, mime: b.mime || '', conflict: b.conflict || null
      }, req))
    },

    /** 直传完成确认：分片传 ETag，单文件只做服务端 stat 确认。 */
    async directComplete(req, res) {
      const id = req.body?.ticketId || req.query.ticketId
      if (!id) throw new BadRequestError('缺少 ticketId')
      res.json(await uploads.directComplete(id, req.body?.parts, req))
    },

    /** 心跳：慢网上传大文件时维持会话，避免被 TTL 回收。 */
    touch(req, res) {
      const id = req.body?.ticketId || req.query.ticketId
      if (!id) throw new BadRequestError('缺少 ticketId')
      res.json(uploads.touch(id, req))
    },

    /** 预签名地址过期后按原 uploadId 重新签发，旧分片继续有效。 */
    async refresh(req, res) {
      const id = req.body?.ticketId || req.query.ticketId
      if (!id) throw new BadRequestError('缺少 ticketId')
      res.json(await uploads.refresh(id, req))
    },

    async upload(req, res) {
      const prepared = await uploads.prepare({
        path: req.query.path || '/',
        name: req.query.name || '',
        relative: req.query.relative || '',
        size: req.headers['x-file-size'] || req.headers['content-length'] || 0,
        conflict: req.query.conflict || null
      }, req)
      const result = await uploads.writeDirect(req, prepared)
      res.json(result)
    },

    async init(req, res) {
      const body = req.body || {}
      res.status(201).json(await uploads.init(body, req))
    },

    status(req, res) {
      const id = req.query.uploadId || req.params.uploadId
      if (!id) throw new BadRequestError('缺少 uploadId')
      res.json(uploads.status(id, req))
    },

    async chunk(req, res) {
      const id = req.query.uploadId || req.params.uploadId
      const index = req.query.index ?? req.params.index
      if (!id || index === undefined) throw new BadRequestError('缺少 uploadId 或分片序号')
      res.json(await uploads.chunk(id, index, req, req))
    },

    async complete(req, res) {
      const id = req.body?.uploadId || req.query.uploadId
      if (!id) throw new BadRequestError('缺少 uploadId')
      res.json(await uploads.complete(id, req))
    },

    async cancel(req, res) {
      const id = req.params.uploadId || req.query.uploadId || req.body?.uploadId
      if (!id) throw new BadRequestError('缺少 uploadId')
      res.json(await uploads.cancel(id, req))
    }
  }
}
