/**
 * 又拍云 USS 配置的字段形态与脱敏视图。
 *
 * USS 的「操作员名 + 操作员密码」组合等价于账号凭据：密码用于派生签名密钥，
 * 因此两者都放进 secrets 表加密存储，网页只回传掩码和「是否已保存」。
 * domain 可选（公开空间可留空走 API 代理下载），apiDomain 可选（默认 v0.api.upyun.com）。
 */

import { normalizeDomain } from './customDomain.js'
import { normalizeRootPath } from '../utils/virtualPath.js'

/** 可明文落库的字段（不含任何密钥）。 */
export const USS_PUBLIC_FIELDS = [
  'enabled', 'mountPath', 'prefix', 'service', 'domain',
  'apiDomain', 'publicAccess', 'secure'
]

/** 必须加密存储的字段。 */
export const USS_SECRET_FIELDS = ['operator', 'password']

const str = v => String(v ?? '').trim()
const bool = (v, fallback = true) => v === undefined || v === null || v === ''
  ? fallback
  : v !== false && v !== 'false' && v !== 0 && v !== '0'

/** 统一字段形态；业务校验交给 UssSettingsService，这里只做形态归一。 */
export function normalizeUssSettings(input = {}) {
  const out = {
    enabled: bool(input.enabled, false),
    mountPath: (str(input.mountPath) || '/uss').replace(/\/+$/, '') || '/',
    prefix: normalizeRootPath(input.prefix),
    service: str(input.service).replace(/^\/+|\/+$/g, ''),
    domain: normalizeDomain(input.domain),
    apiDomain: normalizeDomain(input.apiDomain),
    publicAccess: bool(input.publicAccess, false) === true,
    secure: bool(input.secure, true)
  }
  for (const k of USS_SECRET_FIELDS) out[k] = str(input[k])
  if (!out.mountPath.startsWith('/')) out.mountPath = '/' + out.mountPath
  return out
}

/** 掩码：操作员名保留头尾，密码只回传「是否已保存」。 */
export function maskUssView(settings) {
  if (!settings) return null
  const view = {}
  for (const k of USS_PUBLIC_FIELDS) view[k] = settings[k]
  const op = str(settings.operator)
  view.operator = !op ? '' : op.length <= 6 ? op.slice(0, 1) + '****' : `${op.slice(0, 2)}****${op.slice(-2)}`
  view.hasPassword = !!settings.password
  view.credentialsBroken = !!settings.credentialsBroken
  view.updatedAt = settings.updatedAt || null
  return view
}
