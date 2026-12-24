/**
 * 直链服务：把文件虚拟路径编码成可访问的裸地址（/d/<path> 永久直链、/dl/<token> 临时直链），
 * 负责隐藏/加密/匿名策略校验、加密目录的密码页交互，以及最终的文件流式输出。
 * 注意与「分享记录」(/s/<id>) 是两套东西：直链是一次性签发的裸地址，分享记录是可管理的短链。
 */
import { tempLinkRevoked } from '../../config/db.js'
import jwt from 'jsonwebtoken'
import QRCode from 'qrcode'
import { getConfig } from '../../config/index.js'
import { logger } from '../../core/logger.js'
import { ForbiddenError, NotFoundError, BadRequestError, UnauthorizedError } from '../../core/errors.js'
import { normalizeVirtual, baseName, ancestorsOf } from '../../utils/virtualPath.js'
import { serveFileStream } from '../../utils/httpStream.js'
import { FOLDERS_COOKIE } from '../auth/auth.service.js'

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

function passwordPage(path, error = '') {
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>目录已加密 · CloudDrive</title>
<style>
:root{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:#1e293b;background:#f4f6fb}
body{display:grid;place-items:center;min-height:100vh;margin:0}
.card{width:min(400px,92vw);background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:32px;box-shadow:0 18px 48px rgba(15,23,42,.08)}
h1{font-size:20px;margin:0 0 8px}p{color:#64748b;font-size:14px;margin:0 0 20px;word-break:break-all}
input{width:100%;box-sizing:border-box;padding:12px 14px;border:1px solid #cbd5e1;border-radius:10px;font-size:15px;outline:none}
input:focus{border-color:#2563eb;box-shadow:0 0 0 3px rgba(37,99,235,.12)}
button{width:100%;margin-top:14px;padding:12px;border:0;border-radius:10px;background:#2563eb;color:#fff;font-size:15px;cursor:pointer}
.err{color:#dc2626;font-size:13px;margin-top:10px}
</style></head><body><div class="card">
<h1>🔒 该目录已加密</h1><p>${escapeHtml(path)}</p>
<form method="post"><input type="password" name="password" placeholder="请输入访问密码" autofocus required>
<button type="submit">解锁并访问</button></form>
${error ? `<div class="err">${escapeHtml(error)}</div>` : ''}
</div></body></html>`
}

export class ShareService {
  constructor(ctx) {
    this.ctx = ctx
  }

  get repo() { return this.ctx.repo }
  get auth() { return this.ctx.auth }
  get meta() { return this.ctx.meta }
  _cfg() { return getConfig() }

  _absolute(req, relativeUrl) {
    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0]
    return `${proto}://${req.get('host')}${relativeUrl}`
  }

  _encodePath(vpath) {
    return '/d' + normalizeVirtual(vpath).split('/').map(encodeURIComponent).join('/')
  }

  async createLink(vpath, { type = 'permanent', expires = null }, req) {
    const p = normalizeVirtual(vpath)
    const st = await this.repo.stat(p)
    if (!st) throw new NotFoundError('文件不存在')
    const cfg = this._cfg()
    const ttl = Number(expires) > 0 ? Number(expires) : cfg.share.tempLinkTtlSeconds
    let relativeUrl
    let expiresAt = null
    if (type === 'temp') {
      const token = jwt.sign({ path: p, type: 'temp', issuedAt: Date.now() }, cfg.auth.shareSecret, { expiresIn: ttl })
      relativeUrl = `/dl/${token}`
      expiresAt = new Date(Date.now() + ttl * 1000).toISOString()
    } else {
      relativeUrl = this._encodePath(p)
    }
    const url = this._absolute(req, relativeUrl)
    let ossDirectUrl = null
    try {
      ossDirectUrl = await this.repo.presignedUrl(p, { expires: ttl, download: true, filename: st.name })
    } catch { /* 非 OSS 后端忽略 */ }
    logger.audit('share.link', { path: p, type })
    return { url, relativeUrl, path: p, type, expiresAt, ossDirectUrl, qrDataUrl: await this.qr(url) }
  }

  async qr(url, size = null) {
    const cfg = this._cfg()
    const width = Math.min(1024, Math.max(64, Number(size || cfg.share.qrSize) || 256))
    return QRCode.toDataURL(String(url), { width, margin: 1, color: { dark: '#0f172aff', light: '#ffffffff' } })
  }

  verifyTemp(token) {
    try {
      const payload = jwt.verify(token, this._cfg().auth.shareSecret)
      if (payload.type !== 'temp' || !payload.path) throw new Error('invalid')
      if (tempLinkRevoked(ancestorsOf(payload.path), payload.issuedAt ?? payload.iat * 1000)) throw new Error('revoked')
      return normalizeVirtual(payload.path)
    } catch { throw new UnauthorizedError('直链已过期或无效') }
  }

  _hasValidSession(req) {
    const token = req.cookies?.cd_refresh
    return !!token && this.auth.refreshStore.has(token)
  }

  /** 处理 /d/<path> 与 /dl/<token> 直链：隐藏/加密/匿名策略校验 + 密码页 + 流式输出 */
  async serveDirect(req, res, vpath, { fromToken = false, download } = {}) {
    const p = normalizeVirtual(vpath)
    const cfg = this._cfg()
    const st = await this.repo.stat(p)
    if (!st || st.isDir) throw new NotFoundError('文件不存在')
    // 下载语义由调用方决定：分享页的「下载」按钮显式传 true，裸直链 / 临时直链仍看 query
    // （默认 inline，供图片/视频内嵌与预览使用）。不传则回退到 ?download=1。
    const asAttachment = download === undefined ? req.query.download === '1' : download === true

    // 只有裸 /d/<路径> 需要登录：它只是路径编码、无法撤销，是唯一可被枚举的入口。
    // /dl/<token> 是签名过的临时授权，/s/<id>/raw 已通过提取码验证后才走到这里，
    // 两者都是显式授权，再要求登录会把正常的匿名分享链接一并打死。
    if (!fromToken && cfg.security.requireAuthDirectLink && !this._hasValidSession(req)) {
      throw new ForbiddenError('该站点要求登录后才能使用直链')
    }
    // 隐藏文件：路径中任意一段命中规则都视为隐藏
    let hidden = false
    for (const ancestor of ancestorsOf(p)) {
      const seg = baseName(ancestor)
      if (!seg) continue
      if (cfg.security.hiddenRegexes.some(re => re.test(seg)) || this.meta.isHidden(ancestor)) { hidden = true; break }
    }
    if (hidden && !cfg.security.allowDirectLinkHidden && !fromToken) {
      throw new ForbiddenError('隐藏文件禁止通过直链访问')
    }

    const locked = this.auth.firstLockedAncestor(req, p)
    if (locked) {
      if (!cfg.security.allowDirectLinkEncrypted) throw new ForbiddenError('加密目录已禁用直链分享，请登录网盘后访问')
      if (req.method === 'POST') {
        const password = req.body?.password || ''
        if (!this.meta.verifyFolderPassword(locked, password)) {
          res.status(401).type('html').send(passwordPage(locked, '密码不正确，请重试'))
          return
        }
        const folders = [...this.auth.foldersFromCookie(req), locked]
        res.cookie(FOLDERS_COOKIE, this.auth.signFoldersCookie(folders), {
          httpOnly: true, sameSite: 'lax', secure: req.secure || req.headers['x-forwarded-proto'] === 'https', path: '/'
        })
        return res.redirect(302, req.originalUrl)
      }
      res.status(401).type('html').send(passwordPage(locked))
      return
    }

    if (req.query.direct === '1') {
      const url = await this.repo.presignedUrl(p, { download: asAttachment, filename: st.name })
      if (url) return res.redirect(302, url)
    }
    logger.audit('share.access', { path: p, token: fromToken })
    return serveFileStream(req, res, { repo: this.repo, path: p, download: asAttachment })
  }
}
