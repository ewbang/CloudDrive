/**
 * ONLYOFFICE Document Server 在线预览（只读）。
 *
 * 数据流：
 *   浏览器 -> /api/office/config 拿编辑器配置
 *          -> 从配置的 Document Server 加载 api.js 并创建 DocEditor
 *   Document Server -> /dl/<临时签名直链> 拉取源文件（匿名、支持 Range）
 *                   -> /api/office/callback 上报状态（只读，不写回）
 *
 * 关键约束：Document Server 运行在另一台机器上，document.url 与 callbackUrl 都必须是
 * 它能访问到的绝对地址。若本站只监听 localhost / 内网，需要配置 preview.onlyOfficePublicUrl。
 *
 * 本模块只做预览，不实现保存：mode=view、permissions.edit=false，回调里即便收到
 * 保存类状态与文件 url 也一律忽略，绝不覆盖用户文件。
 */
import crypto from 'node:crypto'
import jwt from 'jsonwebtoken'
import { getConfig } from '../../config/index.js'
import { logger } from '../../core/logger.js'
import { BadRequestError, NotFoundError } from '../../core/errors.js'
import { normalizeVirtual, baseName } from '../../utils/virtualPath.js'
import { officeDocumentType, extOf } from '../../utils/helpers.js'
import { safeFetch } from '../../utils/ssrfGuard.js'

const API_PATH = '/web-apps/apps/api/documents/api.js'
// Document Server 拉文件用的是匿名可重放链接：24 小时太长，一旦泄露等于文件长期公之于众。
// 5 分钟足够它完成一次拉取；预览会话也同步缩短到 30 分钟。
const LINK_TTL_SECONDS = 5 * 60
// iframe 型引擎（kkFileView / 微软在线预览）由对方页面自行排版并可能二次拉取
// （缩略图、分页切片、重新加载），5 分钟容易在长文档上过期，给 15 分钟。
const IFRAME_LINK_TTL_SECONDS = 15 * 60
const SESSION_TTL_MS = 30 * 60 * 1000

/** 微软 Office 在线预览公开服务。 */
const MICROSOFT_PREVIEW_BASE = 'https://view.officeapps.live.com/op/view.aspx'

/** 已知公共文档服务：这些域名不属于使用者自己的基础设施，必须有显式同意。 */
const PUBLIC_OFFICE_HOSTS = ['ewbang.com', 'office.ewbang.com']
const OFFICE_ENGINES = ['onlyoffice', 'kkfileview', 'microsoft']

/** 未识别的引擎值回退到 ONLYOFFICE，避免旧配置或手工写错导致预览整体不可用。 */
function engineOf(preview = {}) {
  const e = String(preview.officeEngine || '').trim().toLowerCase()
  return OFFICE_ENGINES.includes(e) ? e : 'onlyoffice'
}

/** 回环 / 内网 / 链路本地视为「自建」：文件虽然外发，但发到的是使用者自己的机器。 */
function isPrivateHost(host) {
  const h = String(host || '').toLowerCase()
  if (!h) return true
  if (h === 'localhost' || h === '::1' || h.endsWith('.local')) return true
  if (/^(127\.|10\.|192\.168\.|169\.254\.)/.test(h)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true
  return false
}

function hostOfUrl(value) {
  try { return new URL(String(value || '')).hostname.toLowerCase() } catch { return '' }
}

/**
 * kkFileView 的预览地址：base64(文件公网 URL) 再整体 URL 编码。
 * base64 里的 + / = 直接放进 query 会被解码成空格或截断，必须 encodeURIComponent。
 */
export function kkFileViewPreviewUrl(base, fileUrl) {
  const encoded = encodeURIComponent(Buffer.from(String(fileUrl), 'utf8').toString('base64'))
  return `${String(base || '').replace(/\/+$/, '')}/onlinePreview?url=${encoded}`
}

/** 微软在线预览地址：只做 URL 编码，不需要 base64。 */
export function microsoftPreviewUrl(fileUrl) {
  return `${MICROSOFT_PREVIEW_BASE}?src=${encodeURIComponent(String(fileUrl))}`
}

/**
 * 计算 Office 预览的实际可用状态。
 * 默认关闭；使用公共文档服务时，除了打开总开关，还必须显式确认数据外发。
 * 站点公开信息与编辑器配置共用本函数，避免出现「按钮可见但接口拒绝」的不一致。
 *
 * 第三方判定按引擎分别进行：
 *   onlyoffice — 命中已知公共域名才算（ewbang.com）；
 *   kkfileview — 地址是公网主机才算（内网自建视为自己的机器）；
 *   microsoft  — 恒为第三方，微软服务器一定会拉取文件。
 */
export function officePreviewState(preview = {}) {
  const engine = engineOf(preview)
  const enabled = preview.onlyOfficeEnabled === true
  let thirdParty = false
  if (engine === 'onlyoffice') {
    const host = hostOfUrl(preview.onlyOfficeUrl)
    thirdParty = PUBLIC_OFFICE_HOSTS.some(h => host === h || host.endsWith(`.${h}`))
  } else if (engine === 'kkfileview') {
    const host = hostOfUrl(preview.kkFileViewUrl)
    // 未填地址时不算第三方：buildConfig 会给出「尚未配置」的明确报错
    thirdParty = !!host && !isPrivateHost(host)
  } else {
    thirdParty = true
  }
  const consented = preview.onlyOfficeAllowPublic === true
  return {
    engine,
    thirdParty,
    enabled: enabled && (!thirdParty || consented),
    // 总开关没打开时不需要打扰用户；打开了却没同意才提示。
    needsConsent: enabled && thirdParty && !consented
  }
}

/** 归一化 http(s) 根地址：去掉尾部斜杠，保留可能的子路径，拒绝其它协议。 */
function normalizeBase(input, label) {
  const raw = String(input ?? '').trim().replace(/\/+$/, '')
  if (!raw) return ''
  try {
    const u = new URL(raw)
    if (!/^https?:$/.test(u.protocol) || !u.hostname) throw new Error('bad scheme')
    return u.origin + (u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, ''))
  } catch {
    throw new BadRequestError(`${label} 不是合法的 http(s) 地址`)
  }
}

export class OfficeService {
  constructor(ctx) {
    this.ctx = ctx
    // document.key -> 过期时间。用于确认回调确实来自我们签发过的预览会话。
    // 只存内存：重启后旧编辑器会话会自然失效，用户重新打开即可。
    this.sessions = new Map()
  }

  get repo() { return this.ctx.repo }
  get auth() { return this.ctx.auth }
  _cfg() { return getConfig() }

  /** 公开设置视图：绝不下发 JWT 密钥本身，只给「是否启用 / 是否待确认」。 */
  settings() {
    const p = this._cfg().preview
    const state = officePreviewState(p)
    return {
      engine: state.engine,
      enabled: state.enabled,
      thirdParty: state.thirdParty,
      needsConsent: state.needsConsent,
      url: normalizeBase(p.onlyOfficeUrl, 'Document Server 地址'),
      kkFileViewUrl: normalizeBase(p.kkFileViewUrl, 'kkFileView 服务地址'),
      publicUrl: normalizeBase(p.onlyOfficePublicUrl, '本站对外访问地址'),
      jwtEnabled: !!p.onlyOfficeJwtSecret,
      // 让设置页能说清"这个密钥是哪来的"：环境变量的值网页改不动，必须提示，
      // 否则用户会以为保存失败。
      jwtSource: p.onlyOfficeJwtSource || (p.onlyOfficeJwtSecret ? 'env' : '')
    }
  }

  /**
   * 供 CSP 中间件参考的主 origin。只有 ONLYOFFICE 需要父页面加载它的脚本与样式；
   * kkFileView / 微软在线预览只用 iframe，frame-src 由中间件按引擎单独放行。
   */
  serverOrigin() {
    try {
      const s = this.settings()
      return s.engine === 'onlyoffice' && s.url ? new URL(s.url).origin : ''
    } catch { return '' }
  }

  /** 拼出 Document Server 可访问的本站根地址。 */
  _publicBase(req) {
    const configured = this.settings().publicUrl
    if (configured) return configured
    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim()
    return `${proto}://${req.get('host')}`
  }

  /** 本机 / 内网地址对外部 Document Server 不可达，提前给出可操作的提示。 */
  _reachabilityWarning(base) {
    let host = ''
    try { host = new URL(base).hostname.toLowerCase() } catch { return '' }
    const local = /^(localhost|127\.[\d.]+|0\.0\.0\.0|::1|\[::1\])$/i.test(host) ||
      /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
    return local
      ? '当前本站地址是 localhost 或内网地址，外部 Document Server 无法拉取文件，预览会失败。请在「站点设置 → Office 预览 → 本站对外访问地址」填写公网可达的地址（或内网穿透域名）。'
      : ''
  }

  _cleanSessions() {
    const now = Date.now()
    for (const [key, expires] of this.sessions) if (expires < now) this.sessions.delete(key)
  }

  /**
   * 生成预览配置。三种引擎返回结构不同，前端按 engine 分流：
   *   onlyoffice → serverUrl + apiUrl + config（交给 DocsAPI.DocEditor）
   *   kkfileview / microsoft → previewUrl（直接放进 iframe）
   */
  async buildConfig(path, req) {
    const s = this.settings()
    if (s.needsConsent) {
      throw new BadRequestError('该文档服务会把文件内容交给第三方。请改用自建服务，或在「站点设置 → Office 预览」中勾选同意后再开启')
    }
    if (!s.enabled) throw new BadRequestError('Office 在线预览未启用，请在「站点设置 → Office 预览」中开启')
    if (s.engine === 'onlyoffice' && !s.url) throw new BadRequestError('尚未配置 Document Server 地址')
    if (s.engine === 'kkfileview' && !s.kkFileViewUrl) throw new BadRequestError('尚未配置 kkFileView 服务地址')

    const p = normalizeVirtual(path)
    const name = baseName(p)
    const documentType = officeDocumentType(name)
    if (!documentType) throw new BadRequestError('该文件不是 Office 支持的格式（doc/docx/xls/xlsx/ppt/pptx 等）')

    // 与文件列表 / 属性接口一致：加密目录未解锁时不允许借预览绕过
    this.auth.assertFolderAccess(req, p)
    const st = await this.repo.stat(p)
    if (!st || st.isDir) throw new NotFoundError('文件不存在')

    const cfg = this._cfg()
    const base = this._publicBase(req)
    const warning = this._reachabilityWarning(base)

    // 复用项目既有的 /dl/<token> 签名临时直链：匿名可读、支持 Range、无需登录会话，
    // 正好满足外部文档服务从它自己的网络位置拉取源文件的需要。
    // iframe 型引擎给更长有效期：对方会在排版过程中二次拉取。
    const ttl = s.engine === 'onlyoffice' ? LINK_TTL_SECONDS : IFRAME_LINK_TTL_SECONDS
    const linkToken = jwt.sign(
      { path: p, type: 'temp' },
      cfg.auth.shareSecret,
      { expiresIn: ttl }
    )
    const documentUrl = `${base}/dl/${linkToken}`

    if (s.engine === 'kkfileview') {
      return { engine: 'kkfileview', previewUrl: kkFileViewPreviewUrl(s.kkFileViewUrl, documentUrl), warning }
    }
    if (s.engine === 'microsoft') {
      return { engine: 'microsoft', previewUrl: microsoftPreviewUrl(documentUrl), warning }
    }

    // 以下为 ONLYOFFICE 专有：document.key 同时充当预览会话凭证，
    // 内容变化即变化，且带密钥 HMAC 不可伪造。用十六进制串，避开 key 中的特殊字符限制。
    const modified = st.mtime instanceof Date ? st.mtime.getTime() : (st.mtimeMs ?? st.mtime ?? '')
    const key = crypto.createHmac('sha256', cfg.auth.shareSecret)
      .update(`${p}|${st.size || 0}|${modified}`)
      .digest('hex').slice(0, 40)
    this._cleanSessions()
    this.sessions.set(key, Date.now() + SESSION_TTL_MS)

    const ua = String(req.headers['user-agent'] || '')
    const config = {
      documentType,
      type: /mobile|android|iphone|ipad/i.test(ua) ? 'mobile' : 'desktop',
      width: '100%',
      height: '100%',
      title: name,
      document: {
        fileType: extOf(name),
        key,
        title: name,
        url: documentUrl,
        permissions: {
          edit: false,
          review: false,
          comment: false,
          fillForms: false,
          download: true,
          print: true
        }
      },
      editorConfig: {
        // callbackUrl 在官方规范中是必填项，只读预览也必须提供
        mode: 'view',
        lang: 'zh-CN',
        callbackUrl: `${base}/api/office/callback?key=${encodeURIComponent(key)}`,
        user: { id: 'clouddrive-viewer', name: 'CloudDrive 访客' },
        customization: { autosave: false, forcesave: false }
      }
    }

    // 仅当配置了密钥才签名。未启用 JWT 的公共 Document Server 直接透传配置。
    // 签名对象不含 token 字段本身，签名完成后再挂到 config 顶层。
    if (cfg.preview.onlyOfficeJwtSecret) {
      config.token = jwt.sign(config, cfg.preview.onlyOfficeJwtSecret, { algorithm: 'HS256' })
    }

    return {
      engine: 'onlyoffice',
      serverUrl: s.url,
      apiUrl: `${s.url}${API_PATH}`,
      config,
      warning
    }
  }

  /**
   * Document Server 状态回调。
   * 该端点公开（DS 没有本站会话），但只返回 { error: 0 }，不执行任何文件写入；
   * 会话 key 与可选 JWT 用于识别来源，避免被当成通用匿名 POST 端点。
   */
  handleCallback(key, body, authHeader) {
    this._cleanSessions()
    const known = !!key && this.sessions.has(String(key))
    if (!known) {
      logger.warn('忽略非本站点签发的 ONLYOFFICE 回调', { key: String(key || '').slice(0, 12) })
      return { error: 0 }
    }

    const secret = this._cfg().preview.onlyOfficeJwtSecret
    if (secret && String(authHeader || '').startsWith('Bearer ')) {
      try {
        jwt.verify(String(authHeader).slice(7), secret)
      } catch {
        logger.warn('ONLYOFFICE 回调 JWT 校验失败，已忽略')
        return { error: 0 }
      }
    }

    const status = body?.status
    logger.info('ONLYOFFICE 预览状态', { status, key: String(key).slice(0, 12) })
    // 只读预览：status 2/3/6/7 属于保存类回调，即便 DS 回传 url 也绝不覆盖本地文件。
    if ([2, 3, 6, 7].includes(Number(status))) {
      logger.warn('只读预览收到保存类回调，已忽略（不写回文件）', { status })
    }
    return { error: 0 }
  }

  /** 连通性探测：优先 healthcheck，退化到 api.js 是否可取。管理员手工触发。 */
  async testConnection(rawUrl) {
    const base = normalizeBase(rawUrl || this.settings().url, 'Document Server 地址')
    if (!base) throw new BadRequestError('请先填写 Document Server 地址')
    const attempts = [
      { name: 'healthcheck', url: `${base}/healthcheck` },
      { name: 'DocsAPI', url: `${base}${API_PATH}` }
    ]
    let lastError = '连接失败'
    for (const attempt of attempts) {
      try {
        // 不跟随重定向：302 到 169.254.169.254 等元数据地址是典型的 SSRF 绕过。
        const res = await safeFetch(attempt.url, {
          method: 'GET',
          signal: AbortSignal.timeout(8000)
        }, { label: 'Document Server 地址' })
        if (!res.ok) { lastError = `HTTP ${res.status}`; continue }
        const text = (await res.text()).trim()
        if (attempt.name === 'healthcheck' && !/^true$/i.test(text)) {
          lastError = 'healthcheck 未返回 true'
          continue
        }
        return {
          ok: true,
          url: base,
          via: attempt.name,
          message: attempt.name === 'healthcheck'
            ? 'Document Server 健康检查通过'
            : 'DocsAPI 脚本可访问（该服务未提供 healthcheck）'
        }
      } catch (err) {
        lastError = err?.name === 'TimeoutError' ? '连接超时（8 秒）' : (err?.message || '连接失败')
      }
    }
    throw new BadRequestError(`无法连接 Document Server：${lastError}`)
  }
}
