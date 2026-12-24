/**
 * 轻量 User-Agent 解析：只回答登录日志需要回答的三个问题——
 * 什么浏览器、什么系统、什么设备。不引入第三方 UA 库（体积与维护成本都不划算），
 * 也不做指纹级识别。
 *
 * 判定顺序很关键：Chrome 的 UA 同时包含 "Safari" 与 "AppleWebKit"，
 * Edge / Opera / 各家国产壳浏览器又都包含 "Chrome"，因此必须从「最具体」往「最通用」匹配。
 */

const BROWSERS = [
  [/MicroMessenger\/([\d.]+)/i, '微信'],
  [/QQBrowser\/([\d.]+)/i, 'QQ 浏览器'],
  [/Quark\/([\d.]+)/i, '夸克'],
  [/UCBrowser\/([\d.]+)/i, 'UC 浏览器'],
  [/(?:QihooBrowser|QHBrowser|360SE|360EE)[/ ]?([\d.]*)/i, '360 浏览器'],
  [/HuaweiBrowser\/([\d.]+)/i, '华为浏览器'],
  [/MiuiBrowser\/([\d.]+)/i, '小米浏览器'],
  [/VivoBrowser\/([\d.]+)/i, 'vivo 浏览器'],
  [/HeyTapBrowser\/([\d.]+)/i, 'OPPO 浏览器'],
  [/Edg(?:e|A|iOS)?\/([\d.]+)/i, 'Edge'],
  [/OPR\/([\d.]+)/i, 'Opera'],
  [/Vivaldi\/([\d.]+)/i, 'Vivaldi'],
  [/Firefox\/([\d.]+)/i, 'Firefox'],
  [/Chrome\/([\d.]+)/i, 'Chrome'],
  [/Version\/([\d.]+)[^)]*Safari/i, 'Safari'],
  [/MSIE ([\d.]+)/i, 'Internet Explorer'],
  [/Trident\/.*rv:([\d.]+)/i, 'Internet Explorer'],
  [/curl\/([\d.]+)/i, 'curl'],
  [/Wget\/([\d.]+)/i, 'Wget'],
  [/PostmanRuntime\/([\d.]+)/i, 'Postman'],
  [/python-requests\/([\d.]+)/i, 'Python requests'],
  [/okhttp\/([\d.]+)/i, 'OkHttp'],
  [/Go-http-client\/([\d.]+)/i, 'Go 客户端']
]

const WINDOWS = {
  '10.0': 'Windows 10/11',
  '6.3': 'Windows 8.1',
  '6.2': 'Windows 8',
  '6.1': 'Windows 7',
  '6.0': 'Windows Vista',
  '5.1': 'Windows XP'
}

/** 只保留主版本号，日志里 "Chrome 120.0.6099.109" 这种全量版本没有阅读价值。 */
function major(version) {
  const v = String(version || '').trim()
  if (!v) return ''
  const m = v.match(/^(\d+)/)
  return m ? m[1] : ''
}

function detectBrowser(ua) {
  for (const [re, name] of BROWSERS) {
    const m = ua.match(re)
    if (m) return { browser: name, browserVersion: major(m[1]) }
  }
  return { browser: '未知浏览器', browserVersion: '' }
}

function detectOs(ua) {
  const win = ua.match(/Windows NT ([\d.]+)/i)
  if (win) return WINDOWS[win[1]] || 'Windows'
  if (/Android[ /]?([\d.]+)?/i.test(ua) && !/OpenHarmony|HarmonyOS/i.test(ua)) {
    const v = ua.match(/Android[ /]([\d.]+)/i)
    return v ? `Android ${major(v[1])}` : 'Android'
  }
  if (/OpenHarmony|HarmonyOS/i.test(ua)) {
    const v = ua.match(/(?:HarmonyOS|OpenHarmony)[ /]?([\d.]+)?/i)
    return v && v[1] ? `HarmonyOS ${major(v[1])}` : 'HarmonyOS'
  }
  const ios = ua.match(/(?:iPhone|iPad|iPod).*?OS ([\d_]+)/i)
  if (ios) return `iOS ${major(ios[1].replace(/_/g, '.'))}`
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS'
  const mac = ua.match(/Mac OS X ([\d_.]+)/i)
  if (mac) return `macOS ${major(mac[1].replace(/_/g, '.'))}`
  if (/Macintosh/i.test(ua)) return 'macOS'
  if (/CrOS/.test(ua)) return 'ChromeOS'
  if (/Ubuntu/i.test(ua)) return 'Ubuntu'
  if (/Fedora/i.test(ua)) return 'Fedora'
  if (/Linux/i.test(ua)) return 'Linux'
  return '未知系统'
}

function detectDevice(ua) {
  if (/iPad|Tablet|PlayBook|Nexus 7|Nexus 9/i.test(ua)) return '平板'
  if (/Android/i.test(ua) && !/Mobile/i.test(ua)) return '平板'
  if (/iPhone|iPod/i.test(ua)) return '手机'
  if (/Windows Phone|IEMobile/i.test(ua)) return '手机'
  if (/Android.*Mobile|Mobile.*Android/i.test(ua)) return '手机'
  if (/MicroMessenger/i.test(ua) && /Mobile/i.test(ua)) return '手机'
  if (/Mobile|iPhone|Android/i.test(ua)) return '手机'
  return '桌面'
}

/**
 * 返回 { browser, browserVersion, os, device, raw }。
 * UA 缺失（命令行 / 部分自研客户端）时给出「未知」而不是空串，
 * 前端就能统一显示，不用到处判空。
 */
export function parseUserAgent(ua) {
  const raw = String(ua || '').trim()
  if (!raw) return { browser: '未知浏览器', browserVersion: '', os: '未知系统', device: '未知设备' }
  return { ...detectBrowser(raw), os: detectOs(raw), device: detectDevice(raw) }
}

/** 客户端 IP 归一化：去掉 IPv4-mapped IPv6 前缀，避免同一个地址存成两种形态。 */
export function normalizeIp(ip) {
  let s = String(ip || '').trim()
  if (!s) return 'unknown'
  if (s.startsWith('::ffff:')) s = s.slice(7)
  if (s === '::1') return '127.0.0.1'
  // 多级代理时 X-Forwarded-For 可能带空格与端口，这里只取地址部分
  const m = s.match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/)
  return m ? m[1] : s
}
