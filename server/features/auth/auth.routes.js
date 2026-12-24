import express from 'express'
import { asyncHandler } from '../../core/middleware.js'
import { createAuthController } from './auth.controller.js'

/** Bearer 访问令牌校验中间件：所有 /api 业务端点统一挂载 */
export function createAuthMiddleware(ctx) {
  return (req, res, next) => {
    const header = req.headers.authorization || ''
    const token = header.startsWith('Bearer ') ? header.slice(7) : null
    try {
      req.user = ctx.auth.verifyAccess(token)
      next()
    } catch (err) { next(err) }
  }
}

export function createAuthRouter(ctx, requireAuth) {
  const router = express.Router()
  const c = createAuthController(ctx)

  // 公开端点：图形验证码与登录/刷新
  router.get('/captcha', asyncHandler(c.captcha))
  router.post('/login', asyncHandler(c.login))
  router.post('/refresh', asyncHandler(c.refresh))

  // 后台账户安全：均需有效访问令牌，且修改时必须验证当前密码
  router.get('/password', requireAuth, asyncHandler(c.passwordInfo))
  router.post('/password', requireAuth, asyncHandler(c.changePassword))
  router.post('/password/revert', requireAuth, asyncHandler(c.revertPassword))

  // 以下均需有效访问令牌
  router.post('/logout', requireAuth, asyncHandler(c.logout))
  router.get('/me', requireAuth, asyncHandler(c.me))
  router.post('/folders/unlock', requireAuth, asyncHandler(c.unlockFolder))
  router.post('/folders/encrypt', requireAuth, asyncHandler(c.encryptFolder))
  router.post('/folders/decrypt', requireAuth, asyncHandler(c.decryptFolder))
  router.get('/folders/encrypted', requireAuth, asyncHandler(c.encryptedList))

  // 登录日志（管理端）：列表按时间倒序，支持结果/时间范围/关键词过滤
  router.get('/login-logs', requireAuth, asyncHandler(c.loginLogs))
  router.get('/login-logs/stats', requireAuth, asyncHandler(c.loginLogStats))
  router.delete('/login-logs', requireAuth, asyncHandler(c.clearLoginLogs))

  return router
}
