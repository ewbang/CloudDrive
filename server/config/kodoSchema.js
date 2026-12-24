/**
 * 七牛云 KODO 配置的字段形态与脱敏视图。
 *
 * 与 cosSchema.js 的分工一致：db.js（SQLite 读写）与 kodoSettings.service.js
 * （校验、探测、热重载）共用同一套字段约定，避免任一侧反向依赖另一侧。
 *
 * KODO 的下载域名（domain）必填：私有空间直链需要它才能签发下载凭证，
 * 公开空间也用它拼公开 URL。上传域名 / 管理 API 域名可选，留空时按 region 走官方默认。
 */

import { normalizeDomain } from './customDomain.js'
import { normalizeRootPath } from '../utils/virtualPath.js'

/** 可明文落库的字段（不含任何密钥）。 */
export const KODO_PUBLIC_FIELDS = [
  'enabled', 'mountPath', 'prefix', 'bucket', 'region', 'domain',
  'uploadDomain', 'apiDomain', 'publicAccess', 'secure'
]

/** 必须加密存储的字段：AccessKey 与 SecretKey 组合等同于账号主密钥。 */
export const KODO_SECRET_FIELDS = ['accessKey', 'secretKey']

const str = v => String(v ?? '').trim()
const bool = (v, fallback = true) => v === undefined || v === null || v === ''
  ? fallback
  : v !== false && v !== 'false' && v !== 0 && v !== '0'

/** 统一字段形态；业务校验交给 KodoSettingsService，这里只做形态归一。 */
export function normalizeKodoSettings(input = {}) {
  const out = {
    enabled: bool(input.enabled, false),
    mountPath: (str(input.mountPath) || '/kodo').replace(/\/+$/, '') || '/',
    prefix: normalizeRootPath(input.prefix),
    bucket: str(input.bucket),
    region: str(input.region).toLowerCase(),
    domain: normalizeDomain(input.domain),
    uploadDomain: normalizeDomain(input.uploadDomain),
    apiDomain: normalizeDomain(input.apiDomain),
    publicAccess: bool(input.publicAccess, false) === true,
    secure: bool(input.secure, true)
  }
  for (const k of KODO_SECRET_FIELDS) out[k] = str(input[k])
  if (!out.mountPath.startsWith('/')) out.mountPath = '/' + out.mountPath
  return out
}

/** 掩码：AccessKey 保留头尾，SecretKey 只回传「是否已保存」。 */
export function maskKodoView(settings) {
  if (!settings) return null
  const view = {}
  for (const k of KODO_PUBLIC_FIELDS) view[k] = settings[k]
  const ak = str(settings.accessKey)
  view.accessKey = !ak ? '' : ak.length <= 8 ? ak.slice(0, 2) + '****' : `${ak.slice(0, 4)}****${ak.slice(-4)}`
  view.hasSecretKey = !!settings.secretKey
  view.credentialsBroken = !!settings.credentialsBroken
  view.updatedAt = settings.updatedAt || null
  return view
}
