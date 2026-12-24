import {
  getConfig, getRevision, reloadConfig, previewConfig, configSources
} from '../../config/index.js'
import {
  CONFIG_GROUPS, CONFIG_ITEM_MAP, BOOTSTRAP_ITEMS,
  normalizeConfigValue, getConfigValue
} from '../../config/schema.js'
import {
  writeSettingOverrides, clearSiteSettings, settingTimestamps, dbInfo
} from '../../config/db.js'
import { BadRequestError, SettingsConflictError } from '../../core/errors.js'
import { logger } from '../../core/logger.js'
import { officePreviewState } from '../office/office.service.js'

/** 把 If-Match / 请求体里的 revision 规范成数字；无效值返回 null（不触发冲突检测）。 */
function parseRevision(value) {
  if (value === undefined || value === null) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const s = String(value).trim()
  if (!s) return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

/**
 * 网页端全量站点配置服务。
 * 数据落在 SQLite；保存前用 previewConfig() 构造候选配置跑完整校验，
 * 通过才写库并触发热重载，SSE 会把新配置推送给所有已打开的页面。
 */
export class SettingsService {
  constructor(ctx) { this.ctx = ctx }

  get() {
    const cfg = getConfig()
    const values = {}
    for (const item of CONFIG_ITEM_MAP.values()) values[item.key] = getConfigValue(cfg, item.key)
    const bootstrap = BOOTSTRAP_ITEMS.map(b => {
      let value
      if (b.key === 'dbPath') value = cfg.db?.file || 'clouddrive.db'
      else if (b.key === 'adminUsername') value = cfg.auth?.username || 'admin'
      else value = getConfigValue(cfg, b.key)
      return { ...b, value: value == null ? '' : String(value) }
    })
    return {
      revision: getRevision(),
      groups: CONFIG_GROUPS,
      values,
      sources: configSources(),
      updatedAt: settingTimestamps(),
      bootstrap,
      db: dbInfo(),
      oss: this.ctx.ossSettings?.get() || null,
      cos: this.ctx.cosSettings?.get() || null,
      kodo: this.ctx.kodoSettings?.get() || null,
      uss: this.ctx.ussSettings?.get() || null
    }
  }

  /** values 中的 '__reset__' / null 表示删除该项覆盖，回退到 env / config.yaml / 默认值。 */
  async save(input = {}, expectedRevision) {
    // 冲突检测必须在任何写库动作之前：expectedRevision 有效且与当前 revision 不一致时直接拒绝，
    // 避免两个页面并发保存时后写的一方静默覆盖先写的修改。不带 revision 的旧请求照常保存。
    const expected = parseRevision(expectedRevision)
    if (expected !== null && expected !== getRevision()) {
      throw new SettingsConflictError(getRevision())
    }
    const raw = input.values && typeof input.values === 'object' ? input.values : {}
    const patch = {}
    const problems = []
    for (const [key, value] of Object.entries(raw)) {
      if (!CONFIG_ITEM_MAP.has(key)) { problems.push(`未知配置项: ${key}`); continue }
      if (value === '__reset__' || value === null) { patch[key] = undefined; continue }
      try { patch[key] = normalizeConfigValue(key, value) }
      catch (err) { problems.push(err.message) }
    }
    if (problems.length) throw new BadRequestError(problems.join('；'))

    // 预演：不写库，先构造完整配置并跑 validate()，避免保存一个会让服务起不来的值
    let nextCfg
    try { nextCfg = previewConfig(patch) }
    catch (err) { throw new BadRequestError(`配置校验未通过：${err.message}`) }
    // 公共文档服务会把整个文件字节交给第三方：保存时强制显式确认，不能只靠前端提示。
    // 只在本次确实改动 Office 配置时校验，避免历史遗留的开启状态阻塞其它无关的保存。
    const officeTouched = ['preview.onlyOfficeEnabled', 'preview.onlyOfficeUrl', 'preview.onlyOfficeAllowPublic']
      .some(k => Object.hasOwn(patch, k))
    if (officeTouched && nextCfg.preview.onlyOfficeEnabled === true && officePreviewState(nextCfg.preview).needsConsent) {
      throw new BadRequestError('公共文档服务会把文件内容交给第三方：请勾选「我确认可以把文件内容交给该文档服务」，或改用自建 Document Server 地址')
    }

    const changed = writeSettingOverrides(patch)
    logger.audit('site.settings.save', { keys: Object.keys(patch), changed })
    const next = await reloadConfig()
    if (this.ctx.router.config !== next) await this.ctx.router.rebuild(next)
    return this.get()
  }

  /** 清除所有网页配置覆盖，回到环境变量 / config.yaml / 内置默认值；不影响云存储配置与元数据。 */
  async reset() {
    const removed = clearSiteSettings()
    logger.audit('site.settings.reset', { removed })
    const next = await reloadConfig()
    if (this.ctx.router.config !== next) await this.ctx.router.rebuild(next)
    return this.get()
  }
}
