import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

/**
 * 云存储 REST 客户端的公共传输层。
 *
 * 这里刻意使用 node:http(s) 而不是 fetch：两家服务都要求精确的 Content-Length，
 * 而 undici 面对 Readable 会改写成 Transfer-Encoding: chunked（服务端直接拒绝）。
 * 用原生 request 可以把「磁盘文件的一段」按 Range pipe 出去，且 Content-Length 完全可控，
 * 大文件上传的内存占用因此恒定在分片大小，不需要整文件读进内存。
 */

export class CloudHttpError extends Error {
  constructor(method, url, status, body, headers) {
    const text = body ? Buffer.from(body).toString('utf8').slice(0, 500) : ''
    super(`${method} ${new URL(url).pathname} 返回 ${status}${text ? `: ${text}` : ''}`)
    this.name = 'CloudHttpError'
    // 同一个 40100017 / user need permission 在 PUT 表示缺「可写入」、DELETE 表示
    // 缺「可删除」、GET/HEAD 表示缺「可读取」。把请求方法带上，错误翻译才能精确。
    this.method = method
    this.status = status
    this.body = text
    this.headers = headers || {}
  }
}

/**
 * 发起一次 HTTP 请求。
 * @param {string} url 完整 URL
 * @param {object} opts
 *   method / headers / body(Buffer|string|Readable|null) / timeout(ms) / streamResponse
 * @returns 缓冲模式 {status, headers, body:Buffer}；streamResponse 模式 {status, headers, stream}
 */
export function rawRequest(url, {
  method = 'GET', headers = {}, body = null, timeout = 60_000, streamResponse = false
} = {}) {
  return new Promise((resolve, reject) => {
    let u
    try { u = new URL(url) } catch (err) { reject(new Error(`云存储地址不合法: ${url}`)); return }
    const mod = u.protocol === 'https:' ? https : http
    const req = mod.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method,
      headers
    }, res => {
      if (streamResponse) {
        resolve({ status: res.statusCode, headers: res.headers, stream: res })
        return
      }
      const chunks = []
      let len = 0
      res.on('data', c => { chunks.push(c); len += c.length })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks, len) }))
      res.on('error', reject)
    })
    req.setTimeout(timeout, () => req.destroy(new Error(`云存储请求超时（${timeout}ms）`)))
    req.on('error', reject)
    if (body instanceof Readable) {
      body.on('error', err => req.destroy(err))
      body.pipe(req)
    } else if (body != null) {
      req.end(body)
    } else {
      req.end()
    }
  })
}

/** 把非 2xx 响应统一成带状态码与响应体的错误，方便上层区分 404 / 401 / 403。 */
export function ensureOk(method, url, res, okCodes = [200, 201, 204, 206]) {
  if (okCodes.includes(res.status)) return res
  throw new CloudHttpError(method, url, res.status, res.body, res.headers)
}

export function parseJson(res, fallback = null) {
  if (!res.body || !res.body.length) return fallback
  try { return JSON.parse(res.body.toString('utf8')) } catch { return fallback }
}

/** URL 安全的 Base64（七牛所有签名与 EncodedEntryURI 都用它）。 */
export function b64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8')
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_')
}

/**
 * 把未知长度的流先落到临时文件，拿到精确字节数后再上传。
 *
 * 七牛 mkfile 需要文件总大小，又拍云 initiate 也需要 X-Upyun-Multi-Length，
 * 两家协议都决定了「不知道总长度就无法开始分片」。这里只在确实拿不到 size 时
 * 才 spool（上层分块合并流没有长度），并且上传完立即清理，不占用长期磁盘空间。
 */
export async function spoolStream(stream) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'clouddrive-cloud-'))
  const file = path.join(dir, 'payload')
  try {
    await pipeline(stream, fs.createWriteStream(file))
    const { size } = await fsp.stat(file)
    return { file, size, cleanup: () => fsp.rm(dir, { recursive: true, force: true }).catch(() => {}) }
  } catch (err) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    throw err
  }
}

/** 读取临时文件的 [start, end] 闭区间，用于上传分片。 */
export function fileSlice(file, start, end) {
  return fs.createReadStream(file, { start, end })
}
