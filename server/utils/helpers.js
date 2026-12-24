/**
 * 通用工具函数：体积/时长解析与格式化、MIME 与预览类型推断、用户名归一化等。
 * 这里只放「与具体业务无关、各处都可能复用」的纯函数，方便单测也避免循环依赖。
 */
import path from 'node:path'
import mime from 'mime-types'

const SIZE_UNITS = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 }

export function parseSize(value) {
  if (value == null) return 0
  if (typeof value === 'number') return Math.max(0, Math.floor(value))
  const m = /^\s*([\d.]+)\s*(B|KB|MB|GB|TB)?\s*$/i.exec(String(value))
  if (!m) throw new Error(`无法解析体积配置: ${value}`)
  return Math.round(parseFloat(m[1]) * SIZE_UNITS[(m[2] || 'B').toUpperCase()])
}

export function parseDuration(value, fallbackSeconds = 900) {
  if (value == null) return fallbackSeconds
  if (typeof value === 'number') return value
  const m = /^\s*(\d+)\s*(s|m|h|d)?\s*$/i.exec(String(value))
  if (!m) return fallbackSeconds
  const unit = { s: 1, m: 60, h: 3600, d: 86400 }[(m[2] || 's').toLowerCase()]
  return Number(m[1]) * unit
}

export function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '-'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let n = bytes / 1024
  let i = 0
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++ }
  return `${n.toFixed(n >= 100 ? 0 : n >= 10 ? 1 : 2)} ${units[i]}`
}

export function mimeOf(name, isDir = false) {
  if (isDir) return 'application/x-directory'
  return mime.lookup(name) || 'application/octet-stream'
}

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'avif', 'ico', 'tif', 'tiff'])
const VIDEO_EXT = new Set(['mp4', 'm4v', 'webm', 'ogv', 'mov', 'flv', 'm3u8', 'mkv'])
const AUDIO_EXT = new Set(['mp3', 'flac', 'ogg', 'wav', 'aac', 'm4a', 'opus', 'wma'])
const TEXT_EXT = new Set(['txt', 'md', 'json', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'css', 'scss', 'less', 'html', 'htm', 'xml', 'yml', 'yaml', 'log', 'ini', 'conf', 'sh', 'bat', 'py', 'go', 'java', 'c', 'cpp', 'h', 'sql', 'csv', 'toml', 'env', 'gitignore', 'vue', 'rs', 'php', 'rb'])

/**
 * ONLYOFFICE Document Server 支持的 Office 格式 -> documentType。
 * 只收录二进制/包格式；txt / md / csv / html / xml 保持原有文本预览路径，
 * 避免为了「能用 ONLYOFFICE 打开」而牺牲已有的高亮、等宽排版与即时加载。
 * 参考：https://api.onlyoffice.com/docs/docs-api/usage-api/config/#documenttype
 */
const OFFICE_DOCUMENT_TYPES = new Map()
const OFFICE_GROUPS = {
  word: ['doc', 'docm', 'docx', 'dot', 'dotm', 'dotx', 'epub', 'fb2', 'fodt', 'hwp', 'hwpx', 'mht', 'mhtml', 'odt', 'ott', 'pages', 'rtf', 'stw', 'sxw', 'wps', 'wpt'],
  cell: ['et', 'ett', 'fods', 'numbers', 'ods', 'ots', 'sxc', 'xls', 'xlsb', 'xlsm', 'xlsx', 'xlt', 'xltm', 'xltx'],
  slide: ['dps', 'dpt', 'fodp', 'key', 'odg', 'odp', 'otp', 'pot', 'potm', 'potx', 'pps', 'ppsm', 'ppsx', 'ppt', 'pptm', 'pptx', 'sxi']
}
for (const [type, list] of Object.entries(OFFICE_GROUPS)) {
  for (const ext of list) OFFICE_DOCUMENT_TYPES.set(ext, type)
}
export const OFFICE_EXT = new Set(OFFICE_DOCUMENT_TYPES.keys())

/** 返回 ONLYOFFICE 的 documentType（word / cell / slide），非 Office 格式返回 null。 */
export function officeDocumentType(name) {
  return OFFICE_DOCUMENT_TYPES.get(extOf(name)) || null
}

export function extOf(name) {
  const i = String(name).lastIndexOf('.')
  return i <= 0 ? '' : String(name).slice(i + 1).toLowerCase()
}

/** 返回前端预览器需要的类型标识 */
export function kindOf(name, isDir = false) {
  if (isDir) return 'folder'
  const ext = extOf(name)
  if (ext === 'md' || ext === 'markdown') return 'markdown'
  if (ext === 'pdf') return 'pdf'
  if (OFFICE_EXT.has(ext)) return 'office'
  if (IMAGE_EXT.has(ext)) return 'image'
  if (VIDEO_EXT.has(ext)) {
    if (ext === 'flv') return 'video-flv'
    if (ext === 'm3u8') return 'video-hls'
    return 'video'
  }
  if (AUDIO_EXT.has(ext)) return 'audio'
  if (TEXT_EXT.has(ext) || ext === '') return 'text'
  return 'other'
}

export function isPreviewable(name) {
  return kindOf(name) !== 'other' && kindOf(name) !== 'folder'
}

export function safeJoin(base, ...parts) {
  return path.join(base, ...parts)
}

export function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

export function clamp(n, min, max) { return Math.min(max, Math.max(min, n)) }

/** 用户名归一化：去首尾空白、大小写不敏感；支持中文与邮箱形式。 */
export function normalizeUsername(value) {
  return String(value ?? '').trim().toLowerCase()
}
