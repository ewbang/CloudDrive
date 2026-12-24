/**
 * ============================================================================
 *  配置中心（config/index.js）
 * ============================================================================
 * 负责把「多来源配置」合并成一份统一、归一化、校验过的运行时配置对象：
 *
 *   优先级（高 → 低）：
 *     网页设置（SQLite 覆盖层） > 环境变量 (.env) > config.yaml > 内置 DEFAULTS
 *   其中：
 *   • DEFAULTS：代码内置基线（见文件中部）；
 *   • config.yaml：磁盘上的 YAML，支持 snake_case 键（normalizeKeys 兼容 camelCase）；
 *   • 环境变量：容器部署主要入口（PORT / DATA_ROOT / OSS_* / COS_* / KODO_* / USS_* / JWT_SECRET …）；
 *   • 数据库覆盖层：网页「设置」写入 SQLite 的项（白名单受 schema.js 约束）。
 *
 * 关键设计：
 *   • 认证密钥（JWT/SHARE）与密码哈希在进程生命周期内固定（buildAuth 用 authStatic
 *     缓存），热重载不会重新生成，否则会让已登录会话 / 已签发直链全部失效；
 *   • assemble() 是装配核心：deepMerge(默认, yaml) → applyEnv → normalizeKeys →
 *     applyDatabase → buildAuth → normalize(单位换算) → validate；
 *   • reloadConfig() 用于 config.yaml 热重载与网页保存 OSS 设置，会通知所有订阅者
 *     （存储适配器重建等）。
 * ============================================================================
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import yaml from 'js-yaml'
import bcrypt from 'bcryptjs'
import { fileURLToPath } from 'node:url'
import { logger } from '../core/logger.js'
import { parseSize, parseDuration, normalizeUsername } from '../utils/helpers.js'
import {
  initDatabase, closeDatabase, readSettingOverrides, readOssSettings, readCosSettings,
  readKodoSettings, readUssSettings, dbInfo,
  readAdminPasswordRecord, writeAdminPasswordRecord, signingKeys, writeSettingOverrides,
  readOfficeJwtSecret, writeOfficeJwtSecret
} from './db.js'
import { CONFIG_ITEMS, setConfigValue } from './schema.js'

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

const DEFAULTS = {
  server: { port: 5052, baseUrl: '/', corsOrigins: [], trustProxy: true },
  storage: { mounts: [{ path: '/', type: 'local', root: './data' }], followSymlinks: false, listCacheTtl: 0 },
  upload: { maxConcurrent: 3, maxFileSize: '1GB', chunkSize: '5MB', conflictStrategy: 'rename' },
  gallery: { columns: 'auto', gap: 12, thumbnailSize: 200, radius: 8, showFilename: false, fit: 'cover' },
  preview: {
    textMaxSize: '5MB', thumbnailSize: 320,
    // 文档预览可切换三种引擎：
    //   onlyoffice  — 自建 ONLYOFFICE Document Server（editor iframe + JWT 签名）
    //   kkfileview  — 自建 kkFileView（onlinePreview?url=base64）
    //   microsoft   — 微软 Office 在线预览公开服务（view.officeapps.live.com）
    // enable/engine/url/publicUrl 可在网页「站点设置 → Office 预览」热更新。
    // 默认关闭：三者都会把完整文件字节交给外部服务，必须由管理员显式开启。
    // jwtSecret 属于凭据，只从 ONLYOFFICE_JWT_SECRET 环境变量读取，绝不放进网页可编辑项。
    onlyOfficeEnabled: false,
    officeEngine: 'onlyoffice',
    onlyOfficeUrl: 'https://office.ewbang.com',
    kkFileViewUrl: '',
    onlyOfficePublicUrl: '',
    onlyOfficeAllowPublic: false,
    onlyOfficeJwtSecret: '',
    // 密钥来源：'env'（ONLYOFFICE_JWT_SECRET）| 'database'（网页保存）| ''（未配置）
    onlyOfficeJwtSource: ''
  },
  chat: { enabled: true, name: '技术支持', avatar: '', welcome: '您好，请描述您遇到的问题。', hours: 24, fileMB: 100, fileDays: 7, days: 30, images: true, files: true, sound: true },
  security: {
    hiddenPatterns: ['^\\.'],
    allowDirectLinkHidden: false,
    allowDirectLinkEncrypted: false,
    // 管理端 endpoint 探测默认拒绝私网/回环/元数据地址；自托管内网存储需显式打开。
    allowPrivateEndpoints: false,
    // 默认要求登录：永久直链 /d/<路径> 只是路径编码、无法撤销，
    // 匿名开放等于把目录树暴露给任何猜到路径的人（公开仓库的部署会被批量扫描）。
    requireAuthDirectLink: true,
    // 普通 API / 上传的 IP 限流开关。默认开启；私有部署可关掉以免批量上传被 429。
    // 关闭只影响 apiLimiter / uploadLimiter，登录、验证码、匿名分享仍各自限流。
    rateLimitEnabled: true,
    rateLimitWindowMs: 60000,
    rateLimitMax: 600,
    directLinkRateMax: 120,
    // 上传票据单独限流：每张票据都会在云端留下未完成分片，刷接口确实有成本。
    // 但它与"文件个数"一比一，个人网盘批量传照片动辄几百个文件，120/min 会卡住正常操作。
    // 这里给到 3000/min（约 50 个文件/秒），仍能挡住恶意刷票，又不误伤批量上传。
    ticketRateMax: 3000,
    // 是否允许一次删掉整个非空文件夹（连同内部文件）。
    // 默认开启：四个存储适配器都实现了递归删除。关掉则必须先清空才能删，
    // 适合担心误删、且愿意多点几层的场景。
    allowDeleteNonEmptyDir: true,
    trashDays: '30',
    trashLocal: true, trashOss: true, trashCos: true, trashKodo: true, trashUss: true,
    captchaEnabled: true,
    captchaAfterFailures: 0,
    ipGeoLookup: true
  },
  share: { tempLinkTtl: '24h', qrSize: 256 }
}

function loadDotEnv() {
  const file = path.join(PROJECT_ROOT, '.env')
  if (!fs.existsSync(file)) return
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue
    const m = /^\s*([\w.-]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (!m) continue
    let value = m[2]
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (process.env[m[1]] === undefined) process.env[m[1]] = value
  }
  logger.info('已加载 .env 配置文件')
}

function deepMerge(base, patch) {
  const out = Array.isArray(base) ? [...base] : { ...base }
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v)
    } else if (v !== undefined) out[k] = v
  }
  return out
}

function configPath() {
  const p = process.env.CONFIG_PATH || path.join(PROJECT_ROOT, 'config.yaml')
  return path.isAbsolute(p) ? p : path.resolve(PROJECT_ROOT, p)
}

function readYamlFile() {
  const p = configPath()
  if (!fs.existsSync(p)) {
    logger.warn('未找到 config.yaml，使用内置默认配置', { path: p })
    return {}
  }
  try {
    return yaml.load(fs.readFileSync(p, 'utf8')) || {}
  } catch (err) {
    throw new Error(`config.yaml 解析失败: ${err.message}`)
  }
}

function envInt(key, fallback) {
  const v = process.env[key]
  if (v == null || v === '') return fallback
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function applyEnv(cfg) {
  const e = process.env
  cfg.server.port = envInt('PORT', cfg.server.port)
  if (e.BASE_URL) cfg.server.baseUrl = e.BASE_URL
  if (e.CORS_ORIGIN) cfg.server.corsOrigins = e.CORS_ORIGIN.split(',').map(s => s.trim()).filter(Boolean)
  if (e.TRUST_PROXY === 'true' || e.TRUST_PROXY === 'false') cfg.server.trustProxy = e.TRUST_PROXY === 'true'
  if (e.DATA_ROOT) cfg.dataRoot = e.DATA_ROOT
  if (e.METADATA_PATH) cfg.metaPath = e.METADATA_PATH
  if (e.MAX_UPLOAD_SIZE) cfg.upload.maxFileSize = e.MAX_UPLOAD_SIZE
  if (e.UPLOAD_CHUNK_SIZE) cfg.upload.chunkSize = e.UPLOAD_CHUNK_SIZE
  if (e.UPLOAD_CONCURRENT) cfg.upload.maxConcurrent = envInt('UPLOAD_CONCURRENT', cfg.upload.maxConcurrent)
  if (e.CONFLICT_STRATEGY) cfg.upload.conflictStrategy = e.CONFLICT_STRATEGY
  // ONLYOFFICE 的 JWT 密钥来源，优先级：环境变量 > 网页保存（加密入库）> 未配置。
  // 环境变量必须优先：它写在 compose 里，是部署侧的事实；若让网页的旧值覆盖，
  // 一次网页误操作就会让"看起来配好了"的部署突然报 -20，且排查方向完全相反。
  if (e.ONLYOFFICE_JWT_SECRET) {
    cfg.preview.onlyOfficeJwtSecret = e.ONLYOFFICE_JWT_SECRET
    cfg.preview.onlyOfficeJwtSource = 'env'
  } else {
    try {
      const saved = readOfficeJwtSecret()
      if (saved.secret) {
        cfg.preview.onlyOfficeJwtSecret = saved.secret
        cfg.preview.onlyOfficeJwtSource = 'database'
      }
    } catch { /* 数据库未就绪或解密失败：按未配置处理，不影响启动 */ }
  }
  // 本地挂载 root 若未单独指定，跟随 DATA_ROOT
  if (e.DATA_ROOT) {
    for (const m of cfg.storage.mounts) {
      if (m.type === 'local' && (m.root === './data' || !m.root)) m.root = e.DATA_ROOT
    }
  }
  // 阿里云 OSS 凭据（只存在于后端进程环境）
  cfg.oss = {
    accessKeyId: e.OSS_ACCESS_KEY_ID || '',
    accessKeySecret: e.OSS_ACCESS_KEY_SECRET || '',
    endpoint: e.OSS_ENDPOINT || '',
    bucket: e.OSS_BUCKET || '',
    region: e.OSS_REGION || '',
    prefix: e.OSS_PREFIX || '',
    domain: e.OSS_DOMAIN || '',
    secure: e.OSS_SECURE !== 'false'
  }
  const hasCreds = cfg.oss.accessKeyId && cfg.oss.accessKeySecret && cfg.oss.bucket
  // 腾讯云 COS 凭据，同样只存在于后端进程环境
  cfg.cos = {
    secretId: e.COS_SECRET_ID || '',
    secretKey: e.COS_SECRET_KEY || '',
    sessionToken: e.COS_SESSION_TOKEN || '',
    bucket: e.COS_BUCKET || '',
    region: e.COS_REGION || '',
    prefix: e.COS_PREFIX || '',
    domain: e.COS_DOMAIN || '',
    secure: e.COS_SECURE !== 'false'
  }
  const hasCosCreds = cfg.cos.secretId && cfg.cos.secretKey && cfg.cos.bucket && cfg.cos.region
  // 七牛云 KODO：domain 是下载域名，私有空间用它签发下载凭证；region 仅用于选择上传加速域名。
  cfg.kodo = {
    accessKey: e.KODO_ACCESS_KEY || '',
    secretKey: e.KODO_SECRET_KEY || '',
    bucket: e.KODO_BUCKET || '',
    region: (e.KODO_REGION || '').toLowerCase(),
    domain: e.KODO_DOMAIN || '',
    uploadDomain: e.KODO_UPLOAD_DOMAIN || '',
    apiDomain: e.KODO_API_DOMAIN || '',
    prefix: e.KODO_PREFIX || '',
    publicAccess: e.KODO_PUBLIC_ACCESS === 'true',
    secure: e.KODO_SECURE !== 'false'
  }
  const hasKodoCreds = cfg.kodo.accessKey && cfg.kodo.secretKey && cfg.kodo.bucket && cfg.kodo.domain
  // 又拍云 USS：operator/password 用于签名认证，service 是云存储服务名（等同桶名）。
  cfg.uss = {
    service: e.USS_SERVICE || '',
    operator: e.USS_OPERATOR || '',
    password: e.USS_PASSWORD || '',
    domain: e.USS_DOMAIN || '',
    apiDomain: e.USS_API_DOMAIN || '',
    prefix: e.USS_PREFIX || '',
    publicAccess: e.USS_PUBLIC_ACCESS === 'true',
    secure: e.USS_SECURE !== 'false'
  }
  const hasUssCreds = cfg.uss.service && cfg.uss.operator && cfg.uss.password
  const storageType = (e.STORAGE_TYPE || '').toLowerCase()
  const rootMount = (type, extra) => {
    cfg.storage.mounts = [{ path: '/', type, prefix: '', ...extra }]
    logger.info('根存储已切换', { type })
  }
  if (storageType === 'oss') {
    if (hasCreds) rootMount('oss', cfg.oss)
    else logger.warn('STORAGE_TYPE=oss 但缺少 OSS 凭据，回退到本地存储')
  } else if (storageType === 'cos') {
    if (hasCosCreds) {
      rootMount('cos', {
        secretId: cfg.cos.secretId, secretKey: cfg.cos.secretKey, sessionToken: cfg.cos.sessionToken,
        bucket: cfg.cos.bucket, region: cfg.cos.region, prefix: cfg.cos.prefix,
        domain: cfg.cos.domain, secure: cfg.cos.secure
      })
    } else logger.warn('STORAGE_TYPE=cos 但缺少 COS 凭据（COS_SECRET_ID / COS_SECRET_KEY / COS_BUCKET / COS_REGION），回退到本地存储')
  } else if (storageType === 'kodo' || storageType === 'qiniu') {
    if (hasKodoCreds) rootMount('kodo', cfg.kodo)
    else logger.warn('STORAGE_TYPE=kodo 但缺少 KODO 凭据（KODO_ACCESS_KEY / KODO_SECRET_KEY / KODO_BUCKET / KODO_DOMAIN），回退到本地存储')
  } else if (storageType === 'uss' || storageType === 'upyun') {
    if (hasUssCreds) rootMount('uss', cfg.uss)
    else logger.warn('STORAGE_TYPE=uss 但缺少 USS 凭据（USS_SERVICE / USS_OPERATOR / USS_PASSWORD），回退到本地存储')
  }
  // config.yaml 里手工声明的挂载允许只写部分字段，其余从环境变量补齐；
  // 这样同一份 config.yaml 可以配合 .env 注入凭据，而不必把密钥写进文件。
  for (const m of cfg.storage.mounts) {
    if (m.type === 'oss') {
      m.accessKeyId ||= cfg.oss.accessKeyId
      m.accessKeySecret ||= cfg.oss.accessKeySecret
      m.endpoint ||= cfg.oss.endpoint
      m.bucket ||= cfg.oss.bucket
      m.region ||= cfg.oss.region
      if (!m.prefix) m.prefix = cfg.oss.prefix
      m.domain ||= cfg.oss.domain
    } else if (m.type === 'cos') {
      m.secretId ||= cfg.cos.secretId
      m.secretKey ||= cfg.cos.secretKey
      m.sessionToken ||= cfg.cos.sessionToken
      m.bucket ||= cfg.cos.bucket
      m.region ||= cfg.cos.region
      if (!m.prefix) m.prefix = cfg.cos.prefix
      m.domain ||= cfg.cos.domain
    } else if (m.type === 'kodo') {
      for (const k of ['accessKey', 'secretKey', 'bucket', 'region', 'domain', 'uploadDomain', 'apiDomain']) m[k] ||= cfg.kodo[k]
      if (!m.prefix) m.prefix = cfg.kodo.prefix
      if (m.publicAccess === undefined) m.publicAccess = cfg.kodo.publicAccess
    } else if (m.type === 'uss') {
      for (const k of ['service', 'operator', 'password', 'domain', 'apiDomain']) m[k] ||= cfg.uss[k]
      if (!m.prefix) m.prefix = cfg.uss.prefix
      if (m.publicAccess === undefined) m.publicAccess = cfg.uss.publicAccess
    }
  }
}

/**
 * 解析云存储的实际挂载路径。
 *
 * 根路径 / 永远留给本地存储：云端挂到 / 会让本地 data 目录彻底从网盘里消失
 * （文件还在磁盘上，但用户看不到、也访问不到），这是最容易被误操作踩到的坑。
 * 因此当网页里填了 / 、或填了与本地挂载点重名的路径时，自动顺延到 /oss、/oss-2…，
 * 保证「本地存储」与「阿里云存储」在侧边栏同时存在。
 */
function resolveOssMountPath(requested, mounts) {
  return resolveCloudMountPath(requested, mounts, { type: 'oss', fallback: '/oss' })
}

/**
 * 云存储挂载路径的通用解析，OSS 与 COS 共用。
 *
 * 根路径 / 永远留给本地存储：云端挂到 / 会让本地 data 目录彻底从网盘里消失
 * （文件还在磁盘上，但用户看不到、也访问不到），这是最容易被误操作踩到的坑。
 * 因此当网页里填了 / 、或填了与其他挂载点重名的路径时，自动顺延到 /oss、/oss-2…（COS 对应 /cos），
 * 保证本地存储与各云端后端在侧边栏同时存在。
 */
function resolveCloudMountPath(requested, mounts, { type, fallback }) {
  const taken = new Set(mounts.filter(m => m.type !== type).map(m => m.path))
  const want = String(requested || '').trim() || fallback
  if (want !== '/' && !taken.has(want)) return want
  let candidate = fallback
  let n = 1
  while (taken.has(candidate)) candidate = `${fallback}-${++n}`
  return candidate
}

/**
 * 数据库覆盖层（优先级最高）：网页 > 环境变量 > config.yaml > 内置默认值。
 *
 * - 站点配置：只接受 schema 白名单内的扁平 key，杜绝任意路径注入；引导项不可被覆盖。
 * - 云存储配置：OSS / COS / KODO / USS 各自从 SQLite 读取（旧 runtime.json 已自动迁移），
 *   均按「子路径混合挂载」接入，根 / 始终留给本地存储；生效后由 reloadConfig() 重建适配器。
 *
 * overrides 非空时用于「保存前预演」：不写库，只构造候选配置走完整校验。
 */
function applyDatabase(cfg, overrides = null) {
  cfg.ossFromEnv = { ...cfg.oss }
  cfg.cosFromEnv = { ...cfg.cos }
  cfg.kodoFromEnv = { ...cfg.kodo }
  cfg.ussFromEnv = { ...cfg.uss }
  const dbOverrides = overrides ?? readSettingOverrides()
  for (const [key, value] of Object.entries(dbOverrides)) setConfigValue(cfg, key, value)
  cfg.dbOverrides = { ...dbOverrides }

  cfg.runtime = readOssSettings()
  cfg.runtimeSource = 'none'
  // 防御：config.yaml 里可能手工保留过网页生成的挂载
  cfg.storage.mounts = cfg.storage.mounts.filter(m => m.source !== 'web')

  applyOssRuntime(cfg)
  applyCosRuntime(cfg)
  applyKodoRuntime(cfg)
  applyUssRuntime(cfg)
  return cfg
}

/** 同一虚拟路径只保留一个挂载；只替换同路径的旧挂载，绝不动本地根挂载。 */
function upsertMount(cfg, mount) {
  cfg.storage.mounts = cfg.storage.mounts.filter(m => m.path !== mount.path)
  cfg.storage.mounts.push(mount)
}

/** 阿里云 OSS 的数据库覆盖层（网页配置优先于 env / config.yaml）。 */
function applyOssRuntime(cfg) {
  const rt = cfg.runtime
  if (!rt) return
  const complete = !rt.credentialsBroken && rt.accessKeyId && rt.accessKeySecret && rt.bucket && rt.endpoint
  if (!rt.enabled || !complete) {
    if (rt.enabled && !complete) logger.warn('网页 OSS 配置未生效：凭据或 Bucket/Endpoint 不完整')
    return
  }

  cfg.runtimeSource = 'web'
  cfg.oss = {
    ...cfg.oss,
    accessKeyId: rt.accessKeyId,
    accessKeySecret: rt.accessKeySecret,
    securityToken: rt.securityToken,
    endpoint: rt.endpoint,
    bucket: rt.bucket,
    region: rt.region,
    domain: rt.domain || '',
    secure: rt.secure
  }
  const mount = {
    path: resolveCloudMountPath(rt.mountPath, cfg.storage.mounts, { type: 'oss', fallback: '/oss' }),
    type: 'oss',
    prefix: rt.prefix || '',
    accessKeyId: rt.accessKeyId,
    accessKeySecret: rt.accessKeySecret,
    securityToken: rt.securityToken,
    bucket: rt.bucket,
    endpoint: rt.endpoint,
    region: rt.region,
    domain: rt.domain || '',
    secure: rt.secure,
    source: 'web'
  }
  upsertMount(cfg, mount)
  // 请求的路径与实际挂载不一致时记下来，供设置面板提示「为什么不是 /」
  cfg.ossMountAdjusted = mount.path !== rt.mountPath ? { requested: rt.mountPath, effective: mount.path } : null
}

/** 腾讯云 COS 的数据库覆盖层，规则与 OSS 完全一致，只是必填项换成 SecretId/Region。 */
function applyCosRuntime(cfg) {
  const ct = readCosSettings()
  cfg.cosRuntime = ct
  if (!ct) return
  const complete = !ct.credentialsBroken && ct.secretId && ct.secretKey && ct.bucket && ct.region
  if (!ct.enabled || !complete) {
    if (ct.enabled && !complete) logger.warn('网页 COS 配置未生效：凭据或 Bucket/Region 不完整')
    return
  }

  cfg.cos = {
    ...cfg.cos,
    secretId: ct.secretId,
    secretKey: ct.secretKey,
    sessionToken: ct.sessionToken,
    bucket: ct.bucket,
    region: ct.region,
    prefix: ct.prefix,
    domain: ct.domain || '',
    secure: ct.secure
  }
  const mount = {
    path: resolveCloudMountPath(ct.mountPath, cfg.storage.mounts, { type: 'cos', fallback: '/cos' }),
    type: 'cos',
    prefix: ct.prefix || '',
    secretId: ct.secretId,
    secretKey: ct.secretKey,
    sessionToken: ct.sessionToken,
    bucket: ct.bucket,
    region: ct.region,
    domain: ct.domain || '',
    secure: ct.secure,
    source: 'web'
  }
  upsertMount(cfg, mount)
  cfg.cosMountAdjusted = mount.path !== ct.mountPath ? { requested: ct.mountPath, effective: mount.path } : null
}

/** 七牛云 KODO 的数据库覆盖层：网页配置优先于 env / config.yaml。 */
function applyKodoRuntime(cfg) {
  const kt = readKodoSettings()
  cfg.kodoRuntime = kt
  if (!kt) return
  const complete = !kt.credentialsBroken && kt.accessKey && kt.secretKey && kt.bucket && kt.domain
  if (!kt.enabled || !complete) {
    if (kt.enabled && !complete) logger.warn('网页 KODO 配置未生效：凭据或空间名/下载域名不完整')
    return
  }

  cfg.kodo = {
    ...cfg.kodo,
    accessKey: kt.accessKey,
    secretKey: kt.secretKey,
    bucket: kt.bucket,
    region: kt.region,
    domain: kt.domain,
    uploadDomain: kt.uploadDomain,
    apiDomain: kt.apiDomain,
    publicAccess: kt.publicAccess,
    secure: kt.secure
  }
  const mount = {
    path: resolveCloudMountPath(kt.mountPath, cfg.storage.mounts, { type: 'kodo', fallback: '/kodo' }),
    type: 'kodo',
    prefix: kt.prefix || '',
    accessKey: kt.accessKey,
    secretKey: kt.secretKey,
    bucket: kt.bucket,
    region: kt.region,
    domain: kt.domain,
    uploadDomain: kt.uploadDomain,
    apiDomain: kt.apiDomain,
    publicAccess: kt.publicAccess,
    secure: kt.secure,
    source: 'web'
  }
  upsertMount(cfg, mount)
  cfg.kodoMountAdjusted = mount.path !== kt.mountPath ? { requested: kt.mountPath, effective: mount.path } : null
}

/** 又拍云 USS 的数据库覆盖层：规则与 KODO 一致，只是必填项换成服务名 / 操作员 / 密码。 */
function applyUssRuntime(cfg) {
  const ut = readUssSettings()
  cfg.ussRuntime = ut
  if (!ut) return
  const complete = !ut.credentialsBroken && ut.service && ut.operator && ut.password
  if (!ut.enabled || !complete) {
    if (ut.enabled && !complete) logger.warn('网页 USS 配置未生效：服务名或操作员凭据不完整')
    return
  }

  cfg.uss = {
    ...cfg.uss,
    service: ut.service,
    operator: ut.operator,
    password: ut.password,
    domain: ut.domain,
    apiDomain: ut.apiDomain,
    publicAccess: ut.publicAccess,
    secure: ut.secure
  }
  const mount = {
    path: resolveCloudMountPath(ut.mountPath, cfg.storage.mounts, { type: 'uss', fallback: '/uss' }),
    type: 'uss',
    prefix: ut.prefix || '',
    service: ut.service,
    operator: ut.operator,
    password: ut.password,
    domain: ut.domain,
    apiDomain: ut.apiDomain,
    publicAccess: ut.publicAccess,
    secure: ut.secure,
    source: 'web'
  }
  upsertMount(cfg, mount)
  cfg.ussMountAdjusted = mount.path !== ut.mountPath ? { requested: ut.mountPath, effective: mount.path } : null
}

/**
 * 弱密码与占位密钥识别。
 *
 * 仓库公开后，写死在仓库里的凭据等同于「公开凭据」：旧版 docker-compose 的
 * admin123 / please-change-this-secret 会被扫描器批量命中并直接接管服务。
 * 这里同时覆盖两种情形——完全没配置（走内置默认值）与照抄示例值（配置了占位串），
 * 两者都必须按「不安全」处理，而不是因为「来源于环境变量」就跳过告警。
 */
const WEAK_PASSWORDS = new Set([
  'admin', 'admin123', 'admin888', '123456', '12345678', '123456789',
  'password', 'passw0rd', 'clouddrive', 'root', 'qwerty', 'abc123'
])
const SECRET_PLACEHOLDERS = new Set([
  'please-change-this-secret', 'please-change-this-too',
  'replace-with-a-long-random-secret', 'replace-with-another-long-random-secret',
  'changeme', 'change-me', 'secret'
])
const MIN_SECRET_LENGTH = 16

function isWeakPassword(plain) {
  const p = String(plain || '')
  return p.length < 8 || WEAK_PASSWORDS.has(p.toLowerCase())
}

/** 返回可用密钥；空值、示例占位值、长度不足的一律视为不可用。 */
function usableSecret(raw) {
  const v = String(raw || '').trim()
  if (!v) return null
  if (v.length < MIN_SECRET_LENGTH || SECRET_PLACEHOLDERS.has(v.toLowerCase())) return null
  return v
}

function securityWarn(message, meta) {
  if ((process.env.NODE_ENV || 'production') === 'production') logger.error(message, meta)
  else logger.warn(message, meta)
}

/**
 * 认证密钥与密码哈希在进程生命周期内保持稳定。
 * 配置热重载（含网页保存 OSS 设置）不能重新生成 JWT/SHARE 密钥，否则会让已登录会话、
 * 已签发的文件夹解锁 Cookie 与临时直链全部失效，也会重复打印默认密码警告。
 */
let authStatic = null
function buildAuth() {
  if (!authStatic) {
    const e = process.env
    const saved = readAdminPasswordRecord()
    let username = normalizeUsername(saved?.username || e.ADMIN_USERNAME || 'admin')
    if (!username || username.length > 64 || /[\u0000-\u001f\u007f]/.test(username)) {
      logger.error('ADMIN_USERNAME 配置无效，已回退到默认用户名 admin')
      username = 'admin'
    }
    const plain = e.ADMIN_PASSWORD || 'admin123'
    const envHash = e.ADMIN_PASSWORD_HASH || bcrypt.hashSync(plain, 10)
    const envSource = (e.ADMIN_PASSWORD_HASH || e.ADMIN_PASSWORD) ? 'env' : 'default'
    const passwordIsDefault = saved ? saved.isDefault : !e.ADMIN_PASSWORD_HASH && plain === 'admin123'
    const passwordWeak = saved ? saved.weak : !e.ADMIN_PASSWORD_HASH && isWeakPassword(plain)
    // 初次安装写入账号；旧库只补用户名，保留原有密码哈希。
    if (!saved?.username) {
      writeAdminPasswordRecord({ username, hash: saved?.hash || envHash, version: saved?.version || 0,
        updatedAt: saved?.updatedAt || Date.now(), weak: passwordWeak, isDefault: passwordIsDefault })
    }
    // 网页重置的密码优先于环境变量：用户在后台改过密码后，重启服务依然生效。
    const { jwtSecret, shareSecret } = signingKeys(() => {
      const jwtSecret = usableSecret(e.JWT_SECRET) || crypto.randomBytes(32).toString('hex')
      const share = usableSecret(e.SHARE_SECRET)
      return { jwtSecret, shareSecret: share && share !== jwtSecret ? share : crypto.randomBytes(32).toString('hex') }
    })
    if (!usableSecret(jwtSecret) || !usableSecret(shareSecret) || jwtSecret === shareSecret) {
      throw new Error('数据库中的签名密钥无效，请恢复有效备份')
    }
    if (passwordWeak) {
      securityWarn(
        passwordIsDefault
          ? '安全警告：正在使用内置默认密码 admin123。该密码已随开源仓库公开，任何能访问本服务的人都能登录，请立即在后台「账户安全」中修改。'
          : '安全警告：ADMIN_PASSWORD 属于弱密码或常见口令。开源项目部署常被批量扫描，请立即改为 12 位以上随机密码。',
        { source: envSource }
      )
    }
    authStatic = {
      username,
      passwordHash: saved?.hash || envHash,
      passwordSource: 'database',
      passwordUpdatedAt: saved?.updatedAt || null,
      // 版本持久化在数据库里：即使重启且 JWT_SECRET 固定，旧令牌也仍然失效。
      passwordVersion: saved?.version || 0,
      envPasswordHash: envHash,
      envPasswordSource: envSource,
      passwordWeak,
      passwordIsDefault,
      jwtSecret,
      shareSecret
    }
  }
  return {
    ...authStatic,
    accessTtl: parseDuration(process.env.ACCESS_TOKEN_TTL, 900),
    refreshTtl: parseDuration(process.env.REFRESH_TOKEN_TTL, 43200)
  }
}

/** 把新的密码状态同步到「进程内静态缓存 + 当前生效配置对象」，避免热重载读到旧哈希。 */
function publishAuthChange(patch) {
  authStatic = { ...authStatic, ...patch }
  if (current) current.auth = buildAuth()
  return {
    source: authStatic.passwordSource,
    version: authStatic.passwordVersion,
    updatedAt: authStatic.passwordUpdatedAt
  }
}

/** 网页重置密码：写库 + 立即生效 + 递增版本（调用方需清空旧会话）。 */
export function saveAdminPasswordHash(hash) {
  const version = (authStatic?.passwordVersion || 0) + 1
  const updatedAt = Date.now()
  writeAdminPasswordRecord({ username: authStatic.username, hash, version, updatedAt })
  return publishAuthChange({
    passwordHash: hash, passwordSource: 'database', passwordUpdatedAt: updatedAt, passwordVersion: version,
    passwordWeak: false, passwordIsDefault: false
  })
}

/** 取消网页覆盖，回到 ADMIN_PASSWORD / ADMIN_PASSWORD_HASH / 默认值。 */
export function clearAdminPasswordHash() {
  const version = (authStatic?.passwordVersion || 0) + 1
  const source = authStatic.envPasswordSource
  const envPlain = process.env.ADMIN_PASSWORD || 'admin123'
  const hasEnvHash = !!process.env.ADMIN_PASSWORD_HASH
  writeAdminPasswordRecord({ username: authStatic.username, hash: authStatic.envPasswordHash, version,
    updatedAt: Date.now(), weak: !hasEnvHash && isWeakPassword(envPlain), isDefault: !hasEnvHash && envPlain === 'admin123' })
  return publishAuthChange({
    passwordHash: authStatic.envPasswordHash,
    passwordSource: source,
    passwordUpdatedAt: null,
    passwordVersion: version,
    // 回退后重新按环境变量判定强度，避免面板继续显示「已自定义」
    passwordWeak: !hasEnvHash && isWeakPassword(envPlain),
    passwordIsDefault: !hasEnvHash && envPlain === 'admin123'
  })
}

/** 面向设置面板的只读信息，绝不包含任何哈希。 */
export function adminPasswordInfo() {
  const a = buildAuth()
  return {
    username: a.username,
    source: a.passwordSource,
    envSource: a.envPasswordSource,
    updatedAt: a.passwordUpdatedAt,
    version: a.passwordVersion,
    weak: !!a.passwordWeak,
    isDefault: !!a.passwordIsDefault
  }
}

/** PRD 风格的 snake_case 键（config.yaml）与内部 camelCase 键双向兼容 */
const KEY_ALIASES = {
  server: { base_url: 'baseUrl', cors_origins: 'corsOrigins', trust_proxy: 'trustProxy' },
  storage: { follow_symlinks: 'followSymlinks', list_cache_ttl: 'listCacheTtl' },
  upload: { max_concurrent: 'maxConcurrent', max_file_size: 'maxFileSize', chunk_size: 'chunkSize', conflict_strategy: 'conflictStrategy' },
  gallery: { thumbnail_size: 'thumbnailSize', show_filename: 'showFilename' },
  preview: {
    text_max_size: 'textMaxSize', thumbnail_size: 'thumbnailSize',
    only_office_enabled: 'onlyOfficeEnabled',
    office_engine: 'officeEngine',
    only_office_url: 'onlyOfficeUrl',
    kk_file_view_url: 'kkFileViewUrl',
    only_office_public_url: 'onlyOfficePublicUrl',
    only_office_allow_public: 'onlyOfficeAllowPublic'
    // 故意不映射 only_office_jwt_secret：该密钥只允许从 ONLYOFFICE_JWT_SECRET 环境变量注入，
    // 避免有人把明文密钥写进随公开仓库分发的 config.yaml。
  },
  security: {
    hidden_patterns: 'hiddenPatterns',
    allow_direct_link_hidden: 'allowDirectLinkHidden',
    allow_direct_link_encrypted: 'allowDirectLinkEncrypted',
    allow_private_endpoints: 'allowPrivateEndpoints',
    require_auth_direct_link: 'requireAuthDirectLink',
    rate_limit_enabled: 'rateLimitEnabled',
    rate_limit_window_ms: 'rateLimitWindowMs',
    rate_limit_max: 'rateLimitMax',
    direct_link_rate_max: 'directLinkRateMax',
    ticket_rate_max: 'ticketRateMax',
    allow_delete_non_empty_dir: 'allowDeleteNonEmptyDir',
    captcha_enabled: 'captchaEnabled',
    captcha_after_failures: 'captchaAfterFailures'
  },
  share: { temp_link_ttl: 'tempLinkTtl', qr_size: 'qrSize' }
}

function normalizeKeys(cfg) {
  for (const [section, aliases] of Object.entries(KEY_ALIASES)) {
    const target = cfg[section] || (cfg[section] = {})
    for (const [snake, camel] of Object.entries(aliases)) {
      if (target[snake] !== undefined) {
        target[camel] = target[snake]
        delete target[snake]
      }
    }
  }
  return cfg
}

function normalize(cfg) {
  normalizeKeys(cfg)
  cfg.upload.maxFileSizeBytes = parseSize(cfg.upload.maxFileSize)
  cfg.upload.chunkSizeBytes = parseSize(cfg.upload.chunkSize)
  cfg.preview.textMaxSizeBytes = parseSize(cfg.preview.textMaxSize)
  cfg.share.tempLinkTtlSeconds = parseDuration(cfg.share.tempLinkTtl, 86400)
  cfg.security.hiddenRegexes = (cfg.security.hiddenPatterns || [])
    .map(p => {
      try { return new RegExp(p, 'i') } catch { logger.warn('忽略无效的隐藏规则', { pattern: p }); return null }
    })
    .filter(Boolean)
  cfg.gallery.columns = String(cfg.gallery.columns ?? 'auto')
  return cfg
}

function validate(cfg) {
  const problems = []
  if (!Number.isInteger(cfg.server.port) || cfg.server.port < 1 || cfg.server.port > 65535) problems.push('PORT 必须是 1-65535 的整数')
  if (!Array.isArray(cfg.storage.mounts) || cfg.storage.mounts.length === 0) problems.push('storage.mounts 至少需要配置一个挂载点')
  for (const m of cfg.storage.mounts) {
    if (!m.path || !String(m.path).startsWith('/')) problems.push(`挂载点 path 必须以 / 开头: ${m.path}`)
    if (!['local', 'oss', 'cos', 'kodo', 'uss'].includes(m.type)) problems.push(`未知存储类型: ${m.type}`)
  }
  if (!['rename', 'overwrite', 'skip'].includes(cfg.upload.conflictStrategy)) problems.push('upload.conflict_strategy 只能是 rename/overwrite/skip')
  if (cfg.upload.maxFileSizeBytes <= 0) problems.push('upload.max_file_size 无效')
  if (cfg.upload.chunkSizeBytes <= 0) problems.push('upload.chunk_size 无效')
  if (cfg.upload.maxConcurrent < 1) problems.push('upload.max_concurrent 必须 >= 1')
  // 路径与写权限检查
  const rootAbs = path.isAbsolute(cfg.dataRoot) ? cfg.dataRoot : path.resolve(PROJECT_ROOT, cfg.dataRoot)
  try {
    fs.mkdirSync(rootAbs, { recursive: true })
    fs.accessSync(rootAbs, fs.constants.R_OK | fs.constants.W_OK)
  } catch (err) {
    problems.push(`数据根目录不可读写 (${rootAbs}): ${err.message}`)
  }
  const metaAbs = path.isAbsolute(cfg.metaPath) ? cfg.metaPath : path.resolve(PROJECT_ROOT, cfg.metaPath)
  try { fs.mkdirSync(path.dirname(metaAbs), { recursive: true }) } catch (err) { problems.push(`元数据目录不可写: ${err.message}`) }
  const uploadsAbs = path.join(PROJECT_ROOT, '.uploads')
  try { fs.mkdirSync(uploadsAbs, { recursive: true }) } catch (err) { problems.push(`上传临时目录不可写: ${err.message}`) }
  if (problems.length) throw new Error('配置校验失败：\n  - ' + problems.join('\n  - '))
  cfg.abs = { dataRoot: rootAbs, metaPath: metaAbs, uploads: uploadsAbs, public: path.join(PROJECT_ROOT, 'public'), projectRoot: PROJECT_ROOT }
}

function assemble(overrides = null) {
  const fileCfg = readYamlFile()
  // 深拷贝默认值：热重载时 applyEnv / normalizeKeys 不能污染内置默认对象
  let cfg = deepMerge(structuredClone(DEFAULTS), fileCfg)
  cfg.dataRoot = process.env.DATA_ROOT || './data'
  cfg.metaPath = process.env.METADATA_PATH || './config/metadata.json'
  cfg.configPath = configPath()
  cfg.nodeEnv = process.env.NODE_ENV || 'production'
  applyEnv(cfg)
  // 必须先归一化 config.yaml 的 snake_case 键：normalizeKeys 会把 snake 值写回 camel 键，
  // 若放在数据库覆盖之后执行，会静默覆盖掉网页保存的值。该函数幂等，normalize() 里再调一次无副作用。
  normalizeKeys(cfg)
  applyDatabase(cfg, overrides)
  cfg.auth = buildAuth()
  normalize(cfg)
  validate(cfg)
  cfg.db = dbInfo()
  return cfg
}

let current = null
let revision = 0
const listeners = new Set()

export function getConfig() { return current }
export function getRevision() { return revision }
export function onConfigChange(fn) { listeners.add(fn); return () => listeners.delete(fn) }

export function initConfig() {
  loadDotEnv()
  process.env.NODE_ENV ||= 'production'
  // 先打开数据库并迁移旧版 JSON，assemble() 才能读到网页配置覆盖
  initDatabase()
  current = assemble()
  if (!Object.hasOwn(current.dbOverrides, 'server.trustProxy')) {
    writeSettingOverrides({ 'server.trustProxy': current.server.trustProxy })
    current.dbOverrides['server.trustProxy'] = current.server.trustProxy
  }
  revision = 1
  current.revision = revision
  logger.info('配置加载完成', {
    port: current.server.port,
    mounts: current.storage.mounts.map(m => `${m.path}->${m.type}`),
    dataRoot: current.abs.dataRoot,
    db: current.db?.file
  })
  return current
}

/**
 * 保存前预演：用「现有 DB 覆盖 + 待保存补丁」构造一份完整配置并跑完整校验，
 * 通过后才允许写库。避免网页保存一个会让服务无法启动的配置（如分块大小 0）。
 */
export function previewConfig(patch = {}) {
  const merged = { ...readSettingOverrides() }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || value === null || value === '__reset__') delete merged[key]
    else merged[key] = value
  }
  return assemble(merged)
}

/** 每项配置的当前来源，供网页设置面板显示徽标。 */
export function configSources() {
  const yaml = readYamlFile()
  const dbKeys = new Set(Object.keys(readSettingOverrides()))
  const reverse = {}
  for (const [section, aliases] of Object.entries(KEY_ALIASES)) {
    reverse[section] = Object.fromEntries(Object.entries(aliases).map(([snake, camel]) => [camel, snake]))
  }
  const out = {}
  for (const item of CONFIG_ITEMS) {
    const [section, field] = item.key.split('.')
    let source = 'default'
    const sectionCfg = yaml?.[section]
    if (sectionCfg && (sectionCfg[field] !== undefined || sectionCfg[reverse[section]?.[field]] !== undefined)) source = 'file'
    const envVar = item.env || null
    if (envVar && process.env[envVar] !== undefined && process.env[envVar] !== '') source = 'env'
    if (dbKeys.has(item.key)) source = 'database'
    out[item.key] = { source, envVar }
  }
  return out
}

export { closeDatabase }

/**
 * 配置热重载：config.yaml 变更或网页保存 OSS 配置时调用。
 * 返回 Promise，等待所有订阅者（存储适配器重建、SSE 广播）完成后才算真正生效。
 */
export async function reloadConfig({ restored = false } = {}) {
  const previousAuth = authStatic
  if (restored) authStatic = null
  try {
    const next = assemble()
    const prev = current
    next.revision = ++revision
    current = next
    current.revision = revision
    logger.info('配置已热重载', { revision, mounts: next.storage.mounts.map(m => `${m.path}->${m.type}`) })
    for (const fn of [...listeners]) {
      try { await fn(current, prev) } catch (err) { logger.error('配置变更订阅者执行失败', { error: err.message }) }
    }
    return current
  } catch (err) {
    logger.error('配置重载失败，继续沿用上一版配置', { error: err.message })
    if (restored) {
      authStatic = previousAuth
      throw err
    }
    return current
  }
}

let watchTimer = null
export function startConfigWatcher() {
  const p = configPath()
  if (!fs.existsSync(p)) return () => {}
  try {
    const watcher = fs.watch(p, () => {
      clearTimeout(watchTimer)
      watchTimer = setTimeout(() => reloadConfig(), 250)
    })
    watcher.on('error', err => logger.warn('配置文件监听失败', { error: err.message }))
    return () => { clearTimeout(watchTimer); watcher.close() }
  } catch (err) {
    logger.warn('无法监听配置文件热重载', { error: err.message })
    return () => {}
  }
}
