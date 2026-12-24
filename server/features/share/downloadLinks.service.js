/**
 * 免登录下载链接（「获取下载链接」）。
 *
 * 与既有两套分享的区别：
 *   /d/<路径>      永久直链：只是路径编码，站点开启 requireAuthDirectLink 后仍需登录，且无法撤销
 *   /dl/<jwt>      临时直链：签名可过期，但仍受隐藏/加密目录策略约束，且重启（未配 SHARE_SECRET）会失效
 *   /s/<id>        分享记录：可管理，但对方要打开分享页、可能还要输提取码
 *   /fd/<token>    本模块：管理员显式签发的「拿到地址就能下载」链接
 *
 * 设计要点：
 *   1. token 是 32 字节随机数，库里只存 SHA-256 哈希 —— 不依赖 SHARE_SECRET，服务重启、
 *      整库备份恢复后链接依然有效；数据库泄露也不会直接给出可用链接。
 *   2. 落库是为了可撤销：revoke 后该 jti 立即失效，不必等到期；过期/撤销记录带下载次数。
 *   3. 链接是显式授权，因此**有意**绕过登录、隐藏文件、加密目录密码三道检查；
 *      但只要文件被删除/改名/移动，stat 失败即自动失效。
 *   4. 响应强制 Content-Disposition: attachment，不会在浏览器里变成在线预览。
 */
import crypto from 'node:crypto'
import QRCode from 'qrcode'
import { getConfig } from '../../config/index.js'
import { logger } from '../../core/logger.js'
import { AppError, BadRequestError, NotFoundError } from '../../core/errors.js'
import { normalizeVirtual } from '../../utils/virtualPath.js'
import { serveFileStream } from '../../utils/httpStream.js'
import { isProviderDefaultDomain } from '../../storage/providers/cdnUrl.js'
import {
  insertDownloadLink, selectDownloadLink, selectDownloadLinkByTokenHash,
  selectDownloadLinks, revokeDownloadLink, bumpDownloadLink, pruneDownloadLinks
} from '../../config/db.js'

const MIN_TTL = 60                 // 1 分钟
const MAX_TTL = 365 * 24 * 3600   // 1 年
const PRUNE_INTERVAL = 3600_000
const ID_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'
/** 签名直链的有效期上限：对象存储对临时签名普遍限制在 7 天内。 */
const CDN_MAX_TTL = 7 * 24 * 3600
const CDN_PROBE_TIMEOUT = 4000
const CDN_PROBE_CACHE_TTL = 5 * 60_000

function urlHost(url) {
  try { return new URL(String(url)).host } catch { return '' }
}

function ttlLabel(seconds) {
  if (seconds >= 86400) return `${Math.round(seconds / 86400)} 天`
  if (seconds >= 3600) return `${Math.round(seconds / 3600)} 小时`
  return `${Math.round(seconds / 60)} 分钟`
}

function randomId(len = 12) {
  const bytes = crypto.randomBytes(len)
  let out = ''
  for (let i = 0; i < len; i++) out += ID_ALPHABET[bytes[i] % ID_ALPHABET.length]
  return out
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex')
}

/** expiresIn：null / 0 / 'forever' = 永久；数字（秒）限制在 1 分钟 ~ 1 年。 */
export function normalizeTtl(input) {
  if (input == null || input === '' || input === 0 || input === '0' || input === 'forever' || input === 'never') return null
  const n = Number(input)
  if (!Number.isFinite(n) || n < MIN_TTL || n > MAX_TTL) {
    throw new BadRequestError(`有效期需在 ${MIN_TTL} 秒到 ${MAX_TTL} 秒之间，或填 forever 表示永久`)
  }
  return Math.floor(n)
}

function linkExpiredPage(message) {
  const safe = String(message).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>下载链接不可用 · CloudDrive</title>
<style>body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f4f6fb;color:#1e293b;display:grid;place-items:center;min-height:100vh;margin:0}
.card{width:min(420px,92vw);background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:32px;box-shadow:0 18px 48px rgba(15,23,42,.08)}
h1{font-size:20px;margin:0 0 10px}p{color:#64748b;font-size:14px;line-height:1.8;margin:0}</style></head>
<body><div class="card"><h1>🔗 下载链接不可用</h1><p>${safe}</p><p style="margin-top:14px">请向分享者索取新的下载链接。</p></div></body></html>`
}

export { linkExpiredPage }

export class DownloadLinksService {
  constructor(ctx) {
    this.ctx = ctx
    this.lastPrune = 0
    /** CDN 域名是否允许匿名直读的短期缓存，避免每打开一次对话框都发一次探测请求。 */
    this.cdnProbe = new Map()
  }

  get repo() { return this.ctx.repo }
  _cfg() { return getConfig() }

  _absolute(req, relativeUrl) {
    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0]
    return `${proto}://${req.get('host')}${relativeUrl}`
  }

  _maybePrune() {
    const now = Date.now()
    if (now - this.lastPrune < PRUNE_INTERVAL) return
    this.lastPrune = now
    try { pruneDownloadLinks() } catch (err) { logger.warn('清理失效下载链接失败', { error: err.message }) }
  }

  /** 视图模型：不要把 tokenHash 或完整路径以外的内部字段透给前端。 */
  _view(rec) {
    const now = Date.now()
    return {
      id: rec.id,
      path: rec.path,
      name: rec.name,
      size: rec.size,
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt,
      downloads: rec.downloads,
      lastDownloadAt: rec.lastDownloadAt,
      status: rec.revoked ? 'revoked' : (rec.expiresAt && rec.expiresAt <= now ? 'expired' : 'active')
    }
  }

  /** 签发一条新的匿名下载链接。只对文件生效，文件夹请用「分享链接」。 */
  async create(vpath, { expiresIn = null } = {}, req) {
    const p = normalizeVirtual(vpath)
    const st = await this.repo.stat(p)
    if (!st) throw new NotFoundError('文件不存在')
    if (st.isDir) throw new BadRequestError('只能为文件生成下载链接；文件夹请先打包或改用「分享链接」')

    const ttl = normalizeTtl(expiresIn)
    const id = randomId()
    const token = crypto.randomBytes(32).toString('base64url')
    const now = Date.now()
    const rec = insertDownloadLink({
      id,
      tokenHash: hashToken(token),
      path: p,
      name: st.name,
      size: Number(st.size) || 0,
      expiresAt: ttl ? now + ttl * 1000 : null,
      createdAt: now,
      createdBy: req?.user?.sub || null
    })
    this._maybePrune()

    const relativeUrl = `/fd/${token}`
    const url = this._absolute(req, relativeUrl)
    const cfg = this._cfg()
    const qrDataUrl = await QRCode.toDataURL(url, {
      width: Math.min(1024, Math.max(64, Number(cfg.share.qrSize) || 256)),
      margin: 1, color: { dark: '#0f172aff', light: '#ffffffff' }
    })
    logger.audit('download_link.create', { id, path: p, expiresAt: rec.expiresAt })
    return {
      ...this._view(rec),
      url, relativeUrl, anonymous: true,
      qrDataUrl
    }
  }

  /** 按文件列历史链接（含已撤销/已过期），供管理接口与回归脚本使用；对话框不再展示历史列表。 */
  list(vpath) {
    const p = vpath ? normalizeVirtual(vpath) : ''
    return selectDownloadLinks({ path: p, limit: p ? 50 : 200 }).map(r => this._view(r))
  }

  /**
   * CDN 直链下载：给云存储文件一条「不经过本站」的对象地址。
   *
   * 域名规则（用户明确要求）：配置了自定义域名就用自定义域名，否则用厂商默认 CDN 域名
   * （OSS <Bucket>.<Endpoint>、COS <Bucket>.cos.<Region>.myqcloud.com、KODO 下载域名、
   * USS 默认域名）。本地存储没有 CDN，直接返回 available=false。
   *
   * 明文地址只有「存储桶允许匿名读取」时才能用，所以先发一个 1 字节的 Range 请求探测；
   * 私有空间探测失败时自动回退到 SDK 预签名地址（同样走自定义域名，只是带签名与有效期）。
   * 这两条路径都绕开本站鉴权，前端必须提示无法单独撤销。
   */
  async cdn(vpath, { expiresIn = null } = {}) {
    const p = normalizeVirtual(vpath)
    const st = await this.repo.stat(p)
    if (!st) throw new NotFoundError('文件不存在')
    if (st.isDir) throw new BadRequestError('只能为文件生成 CDN 直链；文件夹请用「分享链接」')

    const target = this.repo.cdnTarget(p)
    if (!target) {
      return {
        available: false, provider: 'local', providerName: '本地存储',
        reason: '本地存储没有 CDN 直链，直接用「下载链接」即可。'
      }
    }

    const base = {
      available: true, provider: target.provider, providerName: target.providerName,
      customDomain: target.customDomain
    }
    const ttl = Math.min(CDN_MAX_TTL, Math.max(60, Number(expiresIn) || CDN_MAX_TTL))

    if (await this._cdnAnonymousReadable(target.domain, target.url)) {
      return {
        ...base,
        url: target.url, domain: target.domain, signed: false, expiresAt: null,
        note: `${target.customDomain ? '已使用自定义域名' : `未配置自定义域名，使用${target.providerName}默认域名`} ${target.domain}；`
          + '直连对象存储 / CDN，不经过本站，下载不占服务器带宽。此链接不带签名，只要文件仍在且允许匿名读取就一直有效，'
          + '无法在本站单独撤销。'
      }
    }

    let signedUrl = null
    try {
      signedUrl = await this.repo.presignedUrl(p, { expires: ttl, download: true, filename: st.name })
    } catch (err) {
      logger.warn('CDN 直链签名回退失败', { path: p, reason: err?.message || String(err) })
    }
    if (signedUrl) {
      const host = urlHost(signedUrl) || target.domain
      return {
        ...base,
        url: signedUrl, domain: host,
        // 以最终签发的地址为准：个别 SDK 可能没把自定义域名带进签名 URL
        customDomain: !isProviderDefaultDomain(host),
        signed: true, expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
        note: `空间不允许匿名读取，已自动改用${target.providerName}签名直链（有效 ${ttlLabel(ttl)}），同样不经过本站服务器；`
          + '过期后需重新获取，且无法在本站单独撤销。'
      }
    }
    return {
      ...base,
      available: false, url: null, domain: target.domain, signed: false, expiresAt: null,
      reason: `${target.providerName} 未开放匿名读取，且当前配置无法签发外链（私有服务请改用「下载链接」，或到云端绑定并放行公开域名）。`
    }
  }

  /** 1 字节 Range 探测：比 HEAD 兼容性更好（有些 CDN 直接拒 HEAD）。结果按域名缓存 5 分钟。 */
  async _cdnAnonymousReadable(domain, url) {
    const hit = this.cdnProbe.get(domain)
    if (hit && Date.now() - hit.at < CDN_PROBE_CACHE_TTL) return hit.ok
    let ok = false
    try {
      const res = await fetch(url, {
        method: 'GET', headers: { Range: 'bytes=0-0' },
        signal: AbortSignal.timeout(CDN_PROBE_TIMEOUT)
      })
      ok = res.ok
      // 拿到响应头即可判定，不必把整个文件读进内存
      try { await res.body?.cancel() } catch { /* 连接已关闭 */ }
    } catch { ok = false }
    this.cdnProbe.set(domain, { ok, at: Date.now() })
    return ok
  }

  revoke(id) {
    if (!id) throw new BadRequestError('缺少链接 ID')
    const rec = selectDownloadLink(id)
    if (!rec) throw new NotFoundError('下载链接不存在')
    if (!rec.revoked) revokeDownloadLink(id)
    logger.audit('download_link.revoke', { id, path: rec.path })
    return { ok: true, id, status: 'revoked' }
  }

  /** 匿名入口：哈希查库 + 有效性校验。失败统一 410，避免区分「不存在/已撤销/已过期」被拿来枚举。 */
  verify(token) {
    const rec = selectDownloadLinkByTokenHash(hashToken(token))
    if (!rec || rec.revoked) throw new AppError('LINK_INVALID', '下载链接已失效或已被撤销', 410)
    if (rec.expiresAt && rec.expiresAt <= Date.now()) throw new AppError('LINK_INVALID', '下载链接已过期', 410)
    return rec
  }

  /**
   * 输出文件字节。刻意不复用 ShareService.serveDirect：那条路径会检查登录态、
   * 隐藏规则与加密目录密码，而这里的链接本身就是管理员对**这一个文件**的显式授权。
   */
  async serve(req, res, token) {
    const rec = this.verify(token)
    const st = await this.repo.stat(rec.path)
    if (!st || st.isDir) throw new NotFoundError('文件已被删除或移动，下载链接自动失效')

    // 云存储用 302 把浏览器直接送到带 attachment 的签名地址，文件字节不经过本站；
    // 本地存储没有外链，继续走下面的服务器流式代理。
    if (req.query.direct === '1') {
      const url = await this.repo.presignedUrl(rec.path, { download: true, filename: st.name })
      if (url) return res.redirect(302, url)
    }

    // 代理/CDN 不要缓存匿名下载内容；全局 X-Robots-Tag 仍由 securityHeaders 统一添加
    res.setHeader('Cache-Control', 'private, no-store')
    const isHead = req.method === 'HEAD'
    const rangeHeader = String(req.headers.range || '')
    const firstChunk = !rangeHeader || /^bytes=0-/.test(rangeHeader)
    if (!isHead && firstChunk) bumpDownloadLink(rec.id)
    logger.audit('download_link.access', { id: rec.id, path: rec.path, head: isHead })
    return serveFileStream(req, res, { repo: this.repo, path: rec.path, download: true })
  }
}
