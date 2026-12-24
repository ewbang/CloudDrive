/**
 * 腾讯云 COS 配置的字段形态与脱敏视图。
 *
 * 抽成独立模块的原因：db.js（读写 SQLite）与 cosSettings.service.js（校验、探测、热重载）
 * 都需要同一套字段约定，放在任一文件里都会形成反向依赖。
 */

import { normalizeDomain } from './customDomain.js'
import { normalizeRootPath } from '../utils/virtualPath.js'

/** 可明文落库的字段（不含任何密钥）。 */
export const COS_PUBLIC_FIELDS = ['enabled', 'mountPath', 'prefix', 'bucket', 'region', 'domain', 'secure']

/** 必须加密存储的字段：SecretId 虽不是密文，但与 SecretKey 组合即等同于账号密码。 */
export const COS_SECRET_FIELDS = ['secretId', 'secretKey', 'sessionToken']

const str = v => String(v ?? '').trim()

/** 统一字段形态；业务校验交给 CosSettingsService，这里只做形态归一。 */
export function normalizeCosSettings(input = {}) {
  const out = {
    enabled: input.enabled !== false && input.enabled !== 'false',
    mountPath: (str(input.mountPath) || '/cos').replace(/\/+$/, '') || '/',
    prefix: normalizeRootPath(input.prefix),
    bucket: str(input.bucket),
    region: str(input.region),
    domain: normalizeDomain(input.domain),
    secure: input.secure !== false && input.secure !== 'false'
  }
  for (const k of COS_SECRET_FIELDS) out[k] = str(input[k])
  if (!out.mountPath.startsWith('/')) out.mountPath = '/' + out.mountPath
  return out
}

/** 掩码：SecretId 保留头尾，SecretKey / 临时密钥只回传「是否已保存」。 */
export function maskCosView(settings) {
  if (!settings) return null
  const view = {}
  for (const k of COS_PUBLIC_FIELDS) view[k] = settings[k]
  const id = str(settings.secretId)
  view.secretId = !id ? '' : id.length <= 8 ? id.slice(0, 2) + '****' : `${id.slice(0, 4)}****${id.slice(-4)}`
  view.hasSecretKey = !!settings.secretKey
  view.hasSessionToken = !!settings.sessionToken
  view.credentialsBroken = !!settings.credentialsBroken
  view.updatedAt = settings.updatedAt || null
  return view
}
