import { createRequire } from 'node:module'
import { getConfig, reloadConfig, getRevision } from '../../config/index.js'
import { readCosSettings, writeCosSettings, deleteCosSettings } from '../../config/db.js'
import { normalizeCosSettings, maskCosView, COS_SECRET_FIELDS } from '../../config/cosSchema.js'
import { domainError } from '../../config/customDomain.js'
import { BadRequestError } from '../../core/errors.js'
import { logger } from '../../core/logger.js'
import { assertConfiguredEndpoint } from '../../utils/ssrfGuard.js'
import { rootPathError } from './cloudSettings.utils.js'
import { browseCos, describeBrowse, assertBrowsePath } from './rootBrowse.js'
import { normalizeRootPath } from '../../utils/virtualPath.js'

const require = createRequire(import.meta.url)

const DEFAULT_VIEW = {
  enabled: false,
  mountPath: '/cos',
  prefix: '',
  bucket: '',
  region: 'ap-guangzhou',
  domain: '',
  secure: true,
  secretId: '',
  hasSecretKey: false,
  hasSessionToken: false,
  credentialsBroken: false,
  updatedAt: null
}

function sdkInstalled() {
  try { require.resolve('cos-nodejs-sdk-v5'); return true } catch { return false }
}

/** 掩码值或空串都表示「沿用已保存的凭据」，避免前端把掩码当成真 SecretId 写回去。 */
function inheritSecret(field, value, existing) {
  const v = String(value ?? '').trim()
  if (!v || v.includes('****')) return existing?.[field] || ''
  return v
}

/** 草稿（未启用）允许字段留空；启用或测试连接时所有必填项都必须完整。 */
function validateSettings(s, { requireCredentials = true } = {}) {
  const problems = []
  if (s.region && !/^[a-z0-9][a-z0-9-]*$/i.test(s.region)) problems.push('Region 格式不正确（应形如 ap-guangzhou）')
  if (s.bucket && !/^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?-\d{5,}$/.test(s.bucket)) {
    problems.push('存储桶名称应带 APPID 后缀，形如 my-bucket-1250000000（全小写，可含连字符）')
  }
  const segments = s.mountPath.split('/').slice(1)
  if (s.mountPath !== '/' && segments.some(seg => !seg || seg === '.' || seg === '..' || /[\\:*?"<>|]/.test(seg))) {
    problems.push('挂载路径不合法（只能使用 / 开头的目录路径，且不能包含 .. 或特殊字符）')
  }
  const pErr = rootPathError(s.prefix)
  if (pErr) problems.push(pErr)
  const dErr = domainError(s.domain)
  if (dErr) problems.push(`自定义域名：${dErr}`)
  if (requireCredentials) {
    if (!s.region) problems.push('请填写 Region')
    if (!s.bucket) problems.push('请填写存储桶名称')
    if (!s.secretId) problems.push('请填写 SecretId')
    if (!s.secretKey) problems.push('请填写 SecretKey')
  }
  if (problems.length) throw new BadRequestError(problems.join('；'))
}

function redact(message, s) {
  let out = String(message || '').slice(0, 260)
  for (const k of COS_SECRET_FIELDS) {
    const secret = s?.[k]
    if (secret && secret.length >= 4) out = out.split(secret).join('***')
  }
  return out
}

/**
 * 把 SDK 的原始错误翻译成用户能据此行动的原因。
 * 云端 403 有四五种成因（SecretId 错、SecretKey 错、子账号无权限、桶策略拒绝），
 * 直接抛「AccessDenied」只会让人去翻文档，这里按错误码分流。
 */
function friendlyCosError(err, s) {
  const code = err?.error?.Code || err?.code || ''
  const status = Number(err?.statusCode || err?.status || 0)
  const rawMsg = String(err?.error?.Message || err?.message || '')
  let reason
  // 403 既可能是密钥/权限问题，也可能是 Region 填错（COS 用 AccessDenied 掩盖了这一点）。
  // SDK 原始文案里会点名 region / endpoint / bucket，据此区分，避免又把人赶去重置密钥。
  if (status === 403 && /region|endpoint|does not exist|not exist/i.test(rawMsg)) {
    reason = 'Region 与存储桶所在地域不一致，或存储桶不存在（与 SecretId 无关）。请到控制台核对存储桶所在地域，例如 ap-guangzhou / ap-shanghai'
  } else if (/InvalidAccessKeyId|InvalidSecretId|AccessDenied/i.test(code) || status === 403) {
    reason = 'SecretId / SecretKey 不正确，或该子账号未被授予此存储桶的访问权限'
  } else if (/SignatureDoesNotMatch/i.test(code)) reason = 'SecretKey 不正确（签名不匹配）'
  else if (status === 404 || /NoSuchBucket/i.test(code)) reason = '存储桶不存在，或 Region 与存储桶所在地域不一致'
  else if (/ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|timeout|RequestTimeout/i.test(`${code} ${err?.message || ''}`)) {
    reason = '网络连接超时 / 域名无法解析，请检查 Region 与外网访问策略'
  } else reason = redact(err?.error?.Message || err?.message || code || '未知错误', s)
  return redact(reason, s)
}

async function makeClient(s) {
  let COS
  try {
    const mod = await import('cos-nodejs-sdk-v5')
    COS = mod.default || mod
  } catch {
    throw new BadRequestError('服务器未安装 cos-nodejs-sdk-v5 SDK，请先在项目根目录执行 npm install（该依赖位于 optionalDependencies）')
  }
  const options = {
    SecretId: s.secretId,
    SecretKey: s.secretKey,
    Protocol: s.secure ? 'https:' : 'http:',
    Timeout: 20000
  }
  // 测试连接必须走与实际挂载相同的域名，否则「测试通过」但正式读写失败
  if (s.domain) options.Domain = s.domain
  if (s.sessionToken) options.SecurityToken = s.sessionToken
  return new COS(options)
}

/**
 * 浏览用的凭据来源：表单值 → 库里已保存值 → 当前生效挂载（.env / config.yaml）。
 * 用环境变量配好的站点表单是空的，但挂载在线；不做这层兜底会误报「请填写密钥」。
 */
function browseSettings(input) {
  const existing = readCosSettings()
  const incoming = normalizeCosSettings(input)
  const base = normalizeCosSettings({
    ...incoming,
    secretId: inheritSecret('secretId', incoming.secretId, existing),
    secretKey: inheritSecret('secretKey', incoming.secretKey, existing),
    sessionToken: inheritSecret('sessionToken', incoming.sessionToken, existing)
  })
  const m = getConfig().storage.mounts.find(x => x.type === 'cos') || {}
  return normalizeCosSettings({
    ...base,
    secretId: base.secretId || m.secretId || '',
    secretKey: base.secretKey || m.secretKey || '',
    sessionToken: base.sessionToken || m.sessionToken || '',
    bucket: base.bucket || m.bucket || '',
    region: base.region || m.region || '',
    domain: base.domain || m.domain || ''
  })
}

/** 只读探测：列 1 个对象即可验证密钥、存储桶、地域与权限，不做任何写操作。 */
async function probe(s) {
  if (s.domain) await assertConfiguredEndpoint(s.domain, 'COS 自定义域名')
  const client = await makeClient(s)
  // 带 Delimiter 列一层，用来回显「根路径下有几个文件夹 / 文件」；
  // 走与浏览选择器同一套实现，dirs 恒为数组，四家后端形状一致
  try {
    const listed = await browseCos(client, s, s.prefix)
    return {
      ok: true,
      bucket: s.bucket,
      region: s.region,
      prefix: s.prefix,
      objects: listed.dirs.length + listed.files,
      root: describeBrowse(s.prefix, listed),
      requestId: listed.requestId || null
    }
  } catch (err) {
    const reason = friendlyCosError(err, s)
    logger.warn('COS 连接测试失败', { bucket: s.bucket, region: s.region, reason })
    throw new BadRequestError(`连接测试未通过：${reason}`)
  }
}

/**
 * 网页端腾讯云 COS 设置服务。
 * 与 OSS 相同：只暴露脱敏视图；保存后触发配置热重载，让挂载点立即生效并经由 SSE 通知已打开的页面。
 */
export class CosSettingsService {
  constructor(ctx) { this.ctx = ctx }

  get() {
    const cfg = getConfig()
    const rt = readCosSettings()
    const env = cfg.cosFromEnv || cfg.cos || {}
    const envConfigured = !!(env.secretId && env.secretKey && env.bucket && env.region)
    const cosMounts = cfg.storage.mounts.filter(m => m.type === 'cos')
    const fileConfigured = cosMounts.some(m => m.source !== 'web')
    const webEffective = cosMounts.some(m => m.source === 'web')
    const complete = !!rt && !rt.credentialsBroken && !!(rt.secretId && rt.secretKey && rt.bucket && rt.region)
    const source = webEffective ? 'web' : fileConfigured ? 'file' : envConfigured ? 'env' : 'none'

    let effective = null
    if (webEffective) {
      const m = cosMounts.find(x => x.source === 'web')
      effective = {
        mountPath: m?.path || rt?.mountPath,
        bucket: m?.bucket || rt?.bucket,
        region: m?.region || rt?.region,
        prefix: m?.prefix || '',
        domain: m?.domain || rt?.domain || '',
        secure: m?.secure !== false,
        source: 'web'
      }
    } else if (fileConfigured) {
      const m = cosMounts.find(x => x.source !== 'web')
      effective = {
        mountPath: m?.path, bucket: m?.bucket, region: m?.region,
        prefix: m?.prefix || '', domain: m?.domain || '', secure: m?.secure !== false, source: 'file'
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
      sdkInstalled: sdkInstalled(),
      settings: maskCosView(rt) || { ...DEFAULT_VIEW },
      effective,
      mountAdjusted: cfg.cosMountAdjusted || null,
      mounts: this.ctx.router.mountDetails?.() || this.ctx.router.mountList(),
      // 配置了就绪的 OSS 时提示两者可并存，避免用户误以为二选一
      ossMounted: cfg.storage.mounts.some(m => m.type === 'oss')
    }
  }

  /** 合并已有凭据（支持前端只传掩码/空串）、校验、可选连通性测试、落盘、热重载。 */
  async save(input = {}) {
    const existing = readCosSettings()
    const incoming = normalizeCosSettings(input)
    const merged = normalizeCosSettings({
      ...incoming,
      secretId: inheritSecret('secretId', incoming.secretId, existing),
      secretKey: inheritSecret('secretKey', incoming.secretKey, existing),
      sessionToken: inheritSecret('sessionToken', incoming.sessionToken, existing)
    })
    validateSettings(merged, { requireCredentials: merged.enabled })
    // 根路径 / 固定给本地存储，保存时直接把 / 纠正成 /cos
    if (merged.mountPath === '/') merged.mountPath = '/cos'

    const verify = input.verify !== false && input.verify !== 'false'
    let connection = null
    if (verify && merged.enabled) connection = await probe(merged)

    writeCosSettings(merged)
    logger.audit('cos.settings.save', {
      enabled: merged.enabled, mountPath: merged.mountPath,
      bucket: merged.bucket, region: merged.region, verified: !!connection
    })

    const next = await reloadConfig()
    if (this.ctx.router.config !== next) await this.ctx.router.rebuild(next)

    const state = this.get()
    if (merged.enabled && state.source !== 'web') {
      return { ...state, warning: '配置已保存但挂载未生效，请检查服务日志与参数' }
    }
    return { ...state, connection }
  }

  /** 用当前表单值（或已保存值）测试连接，不改动任何配置。 */
  async test(input = {}) {
    const existing = readCosSettings()
    const incoming = normalizeCosSettings(input)
    const merged = normalizeCosSettings({
      ...incoming,
      secretId: inheritSecret('secretId', incoming.secretId, existing),
      secretKey: inheritSecret('secretKey', incoming.secretKey, existing),
      sessionToken: inheritSecret('sessionToken', incoming.sessionToken, existing)
    })
    validateSettings(merged)
    return probe(merged)
  }

  /** 浏览桶内目录，供「根路径」选择器使用；草稿凭据同样可用。 */
  async browse(input = {}) {
    const merged = browseSettings(input)
    validateSettings(merged)
    if (merged.domain) await assertConfiguredEndpoint(merged.domain, 'COS 自定义域名')
    const path = assertBrowsePath(normalizeRootPath(input.path))
    const client = await makeClient(merged)
    try {
      return { ok: true, ...describeBrowse(path, await browseCos(client, merged, path)) }
    } catch (err) {
      const reason = friendlyCosError(err, merged)
      logger.warn('COS 目录浏览失败', { bucket: merged.bucket, path, reason })
      throw new BadRequestError(`浏览存储桶目录失败：${reason}`)
    }
  }

  async remove() {
    const removed = deleteCosSettings() > 0
    const next = await reloadConfig()
    if (this.ctx.router.config !== next) await this.ctx.router.rebuild(next)
    logger.audit('cos.settings.remove', { removed })
    return { ...this.get(), removed }
  }
}
