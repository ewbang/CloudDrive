/**
 * 云存储「CDN 直链下载」的公共拼装规则。
 *
 * 与 presignedUrl 的区别：这里给的是**不经过本站服务器**的明文对象地址，
 * 浏览器 / 下载器直连对象存储或 CDN，不占服务器带宽、也不受本站登录策略约束。
 * 只有存储空间允许匿名读取时才能直接用；私有空间由 DownloadLinksService 探测后
 * 回退到带签名的预签名地址（见 downloadLinks.service.js 的 cdn()）。
 *
 * 域名优先级（用户明确要求）：配置了自定义域名就用它，否则退回厂商默认 CDN 域名。
 * 对象 key 必须逐段编码，中文 / 空格 / # ? 等字符不能破坏 URL 结构。
 */

export function hostOnly(value) {
  return String(value ?? '').trim().toLowerCase()
    .replace(/^https?:\/\//i, '')
    .split(/[/?#]/)[0]
    .replace(/\/+$/, '')
}

export function encodeObjectKey(key) {
  return String(key ?? '').replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/')
}

/** 厂商自带域名（含七牛测试域名、又拍默认域名）不算「自定义域名」。 */
const PROVIDER_DEFAULT_DOMAINS = [
  /(^|\.)aliyuncs\.com$/i,
  /(^|\.)aliyun-inc\.com$/i,
  /(^|\.)myqcloud\.com$/i,
  /(^|\.)qcloud\.com$/i,
  /(^|\.)clouddn\.com$/i,
  /(^|\.)qiniucdn\.com$/i,
  /(^|\.)qnssl\.com$/i,
  /(^|\.)qiniuapi\.com$/i,
  /(^|\.)upaiyun\.com$/i,
  /(^|\.)upyun\.com$/i
]

export function isProviderDefaultDomain(host) {
  return PROVIDER_DEFAULT_DOMAINS.some(re => re.test(hostOnly(host)))
}

export const PROVIDER_NAMES = {
  oss: '阿里云 OSS', cos: '腾讯云 COS', kodo: '七牛云 KODO', uss: '又拍云 USS'
}

/**
 * @param {{host:string, secure?:boolean, key:string, provider:string}} input
 * @returns {{url:string, domain:string, customDomain:boolean, provider:string, providerName:string}|null}
 */
export function buildCdnTarget({ host, secure = true, key, provider }) {
  const domain = hostOnly(host)
  if (!domain) return null
  return {
    url: `${secure === false ? 'http' : 'https'}://${domain}/${encodeObjectKey(key)}`,
    domain,
    customDomain: !isProviderDefaultDomain(domain),
    provider,
    providerName: PROVIDER_NAMES[provider] || provider
  }
}
