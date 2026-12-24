/** 从 DataTransfer.items / ClipboardEvent.clipboardData.items 递归读取文件与文件夹结构。 */
async function readEntry(entry, prefix, out) {
  if (!entry) return
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject))
    if (file) out.push({ file, relative: prefix + file.name })
    return
  }
  if (entry.isDirectory) {
    const reader = entry.createReader()
    const children = []
    // Chrome 每次 readEntries 最多返回 100 条，必须循环读到空批次
    while (true) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject))
      if (!batch || batch.length === 0) break
      children.push(...batch)
    }
    const nextPrefix = prefix + entry.name + '/'
    for (const child of children) await readEntry(child, nextPrefix, out)
    if (children.length === 0) out.push({ file: null, relative: nextPrefix, emptyDir: true })
  }
}

export async function extractFiles(items) {
  const out = []
  for (const item of Array.from(items || [])) {
    if (item.kind && item.kind !== 'file') continue
    const entry = item.webkitGetAsEntry?.() || item.getAsEntry?.()
    if (entry) await readEntry(entry, '', out)
    else {
      const file = item.getAsFile?.()
      if (file) out.push({ file, relative: file.name })
    }
  }
  return out
}

/** 中文 + 数字自然序：资源管理器里 2.txt 排在 10.txt 前面 */
const zhCollator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

/**
 * 目录内条目排序：文件夹永远在前，其余按 key 排序。
 * key: 'name' | 'size' | 'mtime'；dir: 'asc' | 'desc'
 */
export function sortEntries(list, key = 'name', dir = 'asc') {
  const sign = dir === 'desc' ? -1 : 1
  return [...list].sort((a, b) => {
    // 文件夹按名称恒升序（资源管理器的习惯），不随排序列翻转
    if (a.isDir && b.isDir) return zhCollator.compare(a.name, b.name)
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
    let r = 0
    if (key === 'size') r = (a.size || 0) - (b.size || 0)
    else if (key === 'mtime') r = (Date.parse(a.mtime) || 0) - (Date.parse(b.mtime) || 0)
    else r = zhCollator.compare(a.name, b.name)
    // 主键相同（同大小 / 同时间）时退回名称升序，保证顺序稳定可预期
    if (r === 0) return zhCollator.compare(a.name, b.name)
    return r * sign
  })
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '-'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let n = bytes / 1024, i = 0
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++ }
  return `${n.toFixed(n >= 100 ? 0 : n >= 10 ? 1 : 2)} ${units[i]}`
}

// 时间展示统一走 utils/datetime.js（2026-11-12 21:09:38），这里不再重复实现。
