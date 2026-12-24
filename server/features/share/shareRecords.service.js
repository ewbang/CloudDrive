import crypto from 'node:crypto'
import jwt from 'jsonwebtoken'
import { getConfig } from '../../config/index.js'
import { logger } from '../../core/logger.js'
import { BadRequestError, ForbiddenError, NotFoundError, TooManyRequestsError, UnauthorizedError } from '../../core/errors.js'
import { normalizeVirtual } from '../../utils/virtualPath.js'
import { kindOf, isPreviewable } from '../../utils/helpers.js'
import {
  insertShare, selectShare, selectShares, updateShareRow, deleteShareRow, deleteShareRows,
  bumpShare, pruneShares, shareStats
} from '../../config/db.js'

/** 提取码字符集：去掉 0/O/1/I/l 这类易混淆字符 */
const CODE_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'
const CODE_RE = /^[A-Za-z0-9]{2,8}$/
const ID_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'
const DAY = 86_400_000
/** 失效记录保留期：分享失败（过期/已取消）超过一年自动清理 */
const RETENTION_MS = 365 * DAY
/** 提取码暴力尝试保护：同一分享 + 同一 IP 10 分钟内最多 10 次 */
const MAX_ATTEMPTS = 10
const ATTEMPT_WINDOW = 10 * 60_000

const DAY_LABEL = n => `${n} 天`

function randomId(len = 10) {
  const bytes = crypto.randomBytes(len)
  let out = ''
  for (let i = 0; i < len; i++) out += ID_ALPHABET[bytes[i] % ID_ALPHABET.length]
  return out
}

function randomCode(len = 4) {
  const bytes = crypto.randomBytes(len)
  let out = ''
  for (let i = 0; i < len; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length]
  return out
}

function safeEqual(a = '', b = '') {
  const x = Buffer.from(String(a))
  const y = Buffer.from(String(b))
  if (x.length !== y.length) return false
  return crypto.timingSafeEqual(x, y)
}

/**
 * 分享记录（类百度网盘）：
 * 一条记录 = 一个固定短链 /s/<id> + 提取码 + 有效期，可随时改码、改期、取消。
 * 与「直链」的区别：直链是一次性签发的裸地址，记录是可管理、可统计、可回收的分享。
 */
export class ShareRecordsService {
  constructor(ctx) {
    this.ctx = ctx
    /** 提取码尝试计数：key = `${id}:${ip}` */
    this.attempts = new Map()
    this.lastPrune = 0
  }

  get repo() { return this.ctx.repo }
  _cfg() { return getConfig() }

  /* ---------------- 视图模型 ---------------- */

  _absolute(req, relativeUrl) {
    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0]
    return `${proto}://${req.get('host')}${relativeUrl}`
  }

  expireLabel(rec) {
    if (!rec.expiresAt) return '永久有效'
    const days = Math.max(1, Math.round((rec.expiresAt - rec.createdAt) / DAY))
    return DAY_LABEL(days)
  }

  status(rec) {
    if (rec.disabled) return 'disabled'
    if (rec.expiresAt && rec.expiresAt <= Date.now()) return 'expired'
    return 'active'
  }

  /**
   * 分享短链：与百度网盘一致，提取码直接挂在 ?pwd= 上，
   * 对方打开链接即自动填充并验证，不必再手工对着数字敲一遍。
   */
  _link(rec, withCode = true) {
    const base = `/s/${rec.id}`
    return withCode && rec.requireCode ? `${base}?pwd=${encodeURIComponent(rec.code)}` : base
  }

  url(req, rec) { return this._absolute(req, this._link(rec, true)) }

  /** 不带 pwd 的裸链接：想单独告知提取码时用。 */
  urlPlain(req, rec) { return this._absolute(req, this._link(rec, false)) }

  view(rec, req) {
    const status = this.status(rec)
    const url = req ? this.url(req, rec) : this._link(rec, true)
    return {
      ...rec,
      status,
      expireLabel: this.expireLabel(rec),
      url,
      urlPlain: req ? this.urlPlain(req, rec) : this._link(rec, false),
      remainingMs: rec.expiresAt ? Math.max(0, rec.expiresAt - Date.now()) : null,
      // 前端「复制链接及提取码」用的整段文本，和百度网盘一致
      shareText: rec.requireCode ? `链接: ${url} 提取码: ${rec.code}` : `链接: ${url}`
    }
  }

  /* ---------------- 管理端 ---------------- */

  _expiry({ expireMode = 'forever', expireDays = null, expireDate = null }) {
    const mode = ['forever', 'days', 'date'].includes(expireMode) ? expireMode : 'forever'
    if (mode === 'forever') return { expireMode: 'forever', expireDays: null, expiresAt: null }
    if (mode === 'days') {
      const days = Number(expireDays)
      if (!Number.isFinite(days) || days < 1 || days > 3650) throw new BadRequestError('有效期需在 1 ~ 3650 天之间')
      const d = Math.round(days)
      return { expireMode: 'days', expireDays: d, expiresAt: Date.now() + d * DAY }
    }
    // 自定义日期：按当地当天 23:59:59 结束，用户选「今天」不至于立刻失效
    const raw = String(expireDate || '').trim()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new BadRequestError('请选择有效的到期日期')
    const end = new Date(`${raw}T23:59:59`)
    if (Number.isNaN(end.getTime())) throw new BadRequestError('请选择有效的到期日期')
    if (end.getTime() <= Date.now()) throw new BadRequestError('到期时间必须晚于当前时间')
    return { expireMode: 'date', expireDays: null, expiresAt: end.getTime() }
  }

  _code(input, requireCode) {
    if (!requireCode) return randomCode(4)
    const raw = String(input ?? '').trim()
    if (!raw) return randomCode(4)
    if (!CODE_RE.test(raw)) throw new BadRequestError('提取码需为 2 ~ 8 位字母或数字')
    return raw
  }

  async create({ path, code, expireMode, expireDays, expireDate, requireCode = true }, req) {
    const p = normalizeVirtual(path, { allowRoot: false })
    const st = await this.repo.stat(p)
    if (!st) throw new NotFoundError('文件或文件夹不存在')
    const rec = {
      id: randomId(),
      code: this._code(code, requireCode),
      path: p,
      name: st.name,
      isDir: !!st.isDir,
      kind: kindOf(st.name, st.isDir),
      size: Number(st.size) || 0,
      backend: st.backend || 'local',
      requireCode: !!requireCode,
      ...this._expiry({ expireMode, expireDays, expireDate }),
      views: 0,
      downloads: 0,
      disabled: false,
      createdAt: Date.now(),
      lastViewAt: null
    }
    insertShare(rec)
    logger.audit('share.record.create', { id: rec.id, path: p, isDir: rec.isDir, expireMode: rec.expireMode })
    return this.view(selectShare(rec.id), req)
  }

  list(query = {}, req) {
    this._pruneMaybe()
    const { keyword = '', status = 'all', sort = 'created', dir = 'desc', page = 1 } = query
    const pageSize = Math.min(200, Math.max(1, Number(query.pageSize) || 50))
    const offset = (Math.max(1, Number(page) || 1) - 1) * pageSize
    const { total, rows } = selectShares({ keyword, status, sort, dir, limit: pageSize, offset })
    return {
      total,
      page: Math.max(1, Number(page) || 1),
      pageSize,
      // 前端分页条据此渲染页码，避免自己再算一遍
      pages: Math.max(1, Math.ceil(total / pageSize)),
      stats: shareStats(),
      items: rows.map(r => this.view(r, req))
    }
  }

  get(id, req) {
    const rec = selectShare(id)
    if (!rec) throw new NotFoundError('分享记录不存在')
    return this.view(rec, req)
  }

  update(id, patch = {}, req) {
    const rec = selectShare(id)
    if (!rec) throw new NotFoundError('分享记录不存在')
    const next = {}
    if ('requireCode' in patch || 'code' in patch) {
      const requireCode = 'requireCode' in patch ? !!patch.requireCode : rec.requireCode
      next.requireCode = requireCode
      next.code = this._code(patch.code, requireCode)
    }
    if ('expireMode' in patch || 'expireDays' in patch || 'expireDate' in patch) {
      Object.assign(next, this._expiry({
        expireMode: patch.expireMode ?? rec.expireMode,
        expireDays: patch.expireDays ?? rec.expireDays,
        expireDate: patch.expireDate
      }))
    }
    if ('disabled' in patch) {
      next.disabled = !!patch.disabled
      // 重新启用一条已过期的记录没有意义：直接拒绝，提示改有效期
      if (!next.disabled && rec.expiresAt && rec.expiresAt <= Date.now()) {
        throw new BadRequestError('该分享已过期，请先修改有效期再启用')
      }
    }
    updateShareRow(id, next)
    logger.audit('share.record.update', { id, keys: Object.keys(next) })
    return this.view(selectShare(id), req)
  }

  remove(id) {
    const n = deleteShareRow(id)
    if (!n) throw new NotFoundError('分享记录不存在')
    logger.audit('share.record.delete', { id })
    return { removed: n }
  }

  removeMany(ids = []) {
    const list = [...new Set(ids.map(String))].filter(Boolean)
    if (!list.length) throw new BadRequestError('请选择要取消的分享')
    const removed = deleteShareRows(list)
    logger.audit('share.record.delete', { count: removed })
    return { removed }
  }

  /** 失效记录保留一年，与百度网盘的清理策略一致；每小时最多触发一次。 */
  _pruneMaybe() {
    if (Date.now() - this.lastPrune < 3_600_000) return
    this.lastPrune = Date.now()
    try {
      const n = pruneShares(RETENTION_MS)
      if (n) logger.info('已清理失效超过一年的分享记录', { count: n })
    } catch (err) { logger.warn('分享记录清理失败', { error: err.message }) }
  }

  /* ---------------- 访客端 ---------------- */

  _cookieName(id) { return `cd_s_${id}` }
  _seenCookieName(id) { return `cd_sv_${id}` }

  _signAccess(rec) {
    // 有效期取剩余时长与 12 小时的较小值，过期分享的 cookie 不会无限期留存
    const ttlSec = Math.max(60, Math.min(rec.expiresAt ? Math.floor((rec.expiresAt - Date.now()) / 1000) : 43200, 43200))
    return { token: jwt.sign({ sid: rec.id }, this._cfg().auth.shareSecret, { expiresIn: ttlSec }), maxAge: ttlSec * 1000 }
  }

  hasAccess(req, rec) {
    if (!rec.requireCode) return true
    const token = req.cookies?.[this._cookieName(rec.id)]
    if (!token) return false
    try {
      const payload = jwt.verify(token, this._cfg().auth.shareSecret)
      return payload.sid === rec.id
    } catch { return false }
  }

  setAccessCookie(req, res, rec) {
    const { token, maxAge } = this._signAccess(rec)
    res.cookie(this._cookieName(rec.id), token, {
      httpOnly: true, sameSite: 'lax', maxAge,
      secure: req.secure || req.headers['x-forwarded-proto'] === 'https', path: '/'
    })
  }

  clearAccessCookie(req, res, rec) {
    res.clearCookie(this._cookieName(rec.id), { path: '/' })
  }

  /** 取出一条仍可访问的记录：不存在 / 已取消 / 已过期统一按「分享已失效」处理。 */
  requireActive(id) {
    const rec = selectShare(id)
    if (!rec) throw new NotFoundError('分享不存在或已被取消')
    if (rec.disabled) throw new NotFoundError('该分享已被取消')
    if (rec.expiresAt && rec.expiresAt <= Date.now()) throw new NotFoundError('该分享已过期')
    return rec
  }

  _guardAttempts(id, req) {
    const key = `${id}:${req.ip || 'unknown'}`
    const now = Date.now()
    let rec = this.attempts.get(key)
    if (!rec || rec.resetAt < now) { rec = { count: 0, resetAt: now + ATTEMPT_WINDOW }; this.attempts.set(key, rec) }
    if (rec.count >= MAX_ATTEMPTS) throw new TooManyRequestsError('提取码错误次数过多，请十分钟后再试')
    return { rec, key }
  }

  _noteFailure(id, req) {
    const key = `${id}:${req.ip || 'unknown'}`
    const now = Date.now()
    let rec = this.attempts.get(key)
    if (!rec || rec.resetAt < now) { rec = { count: 0, resetAt: now + ATTEMPT_WINDOW }; this.attempts.set(key, rec) }
    rec.count++
    // 顺手清理过期计数，避免长期运行时 Map 无限增长
    if (this.attempts.size > 5000) {
      for (const [k, v] of this.attempts) if (v.resetAt < now) this.attempts.delete(k)
    }
  }

  /** 访客可看到的元信息：不含真实路径，避免泄露目录结构。 */
  publicMeta(req, rec) {
    return {
      id: rec.id,
      name: rec.name,
      isDir: rec.isDir,
      kind: rec.kind,
      size: rec.size,
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt,
      expireLabel: this.expireLabel(rec),
      views: rec.views,
      requireCode: rec.requireCode,
      verified: this.hasAccess(req, rec),
      owner: 'CloudDrive'
    }
  }

  /** 打开分享页：第一次进入计一次浏览（同一浏览器 30 分钟内不重复计数）。 */
  publicOpen(req, res) {
    const rec = this.requireActive(req.params.id)
    const verified = this.hasAccess(req, rec)
    if (verified) {
      const seenKey = this._seenCookieName(rec.id)
      const last = Number(req.cookies?.[seenKey] || 0)
      if (!last || Date.now() - last > 30 * 60_000) {
        bumpShare(rec.id, { view: true })
        res.cookie(seenKey, String(Date.now()), {
          httpOnly: true, sameSite: 'lax', maxAge: 30 * 60_000,
          secure: req.secure || req.headers['x-forwarded-proto'] === 'https', path: '/'
        })
      }
    }
    return this.publicMeta(req, selectShare(rec.id))
  }

  verify(req, res, { code }) {
    const rec = this.requireActive(req.params.id)
    if (!rec.requireCode) return this.publicMeta(req, rec)
    const { key } = this._guardAttempts(rec.id, req)
    // 提取码大小写不敏感：用户手输时不该因为大小写被挡在门外
    if (!safeEqual(String(code || '').toLowerCase(), rec.code.toLowerCase())) {
      this._noteFailure(rec.id, req)
      logger.audit('share.record.denied', { id: rec.id, ip: req.ip })
      throw new UnauthorizedError('提取码不正确')
    }
    this.attempts.delete(key)
    this.setAccessCookie(req, res, rec)
    bumpShare(rec.id, { view: true })
    res.cookie(this._seenCookieName(rec.id), String(Date.now()), {
      httpOnly: true, sameSite: 'lax', maxAge: 30 * 60_000,
      secure: req.secure || req.headers['x-forwarded-proto'] === 'https', path: '/'
    })
    logger.audit('share.record.access', { id: rec.id, ip: req.ip })
    // Cookie 刚写入，req.cookies 里还没有它，这里显式标记已验证
    return { ...this.publicMeta(req, selectShare(rec.id)), verified: true }
  }

  /** 分享目录内的相对路径 → 绝对虚拟路径，越界一律拒绝。 */
  resolveInside(rec, subpath) {
    const rel = String(subpath || '').replace(/\\/g, '/')
    const p = normalizeVirtual(rec.isDir ? `${rec.path}/${rel}` : rec.path)
    if (p !== rec.path && !p.startsWith(`${rec.path}/`)) throw new ForbiddenError('路径超出分享范围')
    return p
  }

  async listDir(req, rec, subpath = '') {
    if (!rec.isDir) throw new BadRequestError('该分享不是文件夹')
    if (!this.hasAccess(req, rec)) throw new UnauthorizedError('请先输入提取码')
    const p = this.resolveInside(rec, subpath)
    const entries = await this.repo.list(p)
    const strip = rec.path === '/' ? 1 : rec.path.length + 1
    return {
      path: p,
      // 只暴露分享根目录之内的相对层级，前端据此拼面包屑，也避免泄露真实目录结构
      relative: p === rec.path ? '' : p.slice(rec.path.length + 1),
      entries: entries.map(e => ({
        name: e.name,
        path: e.path.slice(strip),
        isDir: e.isDir,
        size: e.size,
        mtime: e.mtime,
        kind: kindOf(e.name, e.isDir),
        previewable: !e.isDir && isPreviewable(e.name)
      }))
    }
  }

  /** 下载前校验：提取码（cookie）→ 记录有效性 → 目标必须在分享范围内。 */
  async authorizeDownload(req, rec, subpath) {
    if (!this.hasAccess(req, rec)) throw new UnauthorizedError('请先输入提取码')
    const target = this.resolveInside(rec, subpath)
    const st = await this.repo.stat(target)
    if (!st) throw new NotFoundError('文件不存在或已被删除')
    return { target, stat: st }
  }

  bumpDownload(id) {
    try { bumpShare(id, { download: true }) }
    catch (err) { logger.warn('分享下载计数失败', { error: err.message }) }
  }
}
