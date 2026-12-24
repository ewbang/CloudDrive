/**
 * 登录地点解析。
 *
 * 原则：
 * 1) 内网地址不发任何外部请求——自托管网盘绝大多数访问来自局域网，
 *    能直接判定的就本地判定（本机 / 局域网），又快又不泄露信息。
 * 2) 公网地址才查询归属地，且结果缓存 12 小时，避免同一 IP 反复请求第三方。
 * 3) 查询失败一律返回空串，前端显示「未知」；绝不因为查不到而阻塞或拖慢登录。
 * 4) 默认走 ip-api.com 的免费接口（无需 Key、支持中文、支持 IPv6）；
 *    不想要外部请求时把 security.ipGeoLookup 关掉，或设置环境变量 IP_GEO=0。
 */

const CACHE_TTL = 12 * 3600_000
const CACHE_LIMIT = 500
const cache = new Map() // ip -> { location, at }
const inflight = new Map() // ip -> Promise<string>

const API_BASE = process.env.IP_GEO_API || 'http://ip-api.com/json/'

/** 私有/保留地址：IPv4 与 IPv6 都覆盖，避免对它们发起无意义的外部查询。 */
export function isPrivateIp(ip) {
  const s = String(ip || '')
  if (!s || s === 'unknown') return true
  if (s === '127.0.0.1' || s === 'localhost') return true
  if (/^10\./.test(s)) return true
  if (/^192\.168\./.test(s)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(s)) return true
  if (/^169\.254\./.test(s)) return true
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(s)) return true // CGNAT
  if (/^0\./.test(s)) return true
  if (/^22[4-9]\.|^23\d\.|^24\d\.|^25[0-5]\./.test(s)) return true // 组播/保留
  if (s === '::1' || s === '::') return true
  if (/^f[cd][0-9a-f]{2}:/i.test(s)) return true // fc00::/7 唯一本地地址
  if (/^fe80:/i.test(s)) return true // 链路本地
  if (/^::ffff:/i.test(s)) return true // IPv4-mapped 未归一化时按内网处理（保守）
  return false
}

/** 不查库就能给出的结论；公网地址返回空串表示「需要查询」。 */
export function localLabel(ip) {
  const s = String(ip || '')
  if (!s || s === 'unknown') return '未知'
  if (s === '127.0.0.1') return '本机'
  return isPrivateIp(s) ? '局域网' : ''
}

function cacheGet(ip) {
  const hit = cache.get(ip)
  if (!hit) return null
  if (Date.now() - hit.at > CACHE_TTL) { cache.delete(ip); return null }
  return hit.location
}

function cacheSet(ip, location) {
  if (cache.size >= CACHE_LIMIT) {
    // 简单的 FIFO 淘汰：登录日志场景基数很小，不需要 LRU
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(ip, { location, at: Date.now() })
}

/**
 * 只保留「国家 · 省 · 市」三级地名。运营商（ISP）名字在免费接口里只有英文，
 * 拼进表格既长又难读，对「谁从哪里登录」这个判断没有额外价值，因此不展示。
 */
function format(data) {
  if (!data || data.status === 'fail') return ''
  const parts = []
  if (data.country) parts.push(data.country)
  if (data.regionName && data.regionName !== data.country) parts.push(data.regionName)
  if (data.city && data.city !== data.regionName && data.city !== data.country) parts.push(data.city)
  return parts.join(' · ')
}

async function requestGeo(ip, timeoutMs) {
  const url = `${API_BASE}${encodeURIComponent(ip)}?lang=zh-CN&fields=status,country,regionName,city,isp`
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: 'application/json', 'User-Agent': 'CloudDrive/1.0 (+login-log)' }
  })
  if (!res.ok) return ''
  return format(await res.json())
}

/**
 * @returns {Promise<string>} 归属地文本；内网返回「本机 / 局域网」，查不到返回空串。
 * 同一 IP 并发查询会合并成一次请求。
 */
export async function lookupLocation(ip, { enabled = true, timeoutMs = 2500 } = {}) {
  const s = String(ip || '')
  const local = localLabel(s)
  if (local) return local
  if (!enabled) return ''
  const cached = cacheGet(s)
  if (cached !== null) return cached
  if (inflight.has(s)) return inflight.get(s)
  const task = requestGeo(s, timeoutMs)
    .catch(() => '')
    .then(loc => {
      // 空结果也缓存，避免无法解析的地址（如部分 IPv6）反复重试
      cacheSet(s, loc)
      inflight.delete(s)
      return loc
    })
  inflight.set(s, task)
  return task
}

export function clearGeoCache() { cache.clear(); inflight.clear() }
