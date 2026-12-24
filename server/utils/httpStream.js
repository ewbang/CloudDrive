import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { parseRangeHeader } from '../core/middleware.js'
import { NotFoundError } from '../core/errors.js'
import { isActiveContent } from './activeContent.js'

export function contentDisposition(filename, inline = false) {
  const safe = String(filename).replace(/["\r\n]/g, '_')
  return `${inline ? 'inline' : 'attachment'}; filename="${encodeURIComponent(safe)}"; filename*=UTF-8''${encodeURIComponent(safe)}`
}

/**
 * 带 Range 的文件流式响应，供预览/下载/直链共用（视频拖拽进度依赖此实现）。
 *
 * `disposition: false` 时不发送 Content-Disposition。浏览器的「下载」判定会看
 * Content-Disposition 与 URL 末段扩展名：一旦被判定为下载，`fetch()` 拿不到响应体
 * （Chrome 会合成空响应并中断请求），PDF.js 这类靠 fetch 读字节的预览器就会失败。
 * 纯预览通道因此只声明 Content-Type，由前端自行读取字节。
 */
export async function serveFileStream(req, res, { repo, path: vpath, download = false, disposition = true }) {
  const st = await repo.stat(vpath)
  if (!st || st.isDir) throw new NotFoundError('文件不存在')
  const total = st.size
  const range = parseRangeHeader(req.headers.range, total)
  if (range?.unsatisfiable) {
    res.setHeader('Content-Range', `bytes */${total}`)
    return res.status(416).end()
  }
  // 条件请求：同一图片/视频反复预览不必再从对象存储拉一遍流。
  // 只在整文件请求时回 304；Range 请求必须继续返回 206 的具体字节，不能拿 304 糊弄播放器。
  const mtimeMs = st.mtime ? new Date(st.mtime).getTime() || 0 : 0
  const etag = `"${total}-${mtimeMs}"`
  res.setHeader('ETag', etag)
  res.setHeader('Cache-Control', 'private, max-age=60')
  if (!range && req.headers['if-none-match'] === etag) return res.status(304).end()
  const start = range ? range.start : 0
  const end = range ? range.end : Math.max(0, total - 1)
  const { stream, mime } = await repo.read(vpath, range ? { start, end } : {})
  res.setHeader('Content-Type', mime || 'application/octet-stream')
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('Content-Length', String(range ? end - start + 1 : total))
  if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`)
  // HTML/SVG/XML/脚本等活动内容必须与本站同源隔离：强制附件下载，连预览通道
  // （disposition=false）也不能内联。否则匿名收集口上传的 .html 会在管理员
  // 打开直链时以本站源执行脚本，进而调用 /api/auth/refresh 等管理接口。
  const active = isActiveContent(st.name, mime)
  if (disposition || active) {
    res.setHeader('Content-Disposition', contentDisposition(st.name, !download && !active))
  }
  if (req.method === 'HEAD') return res.end()
  if (range) res.status(206)
  await pipeline(Readable.from(stream), res)
}
