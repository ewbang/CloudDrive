/**
 * Office 在线预览接口。
 * 注意路由顺序：/callback 必须对 Document Server 匿名开放，因此注册在 requireAuth 之前。
 */
import express from 'express'
import { asyncHandler } from '../../core/middleware.js'
import { BadRequestError } from '../../core/errors.js'
import { logger } from '../../core/logger.js'
import { reloadConfig } from '../../config/index.js'
import { writeOfficeJwtSecret } from '../../config/db.js'

export function createOfficeRouter(ctx, requireAuth) {
  const router = express.Router()
  const office = ctx.office

  // Document Server 从自己的网络回调，无法携带本站登录态。
  // 端点只回 { error: 0 }，不写任何文件；会话 key 用于确认来源。
  router.post('/callback', asyncHandler(async (req, res) => {
    const key = req.query.key || req.body?.key
    res.json(office.handleCallback(key, req.body || {}, req.headers.authorization))
  }))

  router.use(requireAuth)

  // 公开配置视图（不含密钥），设置页用于展示 JWT 是否已启用
  router.get('/settings', (req, res) => res.json(office.settings()))

  // 单个文件的编辑器配置：内含短时效签名直链，禁止任何中间层缓存
  router.get('/config', asyncHandler(async (req, res) => {
    const path = req.query.path
    if (!path) throw new BadRequestError('缺少 path 参数')
    res.set('Cache-Control', 'no-store')
    res.json(await office.buildConfig(String(path), req))
  }))

  // 网页端「测试连接」：用当前填写的地址探测，不要求先保存
  router.post('/test', asyncHandler(async (req, res) => {
    res.json(await office.testConnection(req.body?.url))
  }))

  /**
   * 设置 / 清除 ONLYOFFICE 的 JWT 密钥。
   * 密钥加密写入 secrets 表并触发配置热重载，因此改密钥不需要重建容器。
   * 环境变量优先：容器里设了 ONLYOFFICE_JWT_SECRET 时直接拒绝，并说明原因，
   * 避免用户以为"保存成功"却仍然报 -20。
   */
  router.post('/jwt', asyncHandler(async (req, res) => {
    if (process.env.ONLYOFFICE_JWT_SECRET) {
      throw new BadRequestError('当前密钥来自容器环境变量 ONLYOFFICE_JWT_SECRET，网页设置不会生效。要改请在部署配置里修改并重启；若希望改由网页管理，先移除该环境变量后重启一次。')
    }
    const secret = String(req.body?.secret ?? '').trim()
    if (secret && secret.length < 8) throw new BadRequestError('密钥至少 8 个字符，且必须与 Document Server 的 JWT_SECRET 完全一致')
    if (secret.length > 512) throw new BadRequestError('密钥过长（上限 512 字符）')
    writeOfficeJwtSecret(secret)
    logger.audit('office.jwt.update', { configured: !!secret })
    await reloadConfig()
    res.json(ctx.office.settings())
  }))

  return router
}
