import express from 'express'
import { DATABASE_LIMIT } from './backup.service.js'
import { asyncHandler } from '../../core/middleware.js'

export function createSiteRouter(ctx, requireAuth) {
  const router = express.Router()
  const site = ctx.site
  router.use(requireAuth)

  router.get('/site', (req, res) => res.json(site.publicConfig()))

  // 网页端全量站点配置（SQLite 存储，全部需要管理员登录）
  const settings = ctx.settings
  router.get('/all', asyncHandler(async (req, res) => res.json(settings.get())))
  router.put('/all', asyncHandler(async (req, res) => {
    // If-Match 优先（支持 "3" / W/"3" 这类 ETag 写法），其次读请求体里的 expectedRevision。
    // 两者都没带时视为旧请求，保持向后兼容不做冲突检测。
    const headerRevision = req.headers['if-match']
    const bodyRevision = (req.body || {}).expectedRevision
    const raw = headerRevision !== undefined && headerRevision !== '' ? headerRevision : bodyRevision
    let expectedRevision
    if (raw !== undefined && raw !== null && raw !== '') {
      const cleaned = String(raw).trim().replace(/^W\//i, '').replace(/^"+|"+$/g, '').trim()
      const n = Number(cleaned)
      if (Number.isFinite(n)) expectedRevision = n
    }
    return res.json(await settings.save(req.body || {}, expectedRevision))
  }))
  router.post('/all/reset', asyncHandler(async (req, res) => res.json(await settings.reset())))

  // 部署状态体检：只读、同步，结果因请求头而异，禁止任何中间层缓存
  router.get('/deployment', (req, res) => {
    res.set('Cache-Control', 'no-store')
    res.json(ctx.deployment.report(req))
  })

  // 网页端阿里云 OSS 动态配置（同样存于 SQLite，保留独立接口供快捷面板使用）
  const oss = ctx.ossSettings
  router.get('/oss', asyncHandler(async (req, res) => res.json(oss.get())))
  router.put('/oss', asyncHandler(async (req, res) => res.json(await oss.save(req.body || {}))))
  router.post('/oss/test', asyncHandler(async (req, res) => res.json(await oss.test(req.body || {}))))
  router.post('/oss/browse', asyncHandler(async (req, res) => res.json(await oss.browse(req.body || {}))))
  router.delete('/oss', asyncHandler(async (req, res) => res.json(await oss.remove())))

  // 网页端腾讯云 COS 动态配置，接口形态与 OSS 对齐
  const cos = ctx.cosSettings
  router.get('/cos', asyncHandler(async (req, res) => res.json(cos.get())))
  router.put('/cos', asyncHandler(async (req, res) => res.json(await cos.save(req.body || {}))))
  router.post('/cos/test', asyncHandler(async (req, res) => res.json(await cos.test(req.body || {}))))
  router.post('/cos/browse', asyncHandler(async (req, res) => res.json(await cos.browse(req.body || {}))))
  router.delete('/cos', asyncHandler(async (req, res) => res.json(await cos.remove())))

  // 网页端七牛云 KODO / 又拍云 USS 动态配置，接口形态与 OSS、COS 完全一致
  const kodo = ctx.kodoSettings
  router.get('/kodo', asyncHandler(async (req, res) => res.json(kodo.get())))
  router.put('/kodo', asyncHandler(async (req, res) => res.json(await kodo.save(req.body || {}))))
  router.post('/kodo/test', asyncHandler(async (req, res) => res.json(await kodo.test(req.body || {}))))
  router.post('/kodo/browse', asyncHandler(async (req, res) => res.json(await kodo.browse(req.body || {}))))
  router.delete('/kodo', asyncHandler(async (req, res) => res.json(await kodo.remove())))

  const uss = ctx.ussSettings
  router.get('/uss', asyncHandler(async (req, res) => res.json(uss.get())))
  router.put('/uss', asyncHandler(async (req, res) => res.json(await uss.save(req.body || {}))))
  router.post('/uss/test', asyncHandler(async (req, res) => res.json(await uss.test(req.body || {}))))
  router.post('/uss/browse', asyncHandler(async (req, res) => res.json(await uss.browse(req.body || {}))))
  router.delete('/uss', asyncHandler(async (req, res) => res.json(await uss.remove())))

  // 备份 / 迁移：备份文件等同于「站点钥匙」（含密钥材料），禁止任何中间层缓存
  const backup = ctx.backup
  router.use('/backup', (req, res, next) => { res.set('Cache-Control', 'no-store'); next() })
  router.get('/backup', asyncHandler(async (req, res) => res.json(backup.overview())))
  router.get('/backup/databases', (req, res) => res.json(backup.listDatabases()))
  router.post('/backup/databases', (req, res) => res.status(201).json(backup.createDatabase()))
  router.get('/backup/databases/:name', (req, res) => {
    res.download(backup.databasePath(req.params.name), req.params.name)
  })
  router.delete('/backup/databases/:name', (req, res) => res.json(backup.deleteDatabase(req.params.name)))
  router.get('/backup/database', asyncHandler(async (req, res) => {
    const { buffer, filename } = backup.downloadDatabase()
    res.attachment(filename).type('application/vnd.sqlite3').send(buffer)
  }))
  router.post('/backup/database', express.raw({ type: 'application/octet-stream', limit: DATABASE_LIMIT, inflate: false }),
    asyncHandler(async (req, res) => res.json(await backup.restoreSqlite(req.body))))

  // —— 三个动作：立即备份 / 下载 / 导入（v3，无口令）——
  router.post('/backup', asyncHandler(async (req, res) => res.json(backup.createBackup(req.body || {}))))
  router.get('/backup/file', asyncHandler(async (req, res) => {
    const { buffer, filename } = backup.download(req.query.name)
    res.set('Content-Type', 'application/json; charset=utf-8')
    // filename* 用 UTF-8 编码，兼容中文浏览器；ASCII 兜底放在前面
    res.set('Content-Disposition', `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`)
    res.send(buffer)
  }))
  router.post('/backup/restore', asyncHandler(async (req, res) => res.json(await backup.restoreBackup((req.body || {}).name))))
  router.post('/backup/import', asyncHandler(async (req, res) => res.json(await backup.import(req.body || {}))))
  router.delete('/backup', asyncHandler(async (req, res) => res.json(backup.removeBackup(req.query.name))))

  // 旧接口：保留给脚本与已发布的前端版本，内部行为与上面等价
  router.post('/backup/export', asyncHandler(async (req, res) => res.json(backup.export(req.body || {}))))
  router.post('/backup/inspect', asyncHandler(async (req, res) => res.json(backup.inspect(req.body || {}))))
  router.get('/backup/snapshots', asyncHandler(async (req, res) => res.json(backup.snapshots())))
  router.post('/backup/rollback', asyncHandler(async (req, res) => res.json(await backup.rollback(req.body || {}))))

  // SSE：EventSource 无法携带 Authorization，前端使用带 Bearer 的 fetch 流解析
  router.get('/stream', asyncHandler(async (req, res) => { site.subscribe(req, res) }))

  return router
}
