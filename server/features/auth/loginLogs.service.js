import { getConfig } from '../../config/index.js'
import { logger } from '../../core/logger.js'
import { parseUserAgent, normalizeIp } from '../../utils/userAgent.js'
import { localLabel, lookupLocation } from '../../utils/ipGeo.js'
import {
  insertLoginLog, updateLoginLogLocation, selectLoginLogs,
  loginLogStats, clearLoginLogs, pruneLoginLogs
} from '../../config/db.js'

const RETENTION_MS = 180 * 86400_000

/**
 * 登录日志。
 *
 * 记录什么：谁（用户名）、结果（成功/密码错/验证码错/锁定/退出）、何时、从哪来（IP + 归属地）、
 * 用什么来的（浏览器 + 版本 + 系统 + 设备类型）。原始 UA 截断保存，便于日后复核解析结果。
 *
 * 不记录什么：密码、令牌、请求体。日志只回答「谁在什么时候从哪里登录」。
 *
 * 写入时机在认证过程中，必须保证「日志失败不能影响登录」，因此所有入口都吞掉异常并降级。
 */
export class LoginLogsService {
  constructor() {
    this.timer = setInterval(() => this.prune(), 3600_000)
    this.timer.unref?.()
    // 启动时清一次过期记录，避免长期运行后体积膨胀
    setTimeout(() => this.prune(), 30_000).unref?.()
  }

  _cfg() { return getConfig() }

  _geoEnabled() {
    return this._cfg().security?.ipGeoLookup !== false && process.env.IP_GEO !== '0'
  }

  /**
   * 写入一条日志，返回 id（失败返回 null）。
   * 归属地先填本地可判定的结论（本机/局域网），公网地址交由 _enrich 异步补齐，
   * 这样登录响应不会被第三方接口的延迟拖住。
   */
  record({ req, username = '', result = 'success', reason = '' } = {}) {
    try {
      const ip = normalizeIp(req?.ip || req?.socket?.remoteAddress)
      const ua = String(req?.headers?.['user-agent'] || '')
      const parsed = parseUserAgent(ua)
      const location = localLabel(ip)
      const id = insertLoginLog({
        username: String(username || '').slice(0, 128),
        result,
        reason: String(reason || '').slice(0, 200),
        ip,
        location,
        ...parsed,
        ua,
        createdAt: Date.now()
      })
      if (!location && this._geoEnabled()) this._enrich(id, ip)
      return id
    } catch (err) {
      logger.warn('登录日志写入失败', { error: err.message })
      return null
    }
  }

  _enrich(id, ip) {
    lookupLocation(ip, { enabled: true, timeoutMs: 2500 })
      .then(loc => { if (loc) updateLoginLogLocation(id, loc) })
      .catch(() => { /* 忽略：地点只是附加信息 */ })
  }

  list(query = {}) {
    const page = Math.max(1, Number(query.page) || 1)
    const pageSize = Math.min(200, Math.max(10, Number(query.pageSize) || 10))
    const { total, rows } = selectLoginLogs({
      result: query.result || 'all',
      keyword: query.keyword || '',
      range: query.range || 'all',
      limit: pageSize,
      offset: (page - 1) * pageSize
    })
    return { total, page, pageSize, rows, pages: Math.max(1, Math.ceil(total / pageSize)) }
  }

  stats() { return loginLogStats(7) }

  /** before 支持 '7d' / '30d' / '90d' / 毫秒时间戳；不传表示清空全部。 */
  clear({ before } = {}) {
    const spans = { '7d': 7, '30d': 30, '90d': 90 }
    let cutoff = null
    if (before && spans[before]) cutoff = Date.now() - spans[before] * 86400_000
    else if (before) cutoff = Number(before)
    const removed = clearLoginLogs(cutoff)
    logger.audit('auth.login_logs_cleared', { before: before || 'all', removed })
    return { ok: true, removed }
  }

  prune() {
    try {
      const removed = pruneLoginLogs(Date.now() - RETENTION_MS)
      if (removed) logger.info('已清理过期登录日志', { removed, retentionDays: 180 })
    } catch (err) {
      logger.warn('登录日志清理失败', { error: err.message })
    }
  }

  dispose() { clearInterval(this.timer) }
}
