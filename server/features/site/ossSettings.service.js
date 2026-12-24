import { createRequire } from 'node:module'
import { getConfig, reloadConfig, getRevision } from '../../config/index.js'
import { normalizeSettings, publicSettingsView } from '../../config/runtime.js'
import { domainError } from '../../config/customDomain.js'
import { readOssSettings, writeOssSettings, deleteOssSettings } from '../../config/db.js'
import { BadRequestError } from '../../core/errors.js'
import { logger } from '../../core/logger.js'
import { assertConfiguredEndpoint } from '../../utils/ssrfGuard.js'
import { rootPathError } from './cloudSettings.utils.js'
import { browseOss, describeBrowse, assertBrowsePath } from './rootBrowse.js'
import { normalizeRootPath } from '../../utils/virtualPath.js'

const require = createRequire(import.meta.url)
const SECRET_FIELDS = ['accessKeyId', 'accessKeySecret', 'securityToken']

const DEFAULT_VIEW = {
  enabled: false,
  mountPath: '/oss',
  prefix: '',
  endpoint: 'oss-cn-hangzhou.aliyuncs.com',
  region: 'oss-cn-hangzhou',
  bucket: '',
  domain: '',
  secure: true,
  accessKeyId: '',
  hasAccessKeySecret: false,
  hasSecurityToken: false,
  credentialsBroken: false,
  updatedAt: null
}

function sdkInstalled() {
  try { require.resolve('ali-oss'); return true } catch { return false }
}

/** 掩码值或空串都表示「沿用已保存的凭据」，避免前端把掩码当成真 AK 写回去。 */
function inheritSecret(field, value, existing) {
  const v = String(value ?? '').trim()
  if (!v || v.includes('****')) return existing?.[field] || ''
  return v
}

/** 草稿（未启用）允许字段留空；启用或测试连接时所有必填项都必须完整。 */
function validateSettings(s, { requireCredentials = true } = {}) {
  const problems = []
  if (s.endpoint && !/^[a-z0-9][a-z0-9.-]*(:\d+)?$/i.test(s.endpoint)) problems.push('Endpoint 格式不正确（应形如 oss-cn-hangzhou.aliyuncs.com）')
  if (s.bucket && !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(s.bucket)) problems.push('Bucket 名称不合法（3~63 位小写字母、数字、连字符）')
  const segments = s.mountPath.split('/').slice(1)
  if (s.mountPath !== '/' && segments.some(seg => !seg || seg === '.' || seg === '..' || /[\\:*?"<>|]/.test(seg))) {
    problems.push('挂载路径不合法（只能使用 / 开头的目录路径，且不能包含 .. 或特殊字符）')
  }
  const pErr = rootPathError(s.prefix)
  if (pErr) problems.push(pErr)
  const dErr = domainError(s.domain)
  if (dErr) problems.push(`自定义域名：${dErr}`)
  if (requireCredentials) {
    if (!s.endpoint) problems.push('请填写 Endpoint')
    if (!s.bucket) problems.push('请填写 Bucket 名称')
    if (!s.accessKeyId) problems.push('请填写 AccessKey ID')
    if (!s.accessKeySecret) problems.push('请填写 AccessKey Secret')
  }
  if (problems.length) throw new BadRequestError(problems.join('；'))
}

function redact(message, s) {
  let out = String(message || '').slice(0, 260)
  for (const k of SECRET_FIELDS) {
    const secret = s?.[k]
    if (secret && secret.length >= 4) out = out.split(secret).join('***')
  }
  return out
}

function friendlyOssError(err, s) {
  const code = err?.code || ''
  const status = Number(err?.status || 0)
  let reason
  if (status === 403 || /InvalidAccessKeyId|AccessDenied|SecurityToken/i.test(code)) reason = 'AccessKey 无效、STS Token 已过期，或 RAM 权限不足'
  else if (/SignatureDoesNotMatch/i.test(code)) reason = 'AccessKey Secret 不正确（签名不匹配）'
  else if (status === 404 || /NoSuchBucket/i.test(code)) reason = 'Bucket 不存在，或 Endpoint 与 Bucket 所在地域不匹配'
  else if (/ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|timeout|RequestTimeout/i.test(`${code} ${err?.message || ''}`)) reason = '网络连接超时 / Endpoint 无法解析，请检查地域与内网域名'
  else reason = redact(err?.message || code || '未知错误', s)
  return redact(reason, s)
}

/** 加载 ali-oss（optionalDependency，缺失时给出可执行指引）。 */
async function loadSdk() {
  try {
    const mod = await import('ali-oss')
    return mod.default || mod
  } catch {
    throw new BadRequestError('服务器未安装 ali-oss SDK，请先在项目根目录执行 npm install（该依赖位于 optionalDependencies）')
  }
}

async function makeClient(s) {
  const OSS = await loadSdk()
  const options = {
    accessKeyId: s.accessKeyId,
    accessKeySecret: s.accessKeySecret,
    bucket: s.bucket,
    // 自定义域名走 CNAME，SDK 不会再把 bucket 拼到 hostname 前
    endpoint: s.domain || s.endpoint,
    cname: !!s.domain,
    secure: s.secure,
    timeout: '20s'
  }
  if (s.region) options.region = s.region
  if (s.securityToken) options.stsToken = s.securityToken
  return new OSS(options)
}

/**
 * Endpoint 与 Bucket 地域不匹配时，OSS 同样回 403 AccessDenied，
 * 文案是「must be addressed using the specified endpoint」。
 * 这种错误极易被当成「AccessKey 填错了」，必须单独识别出来。
 */
function isEndpointMismatch(err) {
  const text = `${err?.code || ''} ${err?.message || ''}`
  return /must be addressed using the specified endpoint|PermanentRedirect|PermanentMove/i.test(text)
}

/**
 * 查 Bucket 的真实地域（账号级 ListBuckets，与请求用的 Endpoint 无关）。
 *
 * 为什么值得多打一次接口：地域填错时用户看到的是「AccessKey 无效」，
 * 于是会去控制台反复重置密钥——方向完全错了。查出真实地域后可以直接告诉他
 * 「改成 oss-cn-hangzhou.aliyuncs.com」，一次点击就能修好。
 * RAM 子账号若没有 ListBuckets 权限则静默返回 null，回退到通用文案。
 */
async function detectBucketRegion(s) {
  try {
    const OSS = await loadSdk()
    const probeClient = new OSS({
      accessKeyId: s.accessKeyId,
      accessKeySecret: s.accessKeySecret,
      endpoint: s.endpoint || 'oss-cn-hangzhou.aliyuncs.com',
      secure: true,
      timeout: '10s'
    })
    const res = await probeClient.listBuckets({ 'max-keys': 1000 })
    const hit = (res?.buckets || []).find(b => String(b.name) === s.bucket)
    return hit?.region ? String(hit.region) : null
  } catch {
    return null
  }
}

/**
 * 保存时的「地域一致性」提醒（只在填了自定义域名时调用）。
 *
 * 自定义域名走 CNAME，无论 Endpoint 填哪个地域都能通——于是地域填错会被长期掩盖。
 * 等哪天域名不可用，挂载会突然全线失败，报的还是「AccessKey 无效」，非常难查。
 * 这里只是提醒，不阻断保存：现有配置确实能跑，用户有权先不改。
 */
async function endpointRegionWarning(s) {
  const m = /^oss-([a-z0-9-]+?)(?:-internal)?\.aliyuncs\.com$/i.exec(s.endpoint || '')
  const endpointRegion = m ? `oss-${m[1]}` : ''
  // 传输加速 / 双栈域名本身不含真实地域，不参与比较
  if (!endpointRegion || /^oss-(accelerate|dualstack)/.test(endpointRegion)) return null
  const realRegion = await detectBucketRegion(s)
  if (!realRegion || realRegion === endpointRegion) return null
  return `当前可正常使用，但建议把 Endpoint 从 ${endpointRegion} 改成 ${realRegion}.aliyuncs.com`
    + `（Bucket 实际在 ${realRegion}，现在能连通只是因为自定义域名 ${s.domain} 把请求转到了正确地域）。`
    + `域名一旦失效（未备案被拦、证书过期、CNAME 被删），挂载会整体不可用，报错还容易被误判成 AccessKey 问题。`
}

/**
 * 把 SDK 异常翻译成「用户下一步该做什么」，并把可一键执行的修正方案放在 details 里。
 * 前端只在 kind === 'endpoint-mismatch' 且有 suggestEndpoint 时渲染「改用 xxx」按钮。
 */
async function diagnoseOssError(err, s) {
  if (isEndpointMismatch(err)) {
    const region = await detectBucketRegion(s)
    if (region) {
      const suggestEndpoint = region.startsWith('oss-') ? `${region}.aliyuncs.com` : `oss-${region}.aliyuncs.com`
      return {
        message: `Bucket「${s.bucket}」实际在 ${region}，当前 Endpoint 是 ${s.endpoint}。`
          + `请把 Endpoint 换成 ${suggestEndpoint}——这个报错与 AccessKey 无关；如果 Bucket 已绑定自定义域名，填自定义域名也可以。`,
        details: { kind: 'endpoint-mismatch', bucket: s.bucket, endpoint: s.endpoint, actualRegion: region, suggestEndpoint, suggestRegion: region }
      }
    }
    return {
      message: 'Endpoint 与 Bucket 所在地域不匹配（与 AccessKey 无关）。请把 Endpoint 换成 Bucket 实际所在地域的节点，例如 oss-cn-hangzhou.aliyuncs.com；已绑定自定义域名的话，填自定义域名也能绕过这个问题。',
      details: { kind: 'endpoint-mismatch', bucket: s.bucket, endpoint: s.endpoint }
    }
  }
  return { message: friendlyOssError(err, s), details: null }
}

/**
 * 浏览用的凭据来源：表单值 → 库里已保存值 → 当前生效挂载（.env / config.yaml）。
 *
 * 最后一层很关键：用环境变量配置好的站点，网页表单里是空的，但挂载其实一直在线。
 * 若不做这层兜底，「浏览选择」会在明明可用的存储上报「请填写 AccessKey」，非常反直觉。
 */
function browseSettings(input) {
  const existing = readOssSettings()
  const incoming = normalizeSettings(input)
  const base = normalizeSettings({
    ...incoming,
    accessKeyId: inheritSecret('accessKeyId', incoming.accessKeyId, existing),
    accessKeySecret: inheritSecret('accessKeySecret', incoming.accessKeySecret, existing),
    securityToken: inheritSecret('securityToken', incoming.securityToken, existing)
  })
  const m = getConfig().storage.mounts.find(x => x.type === 'oss') || {}
  return normalizeSettings({
    ...base,
    accessKeyId: base.accessKeyId || m.accessKeyId || '',
    accessKeySecret: base.accessKeySecret || m.accessKeySecret || '',
    securityToken: base.securityToken || m.securityToken || '',
    bucket: base.bucket || m.bucket || '',
    endpoint: base.endpoint || m.endpoint || '',
    region: base.region || m.region || '',
    domain: base.domain || m.domain || ''
  })
}

/** 只读探测：列一层对象即可验证 AK/SK、Bucket、Endpoint、权限与网络连通性。 */
async function probe(s) {
  await assertConfiguredEndpoint(s.endpoint || 'oss-cn-hangzhou.aliyuncs.com', 'OSS Endpoint')
  if (s.domain) await assertConfiguredEndpoint(s.domain, 'OSS Endpoint')
  const client = await makeClient(s)
  try {
    // 顺便按 delimiter 列一层，回传「根路径下有几个文件夹 / 文件」：
    // 用户选了根路径后最关心的就是「到底挂到哪了、里面有没有东西」。
    // 这里复用浏览实现的收尾逻辑（describeBrowse），保证 dirs 恒为 [{name,path}] 数组：
    // 四家后端回传同一种形状，前端直接取 length 就不会再出现 undefined。
    const listed = await browseOss(client, s.prefix)
    return {
      ok: true,
      bucket: s.bucket,
      endpoint: s.endpoint,
      prefix: s.prefix,
      objects: listed.dirs.length + listed.files,
      root: describeBrowse(s.prefix, listed),
      requestId: listed.requestId || null
    }
  } catch (err) {
    const diag = await diagnoseOssError(err, s)
    logger.warn('OSS 连接测试失败', {
      bucket: s.bucket, endpoint: s.endpoint,
      kind: diag.details?.kind || null, reason: diag.message
    })
    throw new BadRequestError(`连接测试未通过：${diag.message}`, diag.details)
  }
}

/**
 * 网页端 OSS 设置服务。
 * 只暴露脱敏视图；保存后触发配置热重载，让挂载点立即生效并经由 SSE 通知所有已打开的页面。
 */
export class OssSettingsService {
  constructor(ctx) { this.ctx = ctx }

  get() {
    const cfg = getConfig()
    const rt = readOssSettings()
    const env = cfg.ossFromEnv || {}
    const envConfigured = !!(env.accessKeyId && env.accessKeySecret && env.bucket)
    const ossMounts = cfg.storage.mounts.filter(m => m.type === 'oss')
    const fileConfigured = ossMounts.some(m => m.source !== 'web')
    const webEffective = cfg.runtimeSource === 'web'
    const complete = !!rt && !rt.credentialsBroken && !!(rt.accessKeyId && rt.accessKeySecret && rt.bucket && rt.endpoint)
    const source = webEffective ? 'web' : fileConfigured ? 'file' : envConfigured ? 'env' : 'none'

    let effective = null
    if (webEffective) {
      const m = ossMounts.find(x => x.source === 'web')
      effective = {
        mountPath: m?.path || rt?.mountPath,
        bucket: m?.bucket || rt?.bucket,
        endpoint: m?.endpoint || rt?.endpoint,
        region: m?.region || rt?.region,
        prefix: m?.prefix || '',
        domain: m?.domain || rt?.domain || '',
        secure: m?.secure !== false,
        source: 'web'
      }
    } else if (fileConfigured) {
      const m = ossMounts.find(x => x.source !== 'web')
      effective = {
        mountPath: m?.path, bucket: m?.bucket, endpoint: m?.endpoint,
        region: m?.region, prefix: m?.prefix || '', domain: m?.domain || '',
        secure: m?.secure !== false, source: 'file'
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
      settings: publicSettingsView(rt) || { ...DEFAULT_VIEW },
      effective,
      // 请求了 /（或与本地挂载重名）时实际挂到 /oss，前端据此给出提示
      mountAdjusted: cfg.ossMountAdjusted || null,
      mounts: this.ctx.router.mountDetails?.() || this.ctx.router.mountList()
    }
  }

  /** 合并已有凭据（支持前端只传掩码/空串）、校验、可选连通性测试、落盘、热重载。 */
  async save(input = {}) {
    const existing = readOssSettings()
    const incoming = normalizeSettings(input)
    const merged = normalizeSettings({
      ...incoming,
      accessKeyId: inheritSecret('accessKeyId', incoming.accessKeyId, existing),
      accessKeySecret: inheritSecret('accessKeySecret', incoming.accessKeySecret, existing),
      securityToken: inheritSecret('securityToken', incoming.securityToken, existing)
    })
    validateSettings(merged, { requireCredentials: merged.enabled })
    // 根路径 / 固定给本地存储，保存时直接把 / 纠正成 /oss：
    // 否则配置里长期留着 /，与实际挂载（/oss）不一致，用户每次打开设置都会看到"被改挂"的提示。
    if (merged.mountPath === '/') merged.mountPath = '/oss'

    const verify = input.verify !== false && input.verify !== 'false'
    let connection = null
    let endpointWarning = null
    if (verify && merged.enabled) {
      connection = await probe(merged)
      // 连通了不代表配置是对的：填了自定义域名时，CNAME 会把「Endpoint 地域填错」这件事盖住。
      // 这种配置平时能用，一旦域名不可用（未备案被拦、证书过期、CNAME 被删）挂载会整体挂掉，
      // 排查时又只看到「AccessKey 无效」。所以保存时顺手比对一次真实地域，给一句可执行的建议。
      if (merged.domain) endpointWarning = await endpointRegionWarning(merged)
    }

    writeOssSettings(merged)
    logger.audit('oss.settings.save', {
      enabled: merged.enabled, mountPath: merged.mountPath,
      bucket: merged.bucket, endpoint: merged.endpoint, verified: !!connection
    })

    const next = await reloadConfig()
    if (this.ctx.router.config !== next) await this.ctx.router.rebuild(next)

    const state = this.get()
    if (merged.enabled && state.source !== 'web') {
      return { ...state, warning: '配置已保存但挂载未生效，请检查服务日志与参数' }
    }
    return { ...state, connection, ...(endpointWarning ? { warning: endpointWarning, warningLevel: 'info' } : {}) }
  }

  /** 用当前表单值（或已保存值）测试连接，不改动任何配置。 */
  async test(input = {}) {
    const existing = readOssSettings()
    const incoming = normalizeSettings(input)
    const merged = normalizeSettings({
      ...incoming,
      accessKeyId: inheritSecret('accessKeyId', incoming.accessKeyId, existing),
      accessKeySecret: inheritSecret('accessKeySecret', incoming.accessKeySecret, existing),
      securityToken: inheritSecret('securityToken', incoming.securityToken, existing)
    })
    validateSettings(merged)
    return probe(merged)
  }

  /**
   * 浏览桶内目录，供「根路径」选择器使用。
   *
   * 与 test 一样接受「未保存的草稿凭据」，因此可以先选文件夹再保存；
   * 路径参数是「桶内相对目录」，与配置项 prefix 同构，选中后可直接写回。
   */
  async browse(input = {}) {
    const merged = browseSettings(input)
    validateSettings(merged)
    if (merged.endpoint) await assertConfiguredEndpoint(merged.endpoint, 'OSS Endpoint')
    if (merged.domain) await assertConfiguredEndpoint(merged.domain, 'OSS Endpoint')
    const path = assertBrowsePath(normalizeRootPath(input.path))
    const client = await makeClient(merged)
    try {
      return { ok: true, ...describeBrowse(path, await browseOss(client, path)) }
    } catch (err) {
      const reason = friendlyOssError(err, merged)
      logger.warn('OSS 目录浏览失败', { bucket: merged.bucket, path, reason })
      throw new BadRequestError(`浏览存储桶目录失败：${reason}`)
    }
  }

  async remove() {
    const removed = deleteOssSettings() > 0
    const next = await reloadConfig()
    if (this.ctx.router.config !== next) await this.ctx.router.rebuild(next)
    logger.audit('oss.settings.remove', { removed })
    return { ...this.get(), removed }
  }
}
