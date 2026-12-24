import { UnauthorizedError, BadRequestError, CaptchaError } from '../../core/errors.js'
import { normalizeVirtual, parentOf } from '../../utils/virtualPath.js'
import { REFRESH_COOKIE, FOLDERS_COOKIE } from './auth.service.js'

/**
 * 本地端到端测试辅助：仅「非生产 + 来自 127.0.0.1」时把验证码答案回传给冒烟脚本。
 * 生产环境（NODE_ENV=production）与任何远程地址都不会返回；也可用
 * CAPTCHA_DEV_REVEAL=0 显式彻底关闭。本机进程本来就能读取数据库与密钥文件，
 * 因此这不额外扩大信任边界，但部署到公网务必设置 NODE_ENV=production。
 */
function devRevealEnabled(req) {
  if (process.env.NODE_ENV === 'production') return false
  if (process.env.CAPTCHA_DEV_REVEAL === '0') return false
  const ip = String(req.ip || req.socket?.remoteAddress || '')
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)
}

export function createAuthController(ctx) {
  const { auth, meta, router, captcha } = ctx

  const cookieOptions = req => ({
    httpOnly: true,
    sameSite: 'lax',
    secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
    path: '/'
  })
  const clientKeyOf = req => req.ip || req.socket?.remoteAddress || 'unknown'

  return {
    /** 公开：生成一次性图形挑战。required 由验证码策略与当前 IP 的失败次数共同决定。 */
    async captcha(req, res) {
      const challenge = await captcha.create()
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate')
      const body = {
        required: auth.captchaRequired(clientKeyOf(req)),
        id: challenge.id,
        image: challenge.image,
        expiresIn: challenge.expiresIn
      }
      if (devRevealEnabled(req)) body.devAnswer = challenge.answer
      res.json(body)
    },

    login(req, res) {
      const { username, password, captchaId, captchaCode } = req.body || {}
      const attempted = typeof username === 'string' ? username.trim().slice(0, 128) : ''
      // 整个登录流程包在 try 里：成功与失败都要留下日志，失败原因按错误类型归类
      try {
        if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || !password) {
          throw new BadRequestError('请输入用户名和密码')
        }
        if (username.length > 128 || password.length > 256) throw new BadRequestError('用户名或密码长度超出限制')

        // 图形验证码在凭据校验之前：一次性消费，错误时前端会自动换一张。
        // 校验失败不计入密码失败次数，避免用户输错验证码就被锁。
        if (auth.captchaRequired(clientKeyOf(req))) {
          if (!captchaId || !captchaCode) throw new CaptchaError('CAPTCHA_REQUIRED', '请输入图形验证码')
          const verdict = captcha.verify(captchaId, captchaCode)
          if (!verdict.ok) {
            throw new CaptchaError(
              'CAPTCHA_INVALID',
              verdict.reason === 'expired' ? '验证码已失效，请点击图片换一张' : '验证码不正确，请重新输入'
            )
          }
        } else if (captchaId) {
          captcha.consume(captchaId)
        }

        const result = auth.login(username, password, clientKeyOf(req))
        ctx.loginLogs?.record({ req, username: attempted, result: 'success' })
        res.cookie(REFRESH_COOKIE, result.refreshToken, cookieOptions(req))
        res.json({ accessToken: result.accessToken, expiresIn: result.expiresIn, user: result.user })
      } catch (err) {
        const result = err?.code === 'CAPTCHA_REQUIRED' || err?.code === 'CAPTCHA_INVALID' ? 'captcha'
          : err?.status === 429 ? 'locked'
            : 'failed'
        ctx.loginLogs?.record({ req, username: attempted, result, reason: err?.message || '' })
        throw err
      }
    },

    refresh(req, res) {
      const token = req.cookies?.[REFRESH_COOKIE]
      if (!token) throw new UnauthorizedError('会话已失效，请重新登录')
      const result = auth.refresh(token)
      res.cookie(REFRESH_COOKIE, result.refreshToken, cookieOptions(req))
      res.json({ accessToken: result.accessToken, expiresIn: result.expiresIn, user: result.user })
    },

    logout(req, res) {
      auth.logout(req.cookies?.[REFRESH_COOKIE])
      ctx.loginLogs?.record({ req, username: auth.currentUser().name, result: 'logout' })
      res.clearCookie(REFRESH_COOKIE, cookieOptions(req))
      res.clearCookie(FOLDERS_COOKIE, cookieOptions(req))
      res.json({ ok: true })
    },

    /** 登录日志：分页列表 + 统计卡（同一响应返回，省一次往返）。 */
    loginLogs(req, res) {
      const page = ctx.loginLogs.list(req.query || {})
      res.json(page)
    },

    loginLogStats(req, res) {
      res.json(ctx.loginLogs.stats())
    },

    clearLoginLogs(req, res) {
      res.json(ctx.loginLogs.clear({ before: req.query?.before || req.body?.before }))
    },

    me(req, res) {
      res.json({ user: auth.currentUser(), authenticated: true })
    },

    /** 后台账户安全：只读信息，不含任何哈希。 */
    passwordInfo(req, res) {
      res.json(auth.passwordInfo())
    },

    /** 后台重置密码：成功后为当前页面重签令牌，其他设备的会话全部失效。 */
    changePassword(req, res) {
      const { currentPassword, newPassword } = req.body || {}
      if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
        throw new BadRequestError('请输入当前密码和新密码')
      }
      if (currentPassword.length > 256 || newPassword.length > 256) throw new BadRequestError('密码长度超出限制')
      const result = auth.changePassword(currentPassword, newPassword)
      res.cookie(REFRESH_COOKIE, result.refreshToken, cookieOptions(req))
      res.json({
        ok: true,
        accessToken: result.accessToken,
        expiresIn: result.expiresIn,
        user: result.user,
        password: result.password
      })
    },

    /** 放弃网页重置，回退到 .env / config.yaml 中的管理员密码。 */
    revertPassword(req, res) {
      const { currentPassword } = req.body || {}
      if (typeof currentPassword !== 'string') throw new BadRequestError('请输入当前密码')
      const result = auth.revertPassword(currentPassword)
      res.cookie(REFRESH_COOKIE, result.refreshToken, cookieOptions(req))
      res.json({
        ok: true,
        accessToken: result.accessToken,
        expiresIn: result.expiresIn,
        user: result.user,
        password: result.password
      })
    },

    async unlockFolder(req, res) {
      const { path, password } = req.body || {}
      if (!path || !password) throw new BadRequestError('缺少路径或密码')
      const token = auth.unlockFolder(req, path, password)
      res.cookie(FOLDERS_COOKIE, token, cookieOptions(req))
      // 返回目标路径上仍未解锁的下一层级，便于前端逐级弹出密码框（多级加密）
      const target = normalizeVirtual(req.body.target || path)
      const next = auth.firstLockedAncestor({ cookies: { [FOLDERS_COOKIE]: token } }, target)
      res.json({ ok: true, nextLocked: next })
    },

    async encryptFolder(req, res) {
      const { path, password } = req.body || {}
      if (!path) throw new BadRequestError('缺少目录路径')
      const p = normalizeVirtual(path)
      const st = await router.stat(p)
      if (!st || !st.isDir) throw new BadRequestError('只能对文件夹加密')
      auth.assertFolderAccess(req, parentOf(p))
      const result = await meta.setFolderPassword(p, password)
      res.json(result)
    },

    async decryptFolder(req, res) {
      const { path, password } = req.body || {}
      if (!path) throw new BadRequestError('缺少目录路径')
      res.json(await meta.removeFolderPassword(path, password))
    },

    encryptedList(req, res) {
      res.json({ paths: meta.listEncrypted().filter(p => auth.isUnlocked(req, p)) })
    }
  }
}
