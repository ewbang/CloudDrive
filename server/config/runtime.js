import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { logger } from '../core/logger.js'
import { normalizeDomain } from './customDomain.js'
import { normalizeRootPath } from '../utils/virtualPath.js'

/**
 * 网页端运行时配置（当前用于阿里云 OSS）。
 *
 * 设计要点：
 * - 与 config.yaml / .env 解耦：网页配置单独落盘到 config/runtime.json，重启后仍然生效。
 * - 优先级：网页配置 > 环境变量 > config.yaml；移除网页配置即可回退。
 * - 凭据不明文落盘：AccessKey / STS Token 用 AES-256-GCM 加密，密钥保存在同目录的
 *   .settings.key（0600），也可用 SETTINGS_ENCRYPTION_KEY 环境变量注入。
 * - 原子写入，避免保存过程中服务重启读到半截文件。
 */

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

const SECRET_FIELDS = ['accessKeyId', 'accessKeySecret', 'securityToken']
const PUBLIC_FIELDS = ['enabled', 'mountPath', 'prefix', 'endpoint', 'region', 'bucket', 'domain', 'secure']

export function runtimeFilePath() {
  const p = process.env.RUNTIME_SETTINGS_PATH || './config/runtime.json'
  return path.isAbsolute(p) ? p : path.resolve(PROJECT_ROOT, p)
}

function keyFilePath() {
  return path.join(path.dirname(runtimeFilePath()), '.settings.key')
}

/** 32 字节密钥：优先用环境变量派生，否则使用本地生成的密钥文件。 */
function encryptionKey() {
  const fromEnv = process.env.SETTINGS_ENCRYPTION_KEY
  if (fromEnv) return crypto.createHash('sha256').update(String(fromEnv)).digest()
  const p = keyFilePath()
  try {
    if (fs.existsSync(p)) {
      const buf = fs.readFileSync(p)
      if (buf.length >= 32) return buf.subarray(0, 32)
    }
    const key = crypto.randomBytes(32)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, key, { mode: 0o600 })
    try { fs.chmodSync(p, 0o600) } catch { /* Windows 不支持 POSIX mode，忽略 */ }
    return key
  } catch (err) {
    throw new Error(`无法创建配置加密密钥 (${p}): ${err.message}`)
  }
}

/** 导出给 SQLite 存储层复用：保证 DB 中的凭据与旧 runtime.json 使用同一把密钥。 */
export function seal(plain) {
  return sealWith(encryptionKey(), plain)
}

export function unseal(block) {
  return unsealWith(encryptionKey(), block)
}

/** 指定密钥的封包/解包：备份换机时用源密钥解开、再用目标机器密钥重新密封。 */
export function sealWith(key, plain) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(JSON.stringify(plain), 'utf8'), cipher.final()])
  return {
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64')
  }
}

export function unsealWith(key, block) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(block.iv, 'base64'))
  decipher.setAuthTag(Buffer.from(block.tag, 'base64'))
  const out = Buffer.concat([decipher.update(Buffer.from(block.data, 'base64')), decipher.final()])
  return JSON.parse(out.toString('utf8'))
}

/** 当前密钥材料（32 字节）与来源，供整库备份带走，换机后才能解开云存储凭据。 */
export function settingsKeyMaterial() {
  return {
    source: process.env.SETTINGS_ENCRYPTION_KEY ? 'env' : 'file',
    material: Buffer.from(encryptionKey())
  }
}

const str = v => String(v ?? '').trim()

/** 官方地域域名自带 Region（含 -internal 内网域名），自动对齐避免 Endpoint/Region 不一致。 */
function inferRegion(endpoint) {
  const m = /^(oss-[a-z0-9-]+?)(?:-internal)?\.aliyuncs\.com$/i.exec(endpoint)
  return m ? m[1] : ''
}

/** 统一字段形态；不在这里做业务校验，校验交给 OssSettingsService。 */
export function normalizeSettings(input = {}) {
  const endpoint = str(input.endpoint).replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  let region = str(input.region)
  const inferred = inferRegion(endpoint)
  if (inferred && (!region || /^oss-/i.test(region))) region = inferred
  const out = {
    enabled: input.enabled !== false && input.enabled !== 'false',
    mountPath: (str(input.mountPath) || '/oss').replace(/\/+$/, '') || '/',
    prefix: normalizeRootPath(input.prefix),
    endpoint,
    region,
    bucket: str(input.bucket),
    // 自定义域名独立于 endpoint：填了就走 CNAME，留空则回退到官方 endpoint
    domain: normalizeDomain(input.domain),
    secure: input.secure !== false && input.secure !== 'false'
  }
  for (const k of SECRET_FIELDS) out[k] = str(input[k])
  if (!out.mountPath.startsWith('/')) out.mountPath = '/' + out.mountPath
  return out
}

/** 返回含明文凭据的配置对象；文件不存在返回 null。仅供服务端内部使用。 */
export function readRuntimeSettings() {
  const p = runtimeFilePath()
  if (!fs.existsSync(p)) return null
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch (err) {
    logger.error('网页配置文件解析失败，已忽略该配置', { error: err.message })
    return null
  }
  const publicPart = normalizeSettings(raw?.oss || {})
  let secrets = {}
  let credentialsBroken = false
  if (raw?.oss?.sealed) {
    try { secrets = unseal(raw.oss.sealed) }
    catch (err) {
      credentialsBroken = true
      logger.error('网页配置中的凭据无法解密（加密密钥可能已更换），请重新填写 AccessKey', { error: err.message })
    }
  }
  for (const k of SECRET_FIELDS) publicPart[k] = str(secrets[k])
  publicPart.credentialsBroken = credentialsBroken
  publicPart.updatedAt = raw?.updatedAt || null
  return publicPart
}

/** 原子写入：非敏感字段可读，敏感字段以密文保存。 */
export function writeRuntimeSettings(settings) {
  const s = normalizeSettings(settings)
  const secrets = {}
  for (const k of SECRET_FIELDS) secrets[k] = s[k]
  const publicPart = {}
  for (const k of PUBLIC_FIELDS) publicPart[k] = s[k]
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    oss: { ...publicPart, sealed: seal(secrets) }
  }
  const p = runtimeFilePath()
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const tmp = `${p}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 })
    try { fs.chmodSync(tmp, 0o600) } catch { /* Windows */ }
    try { fs.renameSync(tmp, p) }
    catch {
      fs.rmSync(p, { force: true })
      fs.renameSync(tmp, p)
    }
  } finally {
    fs.rmSync(tmp, { force: true })
  }
  return { ...s, updatedAt: payload.updatedAt }
}

export function deleteRuntimeSettings() {
  const p = runtimeFilePath()
  if (!fs.existsSync(p)) return false
  fs.rmSync(p, { force: true })
  logger.info('网页 OSS 配置已移除，回退到环境变量 / config.yaml')
  return true
}

/** 掩码：AK ID 保留头尾，密钥一律不回传。 */
export function maskValue(value) {
  const s = str(value)
  if (!s) return ''
  if (s.length <= 8) return s.slice(0, 2) + '****'
  return `${s.slice(0, 4)}****${s.slice(-4)}`
}

/** 面向浏览器的安全视图。 */
export function publicSettingsView(settings) {
  if (!settings) return null
  const view = {}
  for (const k of PUBLIC_FIELDS) view[k] = settings[k]
  view.accessKeyId = maskValue(settings.accessKeyId)
  view.hasAccessKeySecret = !!settings.accessKeySecret
  view.hasSecurityToken = !!settings.securityToken
  view.credentialsBroken = !!settings.credentialsBroken
  view.updatedAt = settings.updatedAt || null
  return view
}
