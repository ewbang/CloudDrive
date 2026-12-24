import archiver from 'archiver'
import { logger } from '../core/logger.js'
import { contentDisposition } from './httpStream.js'
import { baseName } from './virtualPath.js'

/**
 * 流式打包 ZIP：把给定虚拟路径（文件或文件夹）打成压缩包直接写入响应。
 * 打包下载既用于登录后的批量下载，也用于分享页的「下载全部」，故抽成公共实现。
 */
export async function streamZip(res, repo, paths, { filename } = {}) {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '')
  const name = filename || `clouddrive-${stamp}.zip`
  res.setHeader('Content-Type', 'application/zip')
  res.setHeader('Content-Disposition', contentDisposition(name))
  const archive = archiver('zip', { zlib: { level: 5 } })
  archive.on('warning', err => logger.warn('ZIP 打包警告', { error: err.message }))
  archive.on('error', err => {
    logger.error('ZIP 打包失败', { error: err.message })
    if (!res.headersSent) res.status(500).end(); else res.destroy(err)
  })
  archive.pipe(res)

  for (const p of paths) {
    const st = await repo.stat(p)
    if (!st) continue
    const top = baseName(p) || 'root'
    if (!st.isDir) {
      const { stream } = await repo.read(p)
      archive.append(stream, { name: top })
      continue
    }
    const base = p.replace(/\/$/, '')
    for await (const item of repo.walk(p)) {
      const suffix = item.path.startsWith(base) ? item.path.slice(base.length) : '/' + item.path.split('/').pop()
      const entryName = top + suffix
      if (item.isDir) { archive.append(Buffer.alloc(0), { name: entryName.replace(/\/$/, '') + '/' }); continue }
      const { stream } = await repo.read(item.path)
      archive.append(stream, { name: entryName })
    }
  }
  await archive.finalize()
}
