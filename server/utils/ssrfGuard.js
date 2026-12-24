/**
 * 管理端 URL 的 SSRF 防线。
 *
 * 云存储 endpoint 与 Document Server 地址由管理员填写，随后由服务器发起请求。
 * 如果攻击者（利用 XSS 或拿到管理会话）把它改成 169.254.169.254、127.0.0.1
 * 或内网服务，服务器就会变成内网探测与云凭据窃取的跳板，错误信息还会回显结果。
 *
 * 策略：
 *   1. 只接受不带用户名密码的 http(s) URL；
 *   2. 引号/空白/控制字符一律拒绝，避免绕过解析器；
 *   3. 解析域名得到的所有 A/AAAA 记录逐个检查（不能只看第一个）；
 *   4. 回环、链路本地、云元数据、保留段永远拒绝；
 *   5. 私网默认拒绝，只有显式打开 security.allow_private_endpoints 才放行
 *      （自用 NAS / MinIO 等内网存储需要这个值）；
 *   6. 不跟随重定向，避免「先通过校验、再 302 到元数据地址」。
 */
import dns from 'node:dns/promises'
import net from 'node:net'
import { BadRequestError } from '../core/errors.js'
import { getConfig } from '../config/index.js'

const METADATA_HOSTS = new Set([
  'metadata.google.internal', 'metadata.goog', 'metadata', 'instance-data',
  'metadata.azure.com', 'metadata.oraclecloud.com'
])

function isBlockedV4(ip) {
  const p = ip.split('.').map(Number)
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = p
  if (a === 0 || a === 127 || a >= 224) return true          // 未指定 / 回环 / 组播与保留
  if (a === 10) return true                                  // 私网
  if (a === 172 && b >= 16 && b <= 31) return true            // 私网
  if (a === 192 && b === 168) return true                     // 私网
  if (a === 169 && b === 254) return true                     // 链路本地 + 云元数据
  if (a === 100 && b >= 64 && b <= 127) return true           // CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true        // 基准测试网段
  return false
}

function isBlockedV6(ip) {
  const s = ip.toLowerCase()
  if (s === '::' || s === '::1') return true
  if (/^::ffff:/.test(s)) {
    const tail = s.slice(7)
    return net.isIPv4(tail) ? isBlockedV4(tail) : true
  }
  if (/^fe[89ab]/.test(s)) return true                        // fe80::/10 链路本地
  if (/^f[cd]/.test(s)) return true                           // fc00::/7、fd00::/8 私网
  if (s.startsWith('2001:db8')) return true                   // 文档示例网段
  if (s.startsWith('2001:10::') || s.startsWith('2001:20::')) return true // ORCHID / 实验
  return false
}

/**
 * 返回 null 表示放行；否则 kind=always 表示任何情况下都拒绝，
 * kind=private 表示仅当管理员显式允许内网时才放行。
 */
function blockedTarget(ip) {
  if (!net.isIP(ip)) return { kind: 'always', text: '无法识别的地址' }
  const v4 = net.isIPv4(ip)
  if (v4) {
    const [a, b] = ip.split('.').map(Number)
    // 回环、链路本地（含 169.254.169.254 云元数据）、保留段：
    // 这些地址永远不可能是合法的「自建存储」，即使开启了内网开关也不放行。
    if (a === 0 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 198 && (b === 18 || b === 19))) {
      return { kind: 'always', text: '本机、链路本地或云元数据地址' }
    }
    if (isBlockedV4(ip)) return { kind: 'private', text: '私网地址' }
    return null
  }
  const s = ip.toLowerCase()
  if (s === '::' || s === '::1' || /^fe[89ab]/.test(s) || s.startsWith('2001:db8')) {
    return { kind: 'always', text: '本机、链路本地或保留地址' }
  }
  if (/^::ffff:/.test(s)) {
    const tail = s.slice(7)
    if (!net.isIPv4(tail)) return { kind: 'always', text: '无法识别的地址' }
    return blockedTarget(tail)
  }
  if (isBlockedV6(ip)) return { kind: 'private', text: '私网地址' }
  return null
}

/**
 * 校验并规范化 endpoint。输入可以是 https://host/path，也兼容云厂商常见的裸 host:port。
 * 返回 URL 字符串，调用方拿它继续拼 SDK 配置。
 */
export async function assertSafeEndpoint(input, { allowPrivate = false, label = '服务地址' } = {}) {
  const raw = String(input ?? '').trim()
  if (!raw || /[\s\x00-\x1f<>"'\\]/.test(raw)) throw new BadRequestError(`${label} 不合法`)
  let url
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`
  try { url = new URL(withScheme) } catch { throw new BadRequestError(`${label} 不是合法的 http(s) 地址`) }
  if (!/^https?:$/.test(url.protocol)) throw new BadRequestError(`${label} 只允许 http 或 https`)
  // 公网 http 是明文，只允许配合显式放行的内网地址使用。
  if (url.protocol === 'http:' && !allowPrivate) throw new BadRequestError(`${label} 必须使用 https；内网明文服务需先开启 allow_private_endpoints`)
  if (url.username || url.password) throw new BadRequestError(`${label} 不能包含用户名或密码`)
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (!host || METADATA_HOSTS.has(host)) throw new BadRequestError(`${label} 指向云元数据服务，已拒绝`)

  let addresses
  if (net.isIP(host)) {
    addresses = [{ address: host }]
  } else {
    try { addresses = await dns.lookup(host, { all: true, verbatim: true }) }
    catch { throw new BadRequestError(`${label} 的域名无法解析`) }
    if (!addresses.length) throw new BadRequestError(`${label} 的域名没有可用的 IP`)
  }
  for (const { address } of addresses) {
    const target = blockedTarget(address)
    if (!target) continue
    if (target.kind === 'private' && allowPrivate) continue
    throw new BadRequestError(`${label} 指向${target.text}（${address}），已拒绝`)
  }
  return url.toString().replace(/\/+$/, '') || url.origin
}

/** 读取全局开关的便捷入口，供各存储设置服务直接调用。 */
export async function assertConfiguredEndpoint(input, label = '服务地址') {
  let allowPrivate = false
  try { allowPrivate = getConfig()?.security?.allowPrivateEndpoints === true } catch { /* 默认为拒绝 */ }
  return assertSafeEndpoint(input, { allowPrivate, label })
}

/** 禁止跟随重定向；若确有 3xx，目标也必须先通过同一套校验。 */
export async function safeFetch(input, init = {}, options = {}) {
  let url = String(input)
  for (let hop = 0; hop <= 2; hop++) {
    const checked = await assertSafeEndpoint(url, options)
    const res = await fetch(checked, { ...init, redirect: 'manual', signal: init.signal || AbortSignal.timeout(8000) })
    if (res.status < 300 || res.status >= 400) return res
    const location = res.headers.get('location')
    if (!location) return res
    url = new URL(location, checked).toString()
    await res.body?.cancel()
  }
  throw new BadRequestError('服务地址重定向次数过多，已拒绝')
}
