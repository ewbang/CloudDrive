import { getConfig, reloadConfig, getRevision } from '../../config/index.js'
import { readUssSettings, writeUssSettings, deleteUssSettings } from '../../config/db.js'
import { normalizeUssSettings, maskUssView, USS_SECRET_FIELDS } from '../../config/ussSchema.js'
import { createUssClient } from '../../storage/UssAdapter.js'
import { BadRequestError } from '../../core/errors.js'
import { logger } from '../../core/logger.js'
import { assertConfiguredEndpoint } from '../../utils/ssrfGuard.js'
import { inheritSecret, validateCommonShape, friendlyRestError } from './cloudSettings.utils.js'
import { browseUss, describeBrowse, assertBrowsePath } from './rootBrowse.js'
import { normalizeRootPath } from '../../utils/virtualPath.js'

/**
 * 网页端又拍云 USS 设置服务。
 * 与 KodoSettingsService 同构：脱敏视图 + 保存后热重载 + 只读探测。
 * USS 走内置 REST 客户端（签名认证），不需要 SDK。
 */

const DEFAULT_VIEW = {
  enabled: false,
  mountPath: '/uss',
  prefix: '',
  service: '',
  domain: '',
  apiDomain: '',
  publicAccess: false,
  secure: true,
  operator: '',
  hasPassword: false,
  credentialsBroken: false,
  updatedAt: null
}

/** 草稿允许留空；启用或测试连接时服务名与操作员凭据必须完整。 */
function validateSettings(s, { requireCredentials = true } = {}) {
  const problems = []
  if (s.service && !/^[a-z0-9][a-z0-9_-]{0,62}$/i.test(s.service)) {
    problems.push('服务名格式不正确（只能使用字母、数字、下划线与连字符）')
  }
  validateCommonShape(s, 'USS', problems, [['apiDomain', 'REST API 域名']])
  if (requireCredentials) {
    if (!s.service) problems.push('请填写云存储服务名')
    if (!s.operator) problems.push('请填写操作员名')
    if (!s.password) problems.push('请填写操作员密码')
  }
  if (problems.length) throw new BadRequestError(problems.join('；'))
}

/**
 * 浏览用的凭据来源：表单值 → 库里已保存值 → 当前生效挂载（.env / config.yaml）。
 * 用环境变量配好的站点表单是空的，但挂载在线；不做这层兜底会误报「请填写密钥」。
 */
function browseSettings(input) {
  const existing = readUssSettings()
  const incoming = normalizeUssSettings(input)
  const base = normalizeUssSettings({
    ...incoming,
    operator: inheritSecret('operator', incoming.operator, existing),
    password: inheritSecret('password', incoming.password, existing)
  })
  const m = getConfig().storage.mounts.find(x => x.type === 'uss') || {}
  return normalizeUssSettings({
    ...base,
    service: base.service || m.service || '',
    operator: base.operator || m.operator || '',
    password: base.password || m.password || '',
    domain: base.domain || m.domain || '',
    apiDomain: base.apiDomain || m.apiDomain || ''
  })
}

/**
 * 连接探测：列目录验签名与读权限，再真实写入 / 回读 / 删除一次验写权限。
 * 只读操作员在这里就会失败，避免「测试连接通过但上传文件失败」。
 *
 * 删除结果是三态的：只有服务端明确回 40100017 才能断言「缺可删除权限」；
 * 404（对象已不存在 / 可见性延迟）视为已清理，5xx 与超时只能算「未能验证」。
 * 旧版本把所有 DELETE 失败都说成权限缺失，导致用户明明删得掉文件却看到误报。
 */
async function probe(s) {
  if (s.domain) await assertConfiguredEndpoint(s.domain, 'USS 下载域名')
  let client
  try { client = createUssClient(s) }
  catch (err) { throw new BadRequestError(`USS 客户端初始化失败：${err.message}`) }
  try {
    const info = await client.probe()
    logger.info('USS 连接测试', {
      service: s.service, objects: info.objects,
      writable: info.writable, readable: info.readable,
      deleteStatus: info.deleteStatus, deletable: info.deletable,
      deleteError: info.deleteError || '(无)'
    })
    const denied = info.deleteStatus === 'denied'
    const unknown = info.deleteStatus === 'unknown'
    // 回显根路径下有什么：选了「某个文件夹作为根」之后，这是最直接的正确性验证
    let root = null
    try { root = describeBrowse(s.prefix || '', await browseUss(client, s.prefix || '')) } catch { /* 计数失败不影响结论 */ }
    return {
      ok: true, service: info.service, prefix: s.prefix, objects: info.objects, root,
      writable: info.writable, readable: info.readable,
      deleteStatus: info.deleteStatus, deletable: info.deletable,
      deleteRetryable: info.deleteRetryable,
      deleteError: info.deleteError, probeError: info.probeError,
      probeVersion: info.probeVersion, deleteProbe: info.deleteProbe,
      // warning 会让「保存」弹出告警 toast，因此只留给确凿的权限拒绝。
      // 注意：探测是「同一操作员、同一路径先 PUT 再 DELETE」，PUT 成功就说明
      // 授权路径覆盖到位，此时 DELETE 仍被 40100017 拒绝，才是真的缺「可删除」。
      warning: denied
        ? (info.deleteError || '该操作员没有「可删除」权限：请在又拍云控制台 → 云存储 → 操作员授权中补勾「可删除」。')
        : '',
      // unknown 只给中性提示，并回显可诊断的原始错误，绝不误导用户去改权限。
      // 并发写锁（42900007）属于「马上重试就好」，不能说成「可能删不掉」。
      notice: unknown
        ? (info.deleteRetryable
            ? `删除权限未能自动验证：${info.deleteError || '又拍云返回并发写锁'}。这是又拍云对「同一文件连续写删」的瞬时限制，不是权限问题，网盘里的正常删除不受影响；隔几秒再点一次「测试连接」即可。`
            : `删除权限未能自动验证（${info.deleteError || '服务端返回未知错误'}）。若你在网盘中能正常删除文件，可忽略此提示；若确实删不掉，请把这条错误反馈给开发者。`)
        : (!info.readable && info.probeError ? `元数据读取未通过：${info.probeError}` : '')
    }
  } catch (err) {
    const reason = friendlyRestError(err, s, USS_SECRET_FIELDS, { label: 'USS' })
    logger.warn('USS 连接测试失败', { service: s.service, reason })
    throw new BadRequestError(`连接测试未通过：${reason}`)
  }
}

export class UssSettingsService {
  constructor(ctx) { this.ctx = ctx }

  get() {
    const cfg = getConfig()
    const rt = readUssSettings()
    const env = cfg.ussFromEnv || cfg.uss || {}
    const envConfigured = !!(env.service && env.operator && env.password)
    const ussMounts = cfg.storage.mounts.filter(m => m.type === 'uss')
    const fileConfigured = ussMounts.some(m => m.source !== 'web')
    const webEffective = ussMounts.some(m => m.source === 'web')
    const complete = !!rt && !rt.credentialsBroken && !!(rt.service && rt.operator && rt.password)
    const source = webEffective ? 'web' : fileConfigured ? 'file' : envConfigured ? 'env' : 'none'

    let effective = null
    if (webEffective || fileConfigured) {
      const m = webEffective ? ussMounts.find(x => x.source === 'web') : ussMounts.find(x => x.source !== 'web')
      effective = {
        mountPath: m?.path || rt?.mountPath,
        service: m?.service || rt?.service,
        prefix: m?.prefix || '',
        domain: m?.domain || rt?.domain || '',
        publicAccess: m?.publicAccess === true,
        secure: m?.secure !== false,
        source: webEffective ? 'web' : 'file'
      }
    }

    return {
      revision: getRevision(),
      configured: !!rt,
      enabled: !!rt?.enabled,
      incomplete: !!rt?.enabled && !complete,
      credentialsBroken: !!rt?.credentialsBroken,
      source,
      envConfigured,
      fileConfigured,
      sdkRequired: false,
      settings: maskUssView(rt) || { ...DEFAULT_VIEW },
      effective,
      mountAdjusted: cfg.ussMountAdjusted || null,
      mounts: this.ctx.router.mountDetails?.() || this.ctx.router.mountList()
    }
  }

  async save(input = {}) {
    const existing = readUssSettings()
    const incoming = normalizeUssSettings(input)
    const merged = normalizeUssSettings({
      ...incoming,
      operator: inheritSecret('operator', incoming.operator, existing),
      password: inheritSecret('password', incoming.password, existing)
    })
    validateSettings(merged, { requireCredentials: merged.enabled })
    if (merged.mountPath === '/') merged.mountPath = '/uss'

    const verify = input.verify !== false && input.verify !== 'false'
    let connection = null
    if (verify && merged.enabled) connection = await probe(merged)

    writeUssSettings(merged)
    logger.audit('uss.settings.save', {
      enabled: merged.enabled, mountPath: merged.mountPath,
      service: merged.service, operator: merged.operator ? '(已设置)' : '', verified: !!connection
    })

    const next = await reloadConfig()
    if (this.ctx.router.config !== next) await this.ctx.router.rebuild(next)

    const state = this.get()
    if (merged.enabled && state.source !== 'web') {
      return { ...state, connection, warning: '配置已保存但挂载未生效，请检查服务日志与参数' }
    }
    // 只有确凿的「缺可删除权限」才冒泡成汇总告警；「未能验证」用中性 notice 回显，
    // 避免保存时弹出误导性的红色 toast。
    return {
      ...state, connection,
      warning: connection?.warning || '',
      notice: connection?.notice || ''
    }
  }

  async test(input = {}) {
    const existing = readUssSettings()
    const incoming = normalizeUssSettings(input)
    const merged = normalizeUssSettings({
      ...incoming,
      operator: inheritSecret('operator', incoming.operator, existing),
      password: inheritSecret('password', incoming.password, existing)
    })
    validateSettings(merged)
    return probe(merged)
  }

  /**
   * 浏览服务内目录，供「根路径」选择器使用；草稿凭据同样可用。
   * 又拍云的目录是真实对象，因此这里能列出「空文件夹」——这正是用户想选的根路径。
   */
  async browse(input = {}) {
    const merged = browseSettings(input)
    validateSettings(merged)
    if (merged.domain) await assertConfiguredEndpoint(merged.domain, 'USS 下载域名')
    const path = assertBrowsePath(normalizeRootPath(input.path))
    let client
    try { client = createUssClient(merged) }
    catch (err) { throw new BadRequestError(`USS 客户端初始化失败：${err.message}`) }
    try {
      return { ok: true, ...describeBrowse(path, await browseUss(client, path)) }
    } catch (err) {
      const reason = friendlyRestError(err, merged, USS_SECRET_FIELDS, { label: 'USS' })
      logger.warn('USS 目录浏览失败', { service: merged.service, path, reason })
      throw new BadRequestError(`浏览服务目录失败：${reason}`)
    }
  }

  async remove() {
    const removed = deleteUssSettings() > 0
    const next = await reloadConfig()
    if (this.ctx.router.config !== next) await this.ctx.router.rebuild(next)
    logger.audit('uss.settings.remove', { removed })
    return { ...this.get(), removed }
  }
}
