import crypto from 'node:crypto'
import { Transform } from 'node:stream'
import jwt from 'jsonwebtoken'
import { getConfig } from '../../config/index.js'
import { logger } from '../../core/logger.js'
import {
  BadRequestError, ForbiddenError, NotFoundError, PayloadTooLargeError, TooManyRequestsError, UnauthorizedError
} from '../../core/errors.js'
import { normalizeVirtual, joinVirtual, validateName, dedupeName } from '../../utils/virtualPath.js'
import { isActiveContent } from '../../utils/activeContent.js'
import {
  insertCollect, selectCollect, selectCollects, updateCollectRow, deleteCollectRow, bumpCollect,
  insertCollectItem, selectCollectItems, collectItemCount, deleteCollectItemsOf
} from '../../config/db.js'

/** 访问码字符集：与分享提取码保持一致，去掉易混淆字符 */
const CODE_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'
const CODE_RE = /^[A-Za-z0-9]{2,8}$/
const ID_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'
const DAY = 86_400_000
/** 访问码尝试保护：同一收集 + 同一 IP 10 分钟 10 次 */
const MAX_ATTEMPTS = 10
const ATTEMPT_WINDOW = 10 * 60_000
/** 提交者留言长度上限，避免匿名提交往库里灌长文本 */
const MAX_NOTE = 200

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

/** 流式字节计数：Content-Length 缺失或被伪造时兜底，超限立即中断。 */
function limitStream(max) {
  let total = 0
  const stream = new Transform({
    transform(chunk, _enc, cb) {
      total += chunk.length
      if (total > max) return cb(new PayloadTooLargeError(`单个文件不能超过 ${(max / 1024 / 1024).toFixed(0)} MB`))
      cb(null, chunk)
    }
  })
  return { stream, bytes: () => total }
}

/**
 * 文件收集（免登录提交）：
 * 一条记录 = 一个公开入口 /c/<id>，访客无需账号即可把文件上传到指定目录。
 * 与「分享」正好相反：分享是把文件送出去，收集是把文件收进来。
 *
 * 安全边界：
 * - 目标目录由管理员指定，提交者只能写文件，不能列目录、不能读、不能删；
 * - 文件名经 validateName 校验，天然挡住路径穿越，重名自动改名而不是覆盖；
 * - 可选访问码 + 有效期 + 单文件上限，访问码用 httpOnly Cookie 换取，10 分钟 10 次防爆破。
 */
export class CollectService {
  constructor(ctx) {
    this.ctx = ctx
    /** 访问码尝试计数：key = `${id}:${ip}` */
    this.attempts = new Map()
  }

  get repo() { return this.ctx.repo }
  _cfg() { return getConfig() }

  /* ---------------- 视图模型 ---------------- */

  _absolute(req, relativeUrl) {
    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0]
    return `${proto}://${req.get('host')}${relativeUrl}`
  }

  expireLabel(rec) {
    if (!rec.expiresAt) return '长期有效'
    const days = Math.max(1, Math.round((rec.expiresAt - rec.createdAt) / DAY))
    return `${days} 天内有效`
  }

  status(rec) {
    if (rec.disabled) return 'disabled'
    if (rec.expiresAt && rec.expiresAt <= Date.now()) return 'expired'
    return 'active'
  }

  /* 上限标签：大于 1 GB 时换算成 GB，避免访客看到「2048 MB」这种数字 */
  _sizeLabel(bytes) {
    const mb = Number(bytes) / 1024 / 1024
    if (!Number.isFinite(mb) || mb <= 0) return ''
    if (mb >= 1024) return `${Number((mb / 1024).toFixed(mb % 1024 === 0 ? 0 : 1))} GB`
    return `${Math.round(mb)} MB`
  }

  view(rec, req) {
    const link = `/c/${rec.id}`
    return {
      ...rec,
      code: rec.code || '',
      status: this.status(rec),
      expireLabel: this.expireLabel(rec),
      url: req ? this._absolute(req, link) : link,
      relativeUrl: link,
      inviteText: rec.requireCode
        ? `文件收集：${rec.name}\n链接: ${req ? this._absolute(req, link) : link} 访问码: ${rec.code}`
        : `文件收集：${rec.name}\n链接: ${req ? this._absolute(req, link) : link}`,
      maxSizeLabel: rec.maxSize
        ? this._sizeLabel(rec.maxSize)
        : `站点默认 ${this._sizeLabel(this._cfg().upload.maxFileSizeBytes)}`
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
    const raw = String(expireDate || '').trim()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new BadRequestError('请选择有效的到期日期')
    const end = new Date(`${raw}T23:59:59`)
    if (Number.isNaN(end.getTime())) throw new BadRequestError('请选择有效的到期日期')
    if (end.getTime() <= Date.now()) throw new BadRequestError('到期时间必须晚于当前时间')
    return { expireMode: 'date', expireDays: null, expiresAt: end.getTime() }
  }

  _code(input, requireCode) {
    if (!requireCode) return ''
    const raw = String(input ?? '').trim()
    if (!raw) return randomCode(4)
    if (!CODE_RE.test(raw)) throw new BadRequestError('访问码需为 2 ~ 8 位字母或数字')
    return raw
  }

  _maxSize(input) {
    if (input === null || input === undefined || input === '') return null
    const mb = Number(input)
    if (!Number.isFinite(mb) || mb <= 0) throw new BadRequestError('单文件上限需为正数')
    const bytes = Math.round(mb * 1024 * 1024)
    const cap = this._cfg().upload.maxFileSizeBytes
    // 不允许超过站点总上限，否则配置形同虚设
    return Math.min(bytes, cap)
  }

  async _assertTarget(path) {
    const p = normalizeVirtual(path, { allowRoot: false })
    const st = await this.repo.stat(p)
    if (!st) throw new NotFoundError('目标文件夹不存在')
    if (!st.isDir) throw new BadRequestError('目标位置必须是文件夹')
    return p
  }

  async create({ name, description = '', path, requireCode = false, code = '', expireMode, expireDays, expireDate, maxSize = null }, req) {
    const title = String(name || '').trim()
    if (!title) throw new BadRequestError('请填写收集名称')
    if (title.length > 60) throw new BadRequestError('收集名称不能超过 60 个字符')
    const target = await this._assertTarget(path)
    const rec = {
      id: randomId(),
      name: title,
      description: String(description || '').slice(0, 500),
      path: target,
      requireCode: !!requireCode,
      code: this._code(code, requireCode),
      ...this._expiry({ expireMode, expireDays, expireDate }),
      maxSize: this._maxSize(maxSize),
      disabled: false,
      views: 0, files: 0, bytes: 0,
      createdAt: Date.now(),
      updatedAt: null
    }
    insertCollect(rec)
    logger.audit('collect.create', { id: rec.id, path: target, requireCode: rec.requireCode })
    return this.view(selectCollect(rec.id), req)
  }

  list(query = {}, req) {
    const { keyword = '', status = 'all', page = 1 } = query
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 50))
    const offset = (Math.max(1, Number(page) || 1) - 1) * pageSize
    const { total, rows } = selectCollects({ keyword, status, limit: pageSize, offset })
    return {
      total, page: Math.max(1, Number(page) || 1), pageSize,
      pages: Math.max(1, Math.ceil(total / pageSize)),
      items: rows.map(r => this.view(r, req))
    }
  }

  get(id, req) {
    const rec = selectCollect(id)
    if (!rec) throw new NotFoundError('收集任务不存在')
    return this.view(rec, req)
  }

  async update(id, patch = {}, req) {
    const rec = selectCollect(id)
    if (!rec) throw new NotFoundError('收集任务不存在')
    const next = {}
    if ('name' in patch) {
      const title = String(patch.name || '').trim()
      if (!title) throw new BadRequestError('请填写收集名称')
      if (title.length > 60) throw new BadRequestError('收集名称不能超过 60 个字符')
      next.name = title
    }
    if ('description' in patch) next.description = String(patch.description || '').slice(0, 500)
    if ('path' in patch && patch.path) next.path = await this._assertTarget(patch.path)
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
    if ('maxSize' in patch) next.maxSize = this._maxSize(patch.maxSize)
    if ('disabled' in patch) {
      next.disabled = !!patch.disabled
      if (!next.disabled && rec.expiresAt && rec.expiresAt <= Date.now()) {
        throw new BadRequestError('该收集已过期，请先修改有效期再启用')
      }
    }
    updateCollectRow(id, next)
    logger.audit('collect.update', { id, keys: Object.keys(next) })
    return this.view(selectCollect(id), req)
  }

  remove(id) {
    const rec = selectCollect(id)
    if (!rec) throw new NotFoundError('收集任务不存在')
    deleteCollectItemsOf(id)
    const n = deleteCollectRow(id)
    logger.audit('collect.delete', { id, files: rec.files })
    return { removed: n }
  }

  items(id, { page = 1, pageSize = 50 } = {}) {
    const rec = selectCollect(id)
    if (!rec) throw new NotFoundError('收集任务不存在')
    const size = Math.min(200, Math.max(1, Number(pageSize) || 50))
    const offset = (Math.max(1, Number(page) || 1) - 1) * size
    return {
      total: collectItemCount(id),
      items: selectCollectItems(id, { limit: size, offset })
    }
  }

  /* ---------------- 访客端 ---------------- */

  _cookieName(id) { return `cd_c_${id}` }

  _signAccess(rec) {
    const ttlSec = Math.max(60, Math.min(rec.expiresAt ? Math.floor((rec.expiresAt - Date.now()) / 1000) : 43200, 43200))
    return { token: jwt.sign({ cid: rec.id }, this._cfg().auth.shareSecret, { expiresIn: ttlSec }), maxAge: ttlSec * 1000 }
  }

  hasAccess(req, rec) {
    if (!rec.requireCode) return true
    const token = req.cookies?.[this._cookieName(rec.id)]
    if (!token) return false
    try {
      const payload = jwt.verify(token, this._cfg().auth.shareSecret)
      return payload.cid === rec.id
    } catch { return false }
  }

  setAccessCookie(req, res, rec) {
    const { token, maxAge } = this._signAccess(rec)
    res.cookie(this._cookieName(rec.id), token, {
      httpOnly: true, sameSite: 'lax', maxAge,
      secure: req.secure || req.headers['x-forwarded-proto'] === 'https', path: '/'
    })
  }

  requireActive(id) {
    const rec = selectCollect(id)
    if (!rec) throw new NotFoundError('收集链接不存在或已被删除')
    if (rec.disabled) throw new NotFoundError('该收集已暂停收件')
    if (rec.expiresAt && rec.expiresAt <= Date.now()) throw new NotFoundError('该收集已过期')
    return rec
  }

  _guardAttempts(id, req) {
    const key = `${id}:${req.ip || 'unknown'}`
    const now = Date.now()
    let rec = this.attempts.get(key)
    if (!rec || rec.resetAt < now) { rec = { count: 0, resetAt: now + ATTEMPT_WINDOW }; this.attempts.set(key, rec) }
    if (rec.count >= MAX_ATTEMPTS) throw new TooManyRequestsError('访问码错误次数过多，请十分钟后再试')
    return { rec, key }
  }

  _noteFailure(id, req) {
    const key = `${id}:${req.ip || 'unknown'}`
    const now = Date.now()
    let rec = this.attempts.get(key)
    if (!rec || rec.resetAt < now) { rec = { count: 0, resetAt: now + ATTEMPT_WINDOW }; this.attempts.set(key, rec) }
    rec.count++
    if (this.attempts.size > 5000) {
      for (const [k, v] of this.attempts) if (v.resetAt < now) this.attempts.delete(k)
    }
  }

  /** 访客可见信息：不暴露目标目录与已有文件，避免把收集口变成目录探测工具。 */
  publicMeta(req, rec) {
    // 没有单独设置时回落到站点上限：访客能提前知道体积限制，前端也能在选文件时先挡一次
    const cap = rec.maxSize || this._cfg().upload.maxFileSizeBytes || null
    return {
      id: rec.id,
      name: rec.name,
      description: rec.description || '',
      requireCode: rec.requireCode,
      verified: this.hasAccess(req, rec),
      expiresAt: rec.expiresAt,
      expireLabel: this.expireLabel(rec),
      maxSizeLabel: cap ? this._sizeLabel(cap) : '不限',
      maxSize: cap,
      owner: 'CloudDrive'
    }
  }

  publicOpen(req, res) {
    const rec = this.requireActive(req.params.id)
    if (this.hasAccess(req, rec)) bumpCollect(rec.id, { view: true })
    return this.publicMeta(req, selectCollect(rec.id))
  }

  verify(req, res, { code }) {
    const rec = this.requireActive(req.params.id)
    if (!rec.requireCode) return this.publicMeta(req, rec)
    const { key } = this._guardAttempts(rec.id, req)
    if (!safeEqual(String(code || '').toLowerCase(), String(rec.code || '').toLowerCase())) {
      this._noteFailure(rec.id, req)
      logger.audit('collect.denied', { id: rec.id, ip: req.ip })
      throw new UnauthorizedError('访问码不正确')
    }
    this.attempts.delete(key)
    this.setAccessCookie(req, res, rec)
    bumpCollect(rec.id, { view: true })
    logger.audit('collect.access', { id: rec.id, ip: req.ip })
    return { ...this.publicMeta(req, selectCollect(rec.id)), verified: true }
  }

  /**
   * 接收一个文件：流式写入目标目录，不经过内存缓冲。
   * 目标是管理员指定的固定目录，提交者无法影响落盘位置。
   */
  async receiveUpload(req, rec, { name, note } = {}) {
    if (!this.hasAccess(req, rec)) throw new UnauthorizedError('请先输入访问码')
    const filename = validateName(String(name || '').trim())
    // 收集口完全匿名：网页/脚本文件与本站同源打开即可执行脚本，必须拒收。
    if (isActiveContent(filename)) throw new BadRequestError('不支持上传网页或脚本类文件')
    const dirStat = await this.repo.stat(rec.path)
    if (!dirStat || !dirStat.isDir) throw new NotFoundError('收集目标文件夹已不存在，请联系管理员调整')

    const max = Number(rec.maxSize) || this._cfg().upload.maxFileSizeBytes
    const declared = Number(req.headers['x-file-size'] || req.headers['content-length'] || 0)
    if (declared && declared > max) {
      throw new PayloadTooLargeError(`单个文件不能超过 ${(max / 1024 / 1024).toFixed(0)} MB`)
    }

    const entries = await this.repo.list(rec.path)
    const names = entries.map(e => e.name)
    // 匿名提交绝不允许覆盖已有文件：重名一律改名，避免投递即破坏原文件
    const finalName = names.includes(filename) ? dedupeName(filename, names) : filename
    const targetPath = joinVirtual(rec.path, finalName)
    if (!targetPath.startsWith(`${rec.path}/`) && rec.path !== '/') throw new ForbiddenError('目标路径超出收集范围')

    const { stream, bytes } = limitStream(max)
    let entry
    try {
      entry = await this.repo.write(targetPath, req.pipe(stream), { overwrite: false, size: declared || null })
    } catch (err) {
      // 传输中断时清掉半截文件，避免在网盘里留下无法打开的残件
      await this.repo.remove(targetPath).catch(() => {})
      throw err
    }
    const size = Number(entry?.size ?? bytes()) || 0
    if (!size) {
      await this.repo.remove(targetPath).catch(() => {})
      throw new BadRequestError('文件内容为空，请重新选择')
    }

    const text = String(note || '').trim().slice(0, MAX_NOTE)
    const item = insertCollectItem({
      collectId: rec.id, name: finalName, path: targetPath, size,
      note: text, ip: req.ip, ua: String(req.headers['user-agent'] || '').slice(0, 300),
      createdAt: Date.now()
    })
    bumpCollect(rec.id, { files: 1, bytes: size })
    logger.audit('collect.upload', { id: rec.id, name: finalName, size, ip: req.ip })
    return { name: finalName, size, path: targetPath, item }
  }
}
