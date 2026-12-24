import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { getConfig } from '../../config/index.js'
import { logger } from '../../core/logger.js'
import { NotFoundError, BadRequestError } from '../../core/errors.js'
import { contentDisposition, serveFileStream } from '../../utils/httpStream.js'
import { streamZip } from '../../utils/zipStream.js'
import { normalizeVirtual } from '../../utils/virtualPath.js'

let sharpModule
async function loadSharp() {
  if (sharpModule !== undefined) return sharpModule
  try {
    const mod = await import('sharp')
    sharpModule = mod.default || mod
  } catch {
    sharpModule = null
    logger.warn('sharp 不可用，缩略图将回退为原图（画廊模式仍可用）')
  }
  return sharpModule
}

export function createFilesController(ctx) {
  const { repo, auth, files } = ctx

  return {
    list(req, res) {
      const showHidden = req.query.showHidden === '1' || req.query.showHidden === 'true'
      return files.list(req.query.path || '/', { showHidden, fresh: req.query.fresh === '1', req }).then(data => res.json(data))
    },

    stat(req, res) { return files.stat(req.query.path || '/', req).then(data => res.json(data)) },
    properties(req, res) { return files.properties(req.query.path || '/', req).then(data => res.json(data)) },

    createFolder(req, res) {
      return files.createFolder(req.body.path || '/', req.body.name, req).then(data => res.status(201).json(data))
    },
    rename(req, res) { return files.rename(req.body.path, req.body.name, req).then(data => res.json(data)) },
    remove(req, res) { return files.remove(req.body.paths || [], req, req.body.permanent).then(data => res.json(data)) },
    deleteCheck(req, res) { return files.deleteCheck(req.body.paths || [], req).then(data => res.json(data)) },
    move(req, res) { return files.move(req.body.paths || [], req.body.target, req).then(data => res.json(data)) },
    copy(req, res) { return files.copy(req.body.paths || [], req.body.target, req).then(data => res.json(data)) },
    hide(req, res) { return files.setHidden(req.body.paths || [], req.body.hidden !== false, req).then(data => res.json(data)) },

    /** 原始内容流：支持 Range（视频拖拽）、下载、缩略图与 OSS 预签名直连 */
    async raw(req, res) {
      const p = normalizeVirtual(req.query.path || '/')
      auth.assertFolderAccess(req, p)
      const st = await repo.stat(p)
      if (!st || st.isDir) throw new NotFoundError('文件不存在')
      const cfg = getConfig()

      if (req.query.direct === '1') {
        const url = await repo.presignedUrl(p, { download: req.query.download === '1', filename: st.name })
        if (url) return res.redirect(302, url)
      }

      if (req.query.thumb === '1') {
        const sharp = await loadSharp()
        if (sharp) {
          try {
            const { stream } = await repo.read(p)
            const size = Number(cfg.preview.thumbnailSize) || 320
            const transformer = sharp().rotate().resize(size, size, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 78 })
            // 先在内存里生成完整缩略图再发送：生成失败时可以干净地回退原图，
            // 不会把已经写出的半张 JPEG 和原图拼在一起（缩略图通常只有几十 KB）。
            const chunks = []
            const collector = new Writable({ write(chunk, _enc, cb) { chunks.push(chunk); cb() } })
            await pipeline(stream, transformer, collector)
            const buffer = Buffer.concat(chunks)
            if (!buffer.length) throw new Error('生成的缩略图为空')
            res.setHeader('Content-Type', 'image/jpeg')
            res.setHeader('Content-Length', String(buffer.length))
            res.setHeader('Cache-Control', 'private, max-age=3600')
            if (req.method === 'HEAD') return res.end()
            return res.end(buffer)
          } catch (err) {
            logger.warn('缩略图生成失败，回退原图', { path: p, error: err.message })
          }
        }
      }

      // inline=1：预览器专用通道，不声明 Content-Disposition。
      // Content-Disposition 会让浏览器把响应当成「下载」，fetch 拿不到响应体
      // （Chrome 直接合成空响应），PDF.js 等按字节解析的预览器因此无法工作。
      return serveFileStream(req, res, {
        repo, path: p,
        download: req.query.download === '1',
        disposition: req.query.inline !== '1'
      })
    },

    async text(req, res) {
      const p = normalizeVirtual(req.query.path || '/')
      auth.assertFolderAccess(req, p)
      const st = await repo.stat(p)
      if (!st || st.isDir) throw new NotFoundError('文件不存在')
      const data = await repo.readText(p, getConfig().preview.textMaxSizeBytes)
      res.json({ ...data, path: p, name: st.name })
    },

    /** 批量/文件夹打包为 ZIP，全程流式，目录不整体载入内存 */
    async downloadZip(req, res) {
      const raw = req.query.paths || req.body?.paths || ''
      const paths = (Array.isArray(raw) ? raw : String(raw).split(',')).map(s => s.trim()).filter(Boolean).map(normalizeVirtual)
      if (!paths.length) throw new BadRequestError('请选择要下载的文件')
      for (const p of paths) auth.assertFolderAccess(req, p)

      const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '')
      const single = paths.length === 1 ? (await repo.stat(paths[0])) : null
      const filename = single && !single.isDir ? single.name : `clouddrive-${stamp}.zip`
      await streamZip(res, repo, paths, { filename: filename.endsWith('.zip') ? filename : `${filename}.zip` })
      logger.audit('file.download.zip', { count: paths.length })
    }
  }
}
