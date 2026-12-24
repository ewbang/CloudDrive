import { getConfig, reloadConfig, getRevision } from '../../config/index.js'
import { readKodoSettings, writeKodoSettings, deleteKodoSettings } from '../../config/db.js'
import { normalizeKodoSettings, maskKodoView, KODO_SECRET_FIELDS } from '../../config/kodoSchema.js'
import { createKodoClient } from '../../storage/KodoAdapter.js'
import { BadRequestError } from '../../core/errors.js'
import { logger } from '../../core/logger.js'
import { assertConfiguredEndpoint } from '../../utils/ssrfGuard.js'
import { inheritSecret, validateCommonShape, friendlyRestError } from './cloudSettings.utils.js'
import { browseKodo, describeBrowse, assertBrowsePath } from './rootBrowse.js'
import { normalizeRootPath } from '../../utils/virtualPath.js'

/**
 * 网页端七牛云 KODO 设置服务。
 *
 * 与 OSS / COS 的服务形态一致：只暴露脱敏视图；保存后触发配置热重载，
 * 让挂载点立即生效并经由 SSE 通知已打开的页面。不同之处是 KODO 走内置 REST
 * 客户端，不需要安装任何 SDK，因此 get() 里返回 sdkRequired: false。
 */

const DEFAULT_VIEW = {
  enabled: false,
  mountPath: '/kodo',
  prefix: '',
  bucket: '',
  region: '',
  domain: '',
  uploadDomain: '',
  apiDomain: '',
  publicAccess: false,
  secure: true,
  accessKey: '',
  hasSecretKey: false,
  credentialsBroken: false,
  updatedAt: null
}

/** 草稿（未启用）允许字段留空；启用或测试连接时所有必填项都必须完整。 */
function validateSettings(s, { requireCredentials = true } = {}) {
  const problems = []
  if (s.bucket && !/^[a-z0-9][a-z0-9_-]{0,62}$/i.test(s.bucket)) {
    problems.push('空间名格式不正确（只能使用字母、数字、下划线与连字符）')
  }
  if (s.region && !/^[a-z0-9][a-z0-9-]*$/.test(s.region)) {
    problems.push('地域格式不正确（应形如 z0 / z1 / z2 / na0 / as0）')
  }
  validateCommonShape(s, 'KODO', problems, [
    ['uploadDomain', '上传域名'], ['apiDomain', '管理 API 域名']
  ])
  if (requireCredentials) {
    if (!s.bucket) problems.push('请填写空间名（Bucket）')
    if (!s.accessKey) problems.push('请填写 AccessKey')
    if (!s.secretKey) problems.push('请填写 SecretKey')
    if (!s.domain) problems.push('请填写下载域名（空间绑定的 CDN / 测试域名，不带 http://）')
  }
  if (problems.length) throw new BadRequestError(problems.join('；'))
}

/**
 * 浏览用的凭据来源：表单值 → 库里已保存值 → 当前生效挂载（.env / config.yaml）。
 * 用环境变量配好的站点表单是空的，但挂载在线；不做这层兜底会误报「请填写密钥」。
 */
function browseSettings(input) {
  const existing = readKodoSettings()
  const incoming = normalizeKodoSettings(input)
  const base = normalizeKodoSettings({
    ...incoming,
    accessKey: inheritSecret('accessKey', incoming.accessKey, existing),
    secretKey: inheritSecret('secretKey', incoming.secretKey, existing)
  })
  const m = getConfig().storage.mounts.find(x => x.type === 'kodo') || {}
  return normalizeKodoSettings({
    ...base,
    accessKey: base.accessKey || m.accessKey || '',
    secretKey: base.secretKey || m.secretKey || '',
    bucket: base.bucket || m.bucket || '',
    region: base.region || m.region || '',
    domain: base.domain || m.domain || '',
    uploadDomain: base.uploadDomain || m.uploadDomain || '',
    apiDomain: base.apiDomain || m.apiDomain || ''
  })
}

/**
 * 端到端探测：只读列举曾经让「能列目录但传不了、看不了」的配置测试通过，
 * 现在真实写入一个隐藏对象 → GET /stat 回读 → 直链下载 → 删除，逐段验证。
 * 写入失败直接判不通过；回读/下载/删除失败给出 warning，便于区分权限与域名问题。
 */
async function probe(s) {
  if (s.domain) await assertConfiguredEndpoint(s.domain, 'KODO 下载域名')
  let client
  try { client = createKodoClient(s) }
  catch (err) { throw new BadRequestError(`KODO 客户端初始化失败：${err.message}`) }
  try {
    const info = await client.probe()
    logger.info('KODO 连接测试', {
      bucket: s.bucket, region: s.region || '(默认)', uploadHost: info.uploadHost,
      writable: info.writable, readable: info.readable,
      downloadable: info.downloadable, deletable: info.deletable
    })
    if (!info.writable) {
      throw new BadRequestError(`连接测试未通过（无法上传）：${info.probeError || '七牛拒绝了写入请求'}`)
    }
    const partial = []
    if (!info.readable) partial.push('元数据读取')
    if (!info.downloadable) partial.push('下载 / 预览直链')
    if (!info.deletable) partial.push('删除')
    // 回显根路径下有什么：选了「某个文件夹作为根」之后，这是最直接的正确性验证
    let root = null
    try { root = describeBrowse(s.prefix || '', await browseKodo(client, s.prefix || '')) } catch { /* 计数失败不影响结论 */ }
    return {
      ok: true, bucket: info.bucket, region: s.region, prefix: s.prefix,
      objects: info.objects, uploadHost: info.uploadHost, root,
      autoCorrectedUploadHost: info.autoCorrectedUploadHost,
      writable: info.writable, readable: info.readable,
      downloadable: info.downloadable, deletable: info.deletable,
      warning: partial.length ? `${partial.join('、')}未通过：${info.probeError || '请检查对应权限与域名'}` : ''
    }
  } catch (err) {
    if (err instanceof BadRequestError) throw err   // 保留上面已经翻译好的精确原因
    const reason = friendlyRestError(err, s, KODO_SECRET_FIELDS, { label: 'KODO' })
    logger.warn('KODO 连接测试失败', { bucket: s.bucket, reason })
    throw new BadRequestError(`连接测试未通过：${reason}`)
  }
}

export class KodoSettingsService {
  constructor(ctx) { this.ctx = ctx }

  get() {
    const cfg = getConfig()
    const rt = readKodoSettings()
    const env = cfg.kodoFromEnv || cfg.kodo || {}
    const envConfigured = !!(env.accessKey && env.secretKey && env.bucket && env.domain)
    const kodoMounts = cfg.storage.mounts.filter(m => m.type === 'kodo')
    const fileConfigured = kodoMounts.some(m => m.source !== 'web')
    const webEffective = kodoMounts.some(m => m.source === 'web')
    const complete = !!rt && !rt.credentialsBroken && !!(rt.accessKey && rt.secretKey && rt.bucket && rt.domain)
    const source = webEffective ? 'web' : fileConfigured ? 'file' : envConfigured ? 'env' : 'none'

    let effective = null
    if (webEffective || fileConfigured) {
      const m = webEffective ? kodoMounts.find(x => x.source === 'web') : kodoMounts.find(x => x.source !== 'web')
      effective = {
        mountPath: m?.path || rt?.mountPath,
        bucket: m?.bucket || rt?.bucket,
        region: m?.region || '',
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
      // 内置 REST 客户端，无需 npm 安装额外依赖
      sdkRequired: false,
      settings: maskKodoView(rt) || { ...DEFAULT_VIEW },
      effective,
      mountAdjusted: cfg.kodoMountAdjusted || null,
      mounts: this.ctx.router.mountDetails?.() || this.ctx.router.mountList()
    }
  }

  /** 合并已有凭据（支持前端只传掩码/空串）、校验、可选连通性测试、落盘、热重载。 */
  async save(input = {}) {
    const existing = readKodoSettings()
    const incoming = normalizeKodoSettings(input)
    const merged = normalizeKodoSettings({
      ...incoming,
      accessKey: inheritSecret('accessKey', incoming.accessKey, existing),
      secretKey: inheritSecret('secretKey', incoming.secretKey, existing)
    })
    validateSettings(merged, { requireCredentials: merged.enabled })
    // 根路径 / 固定给本地存储，保存时直接纠正，避免每次打开设置都看到「被改挂」提示
    if (merged.mountPath === '/') merged.mountPath = '/kodo'

    const verify = input.verify !== false && input.verify !== 'false'
    let connection = null
    if (verify && merged.enabled) {
      connection = await probe(merged)
      // 七牛在 400 incorrect region 里会直接给出本空间的正确上传域名。
      // 用户没填上传域名时回写它，省去每次重建适配器都靠首次上传试错。
      if (!merged.uploadDomain && connection?.autoCorrectedUploadHost) {
        merged.uploadDomain = connection.autoCorrectedUploadHost
        validateSettings(merged, { requireCredentials: merged.enabled })
        connection.uploadDomainSaved = merged.uploadDomain
        logger.info('KODO 上传域名已按七牛提示自动纠正并保存', { uploadDomain: merged.uploadDomain })
      }
    }

    writeKodoSettings(merged)
    logger.audit('kodo.settings.save', {
      enabled: merged.enabled, mountPath: merged.mountPath,
      bucket: merged.bucket, domain: merged.domain, verified: !!connection
    })

    const next = await reloadConfig()
    if (this.ctx.router.config !== next) await this.ctx.router.rebuild(next)

    const state = this.get()
    if (merged.enabled && state.source !== 'web') {
      return { ...state, connection, warning: '配置已保存但挂载未生效，请检查服务日志与参数' }
    }
    // 探测里若有「下载直链 / 删除」等局部失败，冒泡到设置弹窗的保存提示，
    // 避免用户看到「保存成功」却仍然打不开文件。
    return { ...state, connection, warning: connection?.warning || state.warning || '' }
  }

  /** 用当前表单值（或已保存值）测试连接，不改动任何配置。 */
  async test(input = {}) {
    const existing = readKodoSettings()
    const incoming = normalizeKodoSettings(input)
    const merged = normalizeKodoSettings({
      ...incoming,
      accessKey: inheritSecret('accessKey', incoming.accessKey, existing),
      secretKey: inheritSecret('secretKey', incoming.secretKey, existing)
    })
    validateSettings(merged)
    return probe(merged)
  }

  /** 浏览空间内目录，供「根路径」选择器使用；草稿凭据同样可用。 */
  async browse(input = {}) {
    const merged = browseSettings(input)
    validateSettings(merged)
    if (merged.domain) await assertConfiguredEndpoint(merged.domain, 'KODO 下载域名')
    const path = assertBrowsePath(normalizeRootPath(input.path))
    const client = createKodoClient(merged)
    try {
      return { ok: true, ...describeBrowse(path, await browseKodo(client, path)) }
    } catch (err) {
      const reason = friendlyRestError(err, merged, KODO_SECRET_FIELDS, { label: 'KODO' })
      logger.warn('KODO 目录浏览失败', { bucket: merged.bucket, path, reason })
      throw new BadRequestError(`浏览空间目录失败：${reason}`)
    }
  }

  async remove() {
    const removed = deleteKodoSettings() > 0
    const next = await reloadConfig()
    if (this.ctx.router.config !== next) await this.ctx.router.rebuild(next)
    logger.audit('kodo.settings.remove', { removed })
    return { ...this.get(), removed }
  }
}
