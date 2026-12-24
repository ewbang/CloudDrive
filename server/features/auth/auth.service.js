import crypto from 'node:crypto'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import {
  getConfig, saveAdminPasswordHash, clearAdminPasswordHash, adminPasswordInfo
} from '../../config/index.js'
import { logger } from '../../core/logger.js'
import { UnauthorizedError, BadRequestError, FolderLockedError, TooManyRequestsError } from '../../core/errors.js'
import { ancestorsOf, normalizeVirtual } from '../../utils/virtualPath.js'
import { normalizeUsername } from '../../utils/helpers.js'

export const REFRESH_COOKIE = 'cd_refresh'
export const FOLDERS_COOKIE = 'cd_folders'

/** 统一失败文案：错误用户名与错误密码不可区分，避免账号枚举。 */
const INVALID_CREDENTIALS = '用户名或密码不正确'
const MAX_FAILED_ATTEMPTS = 8
const LOCK_MS = 30_000
const ATTEMPT_WINDOW_MS = 5 * 60_000

const WEAK_PASSWORDS = new Set([
  'admin123', 'admin1234', 'admin888', 'password', 'password1', 'passw0rd',
  '12345678', '123456789', '1234567890', '11111111', '00000000',
  'qwerty123', 'qwertyui', 'abc12345', 'iloveyou', 'letmein1', 'p@ssw0rd'
])

/** 新密码强度：长度、常见弱口令、重复字符、字符种类。错误信息可直接展示给用户。 */
function assertNewPassword(pwd, currentHash) {
  if (typeof pwd !== 'string' || pwd.length < 8 || pwd.length > 128) {
    throw new BadRequestError('新密码长度需为 8–128 个字符')
  }
  if (pwd !== pwd.trim()) throw new BadRequestError('新密码首尾不能包含空格')
  if (WEAK_PASSWORDS.has(pwd.toLowerCase())) throw new BadRequestError('新密码过于常见，请换一个更安全的密码')
  if (/^(.)\1+$/.test(pwd)) throw new BadRequestError('新密码不能由同一个字符重复组成')
  if (bcrypt.compareSync(pwd, currentHash)) throw new BadRequestError('新密码不能与当前密码相同')
  const kinds = [/[a-z]/.test(pwd), /[A-Z]/.test(pwd), /\d/.test(pwd), /[^a-zA-Z0-9]/.test(pwd)].filter(Boolean).length
  if (kinds < 2) throw new BadRequestError('新密码请至少包含小写字母、大写字母、数字、符号中的两类')
}

/**
 * 单用户自托管认证：
 * - 访问令牌 JWT 短时效，只保存在前端内存（不落 localStorage、不进 URL）
 * - 刷新令牌服务端存储 + httpOnly session Cookie（关闭浏览器即失效）
 * - 文件夹解锁状态保存在独立签名的 httpOnly Cookie 中，逐级校验
 * - 用户名和密码哈希从数据库加载，失败按客户端 IP 轻度节流
 */
export class AuthService {
  constructor({ meta }) {
    this.meta = meta
    this.refreshStore = new Map()
    this.failedAttempts = new Map()
    this.timer = setInterval(() => this._sweep(), 60_000)
    this.timer.unref?.()
  }

  _cfg() { return getConfig() }

  _sweep() {
    const now = Date.now()
    for (const [token, rec] of this.refreshStore) if (rec.expiresAt <= now) this.refreshStore.delete(token)
    for (const [key, rec] of this.failedAttempts) {
      if (rec.blockedUntil <= now && now - rec.firstAt > ATTEMPT_WINDOW_MS) this.failedAttempts.delete(key)
    }
  }

  currentUser() {
    return { name: this._cfg().auth.username, role: 'admin' }
  }

  passwordInfo() { return adminPasswordInfo() }

  /**
   * 是否要求图形验证码。
   * captchaAfterFailures = 0 表示每次登录都要求；>0 时同一客户端连续失败到阈值才要求，
   * 兼顾「正常登录无感」与「爆破自动加码」。
   */
  captchaRequired(clientKey) {
    const s = this._cfg().security
    if (!s.captchaEnabled) return false
    const after = Number(s.captchaAfterFailures) || 0
    if (after <= 0) return true
    return (this.failedAttempts.get(clientKey)?.count || 0) >= after
  }

  /** 供 controller 在验证码校验前读取，避免重复取得配置对象。 */
  _newRefreshToken() {
    const token = crypto.randomBytes(48).toString('hex')
    this.refreshStore.set(token, { expiresAt: Date.now() + this._cfg().auth.refreshTtl * 1000 })
    return token
  }

  /** 修改密码后：所有其他会话立即失效，只给当前调用者重新签发一套令牌。 */
  invalidateSessions() {
    this.refreshStore.clear()
    this.failedAttempts.clear()
  }

  _rotateSession() {
    this.invalidateSessions()
    const refreshToken = this._newRefreshToken()
    return {
      accessToken: this._signAccess(),
      expiresIn: this._cfg().auth.accessTtl,
      refreshToken,
      user: this.currentUser()
    }
  }

  /** 后台重置密码：必须验证当前密码，成功后当前页面保持登录、其他设备全部退出。 */
  changePassword(currentPassword, newPassword) {
    const hash = this._cfg().auth.passwordHash
    if (!bcrypt.compareSync(String(currentPassword ?? ''), hash)) {
      logger.audit('auth.password_change_failed', { reason: 'bad_current_password' })
      throw new UnauthorizedError('当前密码不正确')
    }
    assertNewPassword(newPassword, hash)
    const info = saveAdminPasswordHash(bcrypt.hashSync(newPassword, 10))
    const session = this._rotateSession()
    logger.audit('auth.password_changed', { source: 'database', version: info.version })
    return { ...session, password: info }
  }

  /** 放弃网页重置，回退到 .env / config.yaml 中的密码（同样需要验证当前密码）。 */
  revertPassword(currentPassword) {
    if (!bcrypt.compareSync(String(currentPassword ?? ''), this._cfg().auth.passwordHash)) {
      throw new UnauthorizedError('当前密码不正确')
    }
    if (this._cfg().auth.passwordSource !== 'database') {
      throw new BadRequestError('当前没有网页重置的密码，无需回退')
    }
    const info = clearAdminPasswordHash()
    const session = this._rotateSession()
    logger.audit('auth.password_reverted', { source: info.source, version: info.version })
    return { ...session, password: info }
  }

  /** 是否仍在锁定期；窗口或锁定期结束后自动清除计数。 */
  _isLocked(key) {
    const rec = this.failedAttempts.get(key)
    if (!rec) return false
    const now = Date.now()
    if (rec.blockedUntil > now) return true
    if (now - rec.firstAt > ATTEMPT_WINDOW_MS || rec.blockedUntil) this.failedAttempts.delete(key)
    return false
  }

  _recordFailure(key) {
    const now = Date.now()
    const rec = this.failedAttempts.get(key)
    const next = (!rec || now - rec.firstAt > ATTEMPT_WINDOW_MS)
      ? { count: 1, firstAt: now, blockedUntil: 0 }
      : { ...rec, count: rec.count + 1 }
    if (next.count >= MAX_FAILED_ATTEMPTS) next.blockedUntil = now + LOCK_MS
    this.failedAttempts.set(key, next)
    logger.audit('auth.login_failed', { attempts: next.count })
  }

  login(username, password, clientKey = 'unknown') {
    const cfg = this._cfg()

    // 定长摘要 + timingSafeEqual：不因字符串长度或逐字符差异泄露用户名信息。
    const supplied = crypto.createHash('sha256').update(normalizeUsername(username)).digest()
    const expected = crypto.createHash('sha256').update(cfg.auth.username).digest()
    const nameOk = crypto.timingSafeEqual(supplied, expected)
    // 无论用户名是否正确都执行 bcrypt 比较，让两条失败路径耗时一致。
    const passwordOk = bcrypt.compareSync(String(password ?? ''), cfg.auth.passwordHash)
    const valid = nameOk && passwordOk

    if (!valid) {
      // 锁定期内仍允许正确凭据立即登录：单用户自托管没有第二个管理员可以「解锁」，
      // 避免误输几次后连正确密码也被挡在门外。错误凭据保持 429，且不再累加计数。
      if (this._isLocked(clientKey)) throw new TooManyRequestsError('登录失败次数过多，请 30 秒后重试')
      this._recordFailure(clientKey)
      logger.warn('登录失败：凭据不正确')
      throw new UnauthorizedError(INVALID_CREDENTIALS)
    }

    this.failedAttempts.delete(clientKey)
    const refreshToken = this._newRefreshToken()
    const accessToken = this._signAccess()
    logger.audit('auth.login')
    return { accessToken, expiresIn: cfg.auth.accessTtl, refreshToken, user: this.currentUser() }
  }

  _signAccess() {
    const cfg = this._cfg()
    return jwt.sign(
      {
        sub: cfg.auth.username, name: cfg.auth.username, role: 'admin', type: 'access',
        pv: cfg.auth.passwordVersion || 0
      },
      cfg.auth.jwtSecret,
      { expiresIn: cfg.auth.accessTtl }
    )
  }

  verifyAccess(token) {
    if (!token) throw new UnauthorizedError()
    try {
      const payload = jwt.verify(token, this._cfg().auth.jwtSecret)
      const cfg = this._cfg()
      if (payload.type !== 'access') throw new Error('wrong token type')
      // 用户名变更后旧令牌立即失效
      if (payload.sub !== cfg.auth.username) throw new Error('stale subject')
      // 密码被重置后旧令牌立即失效（版本持久化在 DB，重启后依然有效）
      if ((payload.pv || 0) !== (cfg.auth.passwordVersion || 0)) throw new Error('stale password')
      return payload
    } catch {
      throw new UnauthorizedError('登录已过期，请重新登录')
    }
  }

  refresh(refreshToken) {
    const rec = refreshToken && this.refreshStore.get(refreshToken)
    if (!rec) throw new UnauthorizedError('会话已失效，请重新登录')
    if (rec.expiresAt <= Date.now()) { this.refreshStore.delete(refreshToken); throw new UnauthorizedError('会话已失效，请重新登录') }
    // 刷新令牌轮换：旧令牌立即作废
    this.refreshStore.delete(refreshToken)
    const next = crypto.randomBytes(48).toString('hex')
    this.refreshStore.set(next, { expiresAt: Date.now() + this._cfg().auth.refreshTtl * 1000 })
    return {
      accessToken: this._signAccess(),
      expiresIn: this._cfg().auth.accessTtl,
      refreshToken: next,
      user: this.currentUser()
    }
  }

  logout(refreshToken) {
    if (refreshToken) this.refreshStore.delete(refreshToken)
    logger.audit('auth.logout')
  }

  foldersFromCookie(req) {
    const raw = req.cookies?.[FOLDERS_COOKIE]
    if (!raw) return []
    try {
      const payload = jwt.verify(raw, this._cfg().auth.shareSecret)
      return payload.type === 'folders' && Array.isArray(payload.folders) ? payload.folders : []
    } catch { return [] }
  }

  signFoldersCookie(folders) {
    return jwt.sign({ type: 'folders', folders: [...new Set(folders)] }, this._cfg().auth.shareSecret, { expiresIn: '12h' })
  }

  isUnlocked(req, vpath) {
    const p = normalizeVirtual(vpath)
    return this.foldersFromCookie(req).some(f => p === f || p.startsWith(f + '/'))
  }

  /** 逐级校验：返回第一个未解锁的加密目录，否则 null */
  firstLockedAncestor(req, vpath) {
    for (const ancestor of ancestorsOf(vpath)) {
      if (!this.meta.getFolderHash(ancestor)) continue
      if (!this.isUnlocked(req, ancestor)) return ancestor
    }
    return null
  }

  assertFolderAccess(req, vpath) {
    const locked = this.firstLockedAncestor(req, vpath)
    if (locked) throw new FolderLockedError(locked)
  }

  unlockFolder(req, vpath, password) {
    const p = normalizeVirtual(vpath)
    if (!this.meta.getFolderHash(p)) throw new BadRequestError('该目录未加密')
    if (!this.meta.verifyFolderPassword(p, password)) {
      logger.warn('加密目录密码验证失败', { path: p })
      throw new UnauthorizedError('密码不正确，请重试')
    }
    const folders = [...this.foldersFromCookie(req), p]
    logger.audit('folder.unlock', { path: p })
    return this.signFoldersCookie(folders)
  }

  dispose() { clearInterval(this.timer); this.refreshStore.clear(); this.failedAttempts.clear() }
}
