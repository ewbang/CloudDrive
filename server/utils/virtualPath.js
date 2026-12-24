/**
 * 虚拟路径工具：CloudDrive 用「以 / 开头的 POSIX 风格路径」作为统一的文件寻址方式，
 * 与后端具体存储（本地磁盘 / OSS / COS / KODO / USS）解耦。所有文件路径在入口处都必须经过这里规范化，
 * 既防止路径穿越，也屏蔽 Windows 反斜杠、结尾点号等跨平台差异。
 */
import path from 'node:path'
import { InvalidNameError, BadRequestError } from '../core/errors.js'

const ILLEGAL_NAME = /[\\/:*?"<>|\u0000-\u001f]/

/**
 * 规范化虚拟路径（始终以 / 开头的 POSIX 风格路径）。
 * 拒绝：路径穿越、NUL、反斜杠、控制字符、超出根。
 */
export function normalizeVirtual(input, { allowRoot = true } = {}) {
  if (input == null || input === '') return allowRoot ? '/' : null
  let raw = String(input)
  if (raw.includes('\0')) throw new BadRequestError('路径包含非法字符')
  raw = raw.replace(/\\/g, '/')
  // 只接受绝对路径；相对路径按根目录下处理，便于 API 调用
  if (!raw.startsWith('/')) raw = '/' + raw
  const segments = []
  for (const seg of raw.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (segments.length === 0) throw new BadRequestError('路径越界：不能访问根目录之外的路径')
      segments.pop()
      continue
    }
    if (ILLEGAL_NAME.test(seg)) throw new BadRequestError(`路径片段包含非法字符: ${seg}`)
    segments.push(seg)
  }
  const result = '/' + segments.join('/')
  if (!allowRoot && result === '/') throw new BadRequestError('根目录不允许此操作')
  return result
}

/**
 * 规范化云存储的「根路径」（对象前缀）。
 *
 * 与虚拟路径不同，它描述的是「桶内的某个文件夹」，因此不以 / 开头，
 * 空串表示直接用桶根目录。所有入口（网页配置、备份导入、环境变量）
 * 都必须经过这里，避免 `photos//2024/`、`\photos\2024` 这类写法
 * 让挂载目录在列举时与写入时算出不同的 key。
 */
export function normalizeRootPath(input) {
  if (input == null) return ''
  const raw = String(input).trim()
  if (!raw) return ''
  if (raw.includes('\0')) throw new BadRequestError('根路径包含非法字符')
  if (raw.length > 512) throw new BadRequestError('根路径过长（最多 512 个字符）')
  const segments = []
  for (const seg of raw.replace(/\\/g, '/').split('/')) {
    const s = seg.trim()
    if (!s || s === '.') continue
    if (s === '..') throw new BadRequestError('根路径不能包含 ..')
    if (/[\u0000-\u001f]/.test(s)) throw new BadRequestError(`根路径片段包含控制字符: ${s}`)
    segments.push(s)
  }
  return segments.join('/')
}

/** 校验文件/文件夹名称（不含路径分隔符） */
export function validateName(name) {
  if (typeof name !== 'string' || !name.trim()) throw new InvalidNameError('名称不能为空')
  if (name.length > 255) throw new InvalidNameError('名称不能超过 255 个字符')
  if (name === '.' || name === '..') throw new InvalidNameError('名称不能是 . 或 ..')
  if (ILLEGAL_NAME.test(name) || ILLEGAL_NAME.test(name.replace(/\\/g, '/'))) {
    throw new InvalidNameError('名称不能包含 \\ / : * ? " < > | 或控制字符')
  }
  if (/[. ]$/.test(name)) throw new InvalidNameError('名称不能以空格或句点结尾')
  return name.trim()
}

export function joinVirtual(...parts) {
  let out = '/'
  for (const p of parts) {
    if (!p) continue
    out = normalizeVirtual(out + '/' + String(p).replace(/^\/+/, ''))
  }
  return out
}

export function parentOf(vpath) {
  const p = normalizeVirtual(vpath)
  if (p === '/') return '/'
  return p.slice(0, p.lastIndexOf('/')) || '/'
}

export function baseName(vpath) {
  const p = normalizeVirtual(vpath)
  return p === '/' ? '' : p.slice(p.lastIndexOf('/') + 1)
}

/** 把虚拟相对路径解析为本地绝对路径，确保绝不逃出 root */
export function resolveLocal(root, relPath) {
  const clean = normalizeVirtual(relPath)
  const abs = path.resolve(root, '.' + clean)
  const rootAbs = path.resolve(root)
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) {
    throw new BadRequestError('路径越界：访问被拒绝')
  }
  return abs
}

/** 生成不冲突的名称：file.txt -> file (1).txt */
export function dedupeName(name, existing) {
  const set = new Set(existing)
  if (!set.has(name)) return name
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  let i = 1
  while (set.has(`${stem} (${i})${ext}`)) i++
  return `${stem} (${i})${ext}`
}

/** 返回从根到目标的所有祖先路径，用于逐级加密校验 */
export function ancestorsOf(vpath) {
  const p = normalizeVirtual(vpath)
  const parts = p.split('/').filter(Boolean)
  const out = ['/']
  let cur = ''
  for (const seg of parts) { cur += '/' + seg; out.push(cur) }
  return out
}
