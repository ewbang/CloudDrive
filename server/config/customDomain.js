/**
 * 云存储自定义域名的归一与校验，OSS / COS / KODO / USS 共用。
 *
 * 只接受「主机名[:端口]」，不接受协议、路径、查询串：
 * - COS SDK 的 options.Domain 会自己按 Protocol 补协议，带协议进去反而会让 getUrl 提前返回；
 * - ali-oss 的 endpoint 由 setEndpoint() 解析，纯主机名同样会自动补 https://。
 *
 * 用户填的是绑定了存储桶的 CNAME（自定义源站域名 / CDN 域名），
 * 请求与预签名直链都会改用这个 hostname，因此必须严格限制字符集，
 * 避免把带认证信息的 URL 或任意路径注入到签名 host 里。
 */

export function normalizeDomain(value) {
  let s = String(value ?? '').trim().toLowerCase()
  if (!s) return ''
  s = s.replace(/^https?:\/\//i, '')
  s = s.split(/[/?#]/)[0]
  return s
}

/** 返回可展示给用户的错误文案，合法（含空值）时返回空串。 */
export function domainError(value) {
  const s = normalizeDomain(value)
  if (!s) return ''
  if (s.length > 253) return '自定义域名过长（最多 253 字符）'
  if (s.includes('..') || s.includes('@') || /\s/.test(s)) return '自定义域名格式不正确'
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/.test(s)) {
    return '自定义域名只填主机名，如 cdn.example.com（不要带 http:// 或路径）'
  }
  const port = /:(\d+)$/.exec(s)?.[1]
  if (port && Number(port) > 65535) return '自定义域名端口号不合法'
  return ''
}
