import { Readable } from 'node:stream'
import { StorageAdapter, makeEntry } from '../StorageAdapter.js'
import { mimeOf } from '../../utils/helpers.js'
import { NotFoundError, ConflictError, BadRequestError, AppError } from '../../core/errors.js'
import { logger } from '../../core/logger.js'
import { sliceStream } from '../LocalAdapter.js'
import { spoolStream, fileSlice } from './httpClient.js'

/** 目录复制/移动的并发上限，避免把云厂商单桶限流打满。 */
const COPY_CONCURRENCY = 8

async function mapLimit(items, limit, worker) {
  let cursor = 0
  let failed = null
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed) {
      const index = cursor++
      if (index >= items.length) return
      try { await worker(items[index], index) } catch (err) { failed = failed || err; return }
    }
  })
  await Promise.all(workers)
  if (failed) throw failed
}

/**
 * 对象存储适配器的公共骨架（七牛 KODO / 又拍云 USS 共用）。
 *
 * 上层只认 StorageAdapter 契约；本类负责把「虚拟路径 → 对象 key」的映射、
 * 目录模拟、Range 读取、递归遍历、复制回滚等与厂商无关的通用逻辑收拢到一处。
 * 子类只需实现 8 个以 _ 开头的厂商方法，见文件末尾的契约说明。
 */
export class ObjectStorageAdapter extends StorageAdapter {
  constructor(mount, config) {
    super(mount, config)
    this.prefix = String(mount.prefix || '').replace(/^\/+|\/+$/g, '')
  }

  /* ---------- 路径换算 ---------- */

  _key(rel) {
    const clean = String(rel || '/').replace(/^\/+/, '')
    return (this.prefix ? this.prefix + '/' : '') + clean
  }

  _dirPrefix(rel) {
    const clean = String(rel || '/').replace(/^\/+|\/+$/g, '')
    const p = this.prefix ? this.prefix + '/' : ''
    return clean ? `${p}${clean}/` : p
  }

  _toVirtual(key) {
    let k = String(key || '')
    if (this.prefix && k.startsWith(this.prefix + '/')) k = k.slice(this.prefix.length + 1)
    return '/' + k.replace(/^\/+/, '')
  }

  /* ---------- 上传源：尽量流式，只有确实拿不到长度时才落临时文件 ---------- */

  _source(stream, size) {
    const n = Number(size)
    if (Buffer.isBuffer(stream)) return { buffer: stream, size: stream.length, cleanup: null }
    if (Number.isFinite(n) && n >= 0) return { stream, size: n, cleanup: null }
    return null
  }

  async _prepareSource(stream, size) {
    const direct = this._source(stream, size)
    if (direct) return direct
    const s = await spoolStream(stream)
    logger.info('云存储上传流缺少长度，已临时落盘以确定 Content-Length', { mount: this.mount.path, bytes: s.size })
    return { file: s.file, size: s.size, cleanup: s.cleanup }
  }

  /** 单次上传的请求体（保持流式，不把整个文件读进内存）。 */
  _singleBody(source) {
    if (source.buffer) return { body: source.buffer, length: source.size }
    if (source.size === 0) return { body: null, length: 0 }
    if (source.file) return { body: fileSlice(source.file, 0, source.size - 1), length: source.size }
    return { body: source.stream, length: source.size }
  }

  /** 按 partSize 切分上传源，逐块 yield Buffer；内存峰值约等于 partSize。 */
  async *_chunks(source, partSize) {
    if (source.buffer) {
      for (let i = 0; i < source.buffer.length; i += partSize) yield source.buffer.subarray(i, Math.min(i + partSize, source.buffer.length))
      return
    }
    const input = source.size === 0 ? Readable.from([])
      : source.file ? fileSlice(source.file, 0, source.size - 1)
        : source.stream
    let pending = []
    let bytes = 0
    for await (const chunk of input) {
      let buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      while (buf.length) {
        const need = partSize - bytes
        const take = Math.min(need, buf.length)
        pending.push(buf.subarray(0, take))
        bytes += take
        buf = buf.subarray(take)
        if (bytes === partSize) {
          yield Buffer.concat(pending, bytes)
          pending = []
          bytes = 0
        }
      }
    }
    if (bytes > 0) yield Buffer.concat(pending, bytes)
  }

  /* ---------- 通用契约实现 ---------- */

  async list(rel) {
    const dirPrefix = this._dirPrefix(rel)
    const raw = await this._listDir(dirPrefix)
    return raw.map(e => makeEntry({
      name: e.name,
      rel: e.key,
      isDir: e.isDir,
      size: e.size,
      mtime: e.mtime,
      mime: e.isDir ? 'application/x-directory' : (e.mime || mimeOf(e.name))
    })).map(e => ({ ...e, path: this._toVirtual(e.path) }))
  }

  async stat(rel) {
    if (rel === '/') return makeEntry({ name: '', rel: '/', isDir: true, mime: 'application/x-directory' })
    this._ensure()
    const name = rel.split('/').filter(Boolean).pop()
    const meta = await this._objectMeta(this._key(rel))
    // 又拍云这类有真实目录的后端，HEAD 会明确回 x-upyun-file-type: folder。
    // 这个信号必须优先采用：空目录没有任何子对象，若只看「有没有子对象」，
    // 空目录会被判成「不存在」，删除时直接抛 NotFoundError（空文件夹删不掉）。
    if (meta?.isDir) return makeEntry({ name, rel, isDir: true, mtime: meta.mtime, mime: 'application/x-directory' })
    if (meta) return makeEntry({ name, rel, isDir: false, size: meta.size, mtime: meta.mtime, mime: meta.mime || mimeOf(rel) })
    // 兜底：HEAD 不认目录的后端（或 HEAD 未命中但前缀下确有对象）仍按前缀推断
    const children = await this._listAll(this._dirPrefix(rel))
    if (!children.length) return null
    return makeEntry({ name, rel, isDir: true, mime: 'application/x-directory' })
  }

  async read(rel, { start, end } = {}) {
    this._ensure()
    const st = await this.stat(rel)
    if (!st) throw new NotFoundError('文件不存在')
    if (st.isDir) throw new BadRequestError('目录不能作为文件读取')
    const total = st.size
    const hasRange = Number.isInteger(start) && start >= 0
    const from = hasRange ? Math.min(start, Math.max(0, total - 1)) : 0
    const to = hasRange && Number.isInteger(end) ? Math.min(end, total - 1) : total - 1
    let out
    try {
      out = await this._readStream(this._key(rel), { from, to, hasRange })
    } catch (err) {
      if (!hasRange) throw err
      // 云厂商偶发不认 Range：退化为全量流后本地裁剪，视频拖拽仍然可用
      out = await this._readStream(this._key(rel), { from: 0, to: total - 1, hasRange: false })
      out.stream = sliceStream(out.stream, from, to)
      out.partial = true
    }
    return {
      stream: out.stream instanceof Readable ? out.stream : Readable.from(out.stream),
      size: Math.max(0, to - from + 1),
      total,
      mime: st.mime,
      partial: !!out.partial,
      start: from,
      end: to
    }
  }

  async readText(rel, maxBytes = 5 * 1024 * 1024) {
    const st = await this.stat(rel)
    if (!st || st.isDir) throw new NotFoundError('文件不存在')
    const { stream } = await this.read(rel)
    const chunks = []
    let len = 0
    for await (const c of stream) {
      const buf = Buffer.from(c)
      const remain = maxBytes - len
      if (remain <= 0) break
      chunks.push(buf.subarray(0, remain)); len += Math.min(buf.length, remain)
    }
    const buf = Buffer.concat(chunks)
    const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(buf)
    let text = utf8, encoding = 'utf-8'
    if ((utf8.match(/\uFFFD/g) || []).length > 0) {
      try {
        const gbk = new TextDecoder('gbk').decode(buf)
        if ((gbk.match(/\uFFFD/g) || []).length < (utf8.match(/\uFFFD/g) || []).length) { text = gbk; encoding = 'gbk' }
      } catch { /* keep utf-8 */ }
    }
    return { text, truncated: st.size > maxBytes, size: st.size, encoding }
  }

  async write(rel, stream, { overwrite = false, size = null } = {}) {
    this._ensure()
    if (!overwrite && await this.stat(rel)) throw new ConflictError('同名文件已存在')
    const source = await this._prepareSource(stream, size)
    try {
      await this._writeObject(this._key(rel), source, mimeOf(rel))
    } finally {
      await source.cleanup?.()
    }
    return this.stat(rel)
  }

  async writeBuffer(rel, buffer, options = {}) {
    return this.write(rel, buffer, { ...options, size: buffer.length })
  }

  async mkdir(rel) {
    this._ensure()
    if (await this.stat(rel)) throw new ConflictError('同名文件夹已存在')
    await this._mkdirKey(this._dirPrefix(rel))
    return this.stat(rel)
  }

  async mkdirp(rel) {
    if (rel === '/' || rel === '') return null
    return this.mkdir(rel).catch(e => (e instanceof ConflictError ? null : Promise.reject(e)))
  }

  async remove(rel) {
    this._ensure()
    const st = await this.stat(rel)
    if (!st) throw new NotFoundError('文件或目录不存在')
    if (st.isDir) {
      const objects = await this._listAll(this._dirPrefix(rel))
      if (objects.length) await this._deleteKeys(objects.map(o => o.name))
      await this._deleteDirs(rel)
    } else {
      await this._deleteKeys([this._key(rel)])
    }
    // 删除后复核。云厂商可能「返回成功但对象还在」：
    // 例如把目录路径当文件删得到 404，而 404 被当成幂等忽略。
    // 不复核就会出现「提示删除成功、刷新后文件/文件夹还在」。
    await this._assertRemoved(rel, st.isDir)
  }

  /**
   * 删除后的存在性校验：仍存在就明确报错，绝不静默成功。
   *
   * 云厂商的删除多为同步语义（返回 200 即完成），但元数据偶有短暂的最终一致，
   * 因此复查两次、间隔 180ms，避免把「刚删完还没同步」误报成删除失败。
   */
  async _assertRemoved(rel, wasDir) {
    let st = null
    for (let i = 0; i < 2; i++) {
      st = await this.stat(rel).catch(() => null)
      if (!st) return
      if (i === 0) await new Promise(r => setTimeout(r, 180))
    }
    const kind = wasDir || st.isDir ? '文件夹' : '文件'
    throw new AppError(
      'DELETE_NOT_APPLIED',
      `删除未生效：云端仍存在该${kind}。请确认存储操作员具备「可删除」权限，或该对象是否被合规锁定/保留策略保护`,
      500
    )
  }

  /** 目录删除：七牛是纯 key 前缀（无真实目录），又拍云需要显式删空目录。默认无操作。 */
  async _deleteDirs() {}

  async _transfer(src, dst, { keepSource }) {
    this._ensure()
    const st = await this.stat(src)
    if (!st) throw new NotFoundError('源文件或目录不存在')
    if (await this.stat(dst)) throw new ConflictError('目标位置已存在同名文件')
    if (dst.startsWith(src + '/')) throw new BadRequestError('不能把目录移动到其自身内部')
    const srcPrefix = this._dirPrefix(src)
    const dstPrefix = this._dirPrefix(dst)
    let pairs
    if (st.isDir) {
      const objects = await this._listAll(srcPrefix)
      pairs = objects.map(o => [o.name, dstPrefix + o.name.slice(srcPrefix.length)])
    } else pairs = [[this._key(src), this._key(dst)]]
    const done = []
    try {
      await mapLimit(pairs, COPY_CONCURRENCY, async (pair) => {
        await this._copyKeys([pair], { removeSource: false })
        done.push(pair[1])
      })
    } catch (err) {
      if (done.length) {
        logger.warn(`${this.type} 批量复制中断，回滚已复制对象`, { copied: done.length, error: err.message })
        await this._deleteKeys(done).catch(() => {})
      }
      throw err
    }
    if (!keepSource) await this._deleteKeys(pairs.map(([from]) => from))
    return this.stat(dst)
  }

  async rename(src, dst) { return this._transfer(src, dst, { keepSource: false }) }
  async copy(src, dst) { return this._transfer(src, dst, { keepSource: true }) }

  async *walk(rel) {
    const st = await this.stat(rel)
    if (!st) throw new NotFoundError('文件或目录不存在')
    if (!st.isDir) { yield { rel, isDir: false, size: st.size }; return }
    const objects = await this._listAll(this._dirPrefix(rel))
    for (const o of objects) {
      if (o.name.endsWith('/')) continue
      yield { rel: this._toVirtual(o.name), isDir: false, size: o.size }
    }
  }

  /** 全量扫描：一次拉全前缀对象，再从 key 反推各级目录，请求数为「对象数 / 页」。 */
  async *scan(rel = '/') {
    const objects = await this._listAll(this._dirPrefix(rel))
    const baseDepth = rel === '/' ? 0 : rel.replace(/^\/+|\/+$/g, '').split('/').length
    const seen = new Set()
    for (const o of objects) {
      const vrel = this._toVirtual(o.name)
      const isPlaceholder = o.name.endsWith('/')
      const parts = vrel.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
      const dirCount = isPlaceholder ? parts.length : parts.length - 1
      for (let i = baseDepth + 1; i <= dirCount; i++) {
        const dirRel = '/' + parts.slice(0, i).join('/')
        if (seen.has(dirRel)) continue
        seen.add(dirRel)
        yield { rel: dirRel, isDir: true, size: 0, mtime: null }
      }
      if (isPlaceholder) continue
      yield { rel: vrel, isDir: false, size: Number(o.size) || 0, mtime: o.mtime || null }
    }
  }

  async quota() { return null }

  /* ---------- 子类必须实现的厂商契约 ----------
   * _ensure()                       客户端就绪检查
   * _listDir(dirPrefix)            列举一层 → [{name, key, isDir, size, mtime, mime}]
   * _listAll(prefix)               列举全部 → [{name, size, mtime, mime}]
   * _objectMeta(key)               对象元数据 → {size, mtime, mime} | null
   * _readStream(key, {from,to,hasRange}) → {stream, partial}
   * _writeObject(key, source, mime)     上传（source 含 {stream|file|buffer, size}）
   * _deleteKeys(keys) / _copyKeys(pairs, {removeSource})
   * _mkdirKey(dirPrefix)
   * presignedUrl(...)
   */
}
