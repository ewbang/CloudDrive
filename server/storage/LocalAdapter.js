import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { StorageAdapter, makeEntry } from './StorageAdapter.js'
import { resolveLocal } from '../utils/virtualPath.js'
import { mimeOf } from '../utils/helpers.js'
import { ConflictError, NotFoundError, ForbiddenError, BadRequestError } from '../core/errors.js'
import { logger } from '../core/logger.js'

/**
 * 上传中转文件名：`<原文件名>.<12位hex>.part`（见 write()）。
 * 之所以按精确模式匹配而不是简单的 /\.part$/，是为了不误伤用户真实存在的
 * `xxx.part` 文件（例如下载工具的分片）。
 */
const TEMP_RE = /\.[0-9a-f]{12}\.part$/i

/** 本地文件系统实现：默认不跟随符号链接，所有绝对路径经 resolveLocal 校验在根目录内。 */
export class LocalAdapter extends StorageAdapter {
  constructor(mount, config) {
    super(mount, config)
    const root = mount.root || config.dataRoot
    this.root = path.isAbsolute(root) ? root : path.resolve(config.abs.projectRoot, root)
  }

  async init() {
    await fsp.mkdir(this.root, { recursive: true })
    await fsp.access(this.root, fs.constants.R_OK | fs.constants.W_OK)
    return this
  }

  _abs(rel) { return resolveLocal(this.root, rel) }
  _follow() { return this.config.storage.followSymlinks === true }

  /**
   * 宿主机绝对路径。只在容器里跑时这是容器内路径（如 /data/xxx），
   * 宿主机对应位置由 compose 的 volumes 决定——前端会把这一点说明清楚。
   */
  realPath(rel) {
    try { return this._abs(rel) } catch { return '' }
  }

  async list(rel) {
    const abs = this._abs(rel)
    let dirents
    try { dirents = await fsp.readdir(abs, { withFileTypes: true }) }
    catch (err) {
      if (err.code === 'ENOENT') throw new NotFoundError('目录不存在')
      if (err.code === 'ENOTDIR') throw new BadRequestError('该路径不是目录')
      throw err
    }
    const out = []
    for (const d of dirents) {
      if (d.isSymbolicLink() && !this._follow()) continue
      // 上传中转文件（name.<12位hex>.part）不对外展示：正常流程会被清掉，
      // 但进程被强杀 / 删除被占用时会残留，露在列表里用户只会当成垃圾文件。
      if (TEMP_RE.test(d.name)) continue
      let st
      try { st = await fsp.stat(path.join(abs, d.name)) }
      catch { continue }
      const isDir = st.isDirectory()
      if (!isDir && !st.isFile()) continue
      out.push(makeEntry({
        name: d.name,
        rel: (rel === '/' ? '/' : rel.replace(/\/$/, '') + '/') + d.name,
        isDir,
        size: st.size,
        mtime: st.mtime,
        mime: mimeOf(d.name, isDir)
      }))
    }
    return out
  }

  async stat(rel) {
    if (rel === '/') return makeEntry({ name: '', rel: '/', isDir: true, mime: 'application/x-directory' })
    const abs = this._abs(rel)
    let st
    try { st = await fsp.lstat(abs) } catch (err) { if (err.code === 'ENOENT') return null; throw err }
    if (st.isSymbolicLink()) {
      if (!this._follow()) throw new ForbiddenError('已禁用符号链接访问')
      st = await fsp.stat(abs)
    }
    return makeEntry({
      name: path.basename(abs),
      rel,
      isDir: st.isDirectory(),
      size: st.size,
      mtime: st.mtime,
      mime: mimeOf(path.basename(abs), st.isDirectory())
    })
  }

  async read(rel, { start, end } = {}) {
    const st = await this.stat(rel)
    if (!st) throw new NotFoundError('文件不存在')
    if (st.isDir) throw new BadRequestError('目录不能作为文件读取')
    const total = st.size
    const hasRange = Number.isInteger(start) && start >= 0
    const from = hasRange ? Math.min(start, Math.max(0, total - 1)) : 0
    const to = hasRange && Number.isInteger(end) ? Math.min(end, total - 1) : total - 1
    const stream = fs.createReadStream(this._abs(rel), hasRange ? { start: from, end: to } : {})
    return { stream, size: to - from + 1, total, mime: st.mime, partial: hasRange, start: from, end: to }
  }

  async readText(rel, maxBytes = 5 * 1024 * 1024) {
    const st = await this.stat(rel)
    if (!st || st.isDir) throw new NotFoundError('文件不存在')
    if (st.size === 0) return { text: '', truncated: false, size: 0, encoding: 'utf-8' }
    const truncated = st.size > maxBytes
    const { stream } = await this.read(rel, { start: 0, end: Math.min(st.size, maxBytes) - 1 })
    const chunks = []
    for await (const c of stream) {
      chunks.push(c)
      if (chunks.reduce((n, b) => n + b.length, 0) >= maxBytes) break
    }
    const buf = Buffer.concat(chunks).subarray(0, maxBytes)
    const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(buf)
    let text = utf8
    let encoding = 'utf-8'
    // 简单编码探测：UTF-8 解码出现大量替换字符时尝试 GBK（Node 内置 full-icu 支持）
    const replacementRatio = (utf8.match(/\uFFFD/g) || []).length / Math.max(1, utf8.length)
    if (replacementRatio > 0.002) {
      try {
        const gbk = new TextDecoder('gbk', { fatal: false }).decode(buf)
        if ((gbk.match(/\uFFFD/g) || []).length < (utf8.match(/\uFFFD/g) || []).length) { text = gbk; encoding = 'gbk' }
      } catch { /* 保持 utf-8 */ }
    }
    return { text, truncated, size: st.size, encoding }
  }

  async write(rel, stream, { overwrite = false, size = null } = {}) {
    const abs = this._abs(rel)
    if (!overwrite && fs.existsSync(abs)) throw new ConflictError('同名文件已存在')
    await fsp.mkdir(path.dirname(abs), { recursive: true })
    // 先写同目录的临时文件，校验通过后再原子改名：传输中断只会留下 .part，
    // 不会出现“名字已占用、内容却是半截”的成品文件。
    const tmp = `${abs}.${crypto.randomBytes(6).toString('hex')}.part`
    try {
      await pipeline(Readable.from(stream), fs.createWriteStream(tmp, { flags: 'wx' }))
      const st = await fsp.stat(tmp)
      if (size != null && Number(size) > 0 && st.size !== Number(size)) {
        loggerSizeMismatch(size, st.size)
        throw new BadRequestError(`上传不完整：期望 ${size} 字节，实际收到 ${st.size} 字节`)
      }
      if (overwrite) {
        await fsp.rename(tmp, abs)
      } else {
        // link 在目标已存在时会稳定返回 EEXIST（rename 在 POSIX 下会静默覆盖）
        try { await fsp.link(tmp, abs) } catch (err) {
          if (err.code === 'EEXIST') throw new ConflictError('同名文件已存在')
          // FAT / 部分网络盘不支持硬链接，退化为原子改名
          if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EXDEV'].includes(err.code)) await fsp.rename(tmp, abs)
          else throw err
        }
        // 走到这里 abs 已是完整成品（硬链接已建立），临时文件只是中转。
        // 删除失败绝不能反过来把一次成功的上传判成失败：某些环境（安全删除策略、
        // 杀毒软件占用句柄、批量删除配额）会让 rm 抛错，早期版本正是因此让整批
        // 文件夹上传在第 50 个文件之后全部报 500，而文件其实已经落盘。
        await removeTemp(tmp)
      }
    } catch (err) {
      await removeTemp(tmp)
      throw err
    }
    return this.stat(rel)
  }

  async writeBuffer(rel, buffer, { overwrite = false } = {}) {
    return this.write(rel, Readable.from([buffer]), { overwrite })
  }

  async mkdir(rel) {
    const abs = this._abs(rel)
    if (fs.existsSync(abs)) throw new ConflictError('同名文件夹已存在')
    await fsp.mkdir(abs, { recursive: false })
    return this.stat(rel)
  }

  async mkdirp(rel) {
    if (rel === '/' || rel === '') return null
    await fsp.mkdir(this._abs(rel), { recursive: true })
    return this.stat(rel)
  }

  async remove(rel) {
    const abs = this._abs(rel)
    if (!fs.existsSync(abs)) throw new NotFoundError('文件或目录不存在')
    await fsp.rm(abs, { recursive: true, force: false })
  }

  async rename(src, dst) {
    const a = this._abs(src), b = this._abs(dst)
    if (!fs.existsSync(a)) throw new NotFoundError('源文件不存在')
    if (fs.existsSync(b)) throw new ConflictError('目标位置已存在同名文件')
    if (b.startsWith(a + path.sep)) throw new BadRequestError('不能把目录移动到其自身内部')
    await fsp.mkdir(path.dirname(b), { recursive: true })
    await fsp.rename(a, b)
    return this.stat(dst)
  }

  async copy(src, dst) {
    const a = this._abs(src), b = this._abs(dst)
    if (!fs.existsSync(a)) throw new NotFoundError('源文件不存在')
    if (fs.existsSync(b)) throw new ConflictError('目标位置已存在同名文件')
    if (b.startsWith(a + path.sep)) throw new BadRequestError('不能把目录复制到其自身内部')
    const st = await fsp.stat(a)
    await fsp.mkdir(path.dirname(b), { recursive: true })
    await fsp.cp(a, b, { recursive: st.isDirectory(), errorOnExist: true, force: false })
    return this.stat(dst)
  }

  async *walk(rel) {
    const st = await this.stat(rel)
    if (!st) throw new NotFoundError('文件或目录不存在')
    if (!st.isDir) { yield { rel, isDir: false, size: st.size }; return }
    const dirents = await fsp.readdir(this._abs(rel), { withFileTypes: true })
    if (dirents.length === 0) yield { rel, isDir: true, size: 0 }
    for (const d of dirents) {
      if (d.isSymbolicLink() && !this._follow()) continue
      const childRel = (rel === '/' ? '/' : rel.replace(/\/$/, '') + '/') + d.name
      yield* this.walk(childRel)
    }
  }

  /**
   * 全量扫描：递归 readdir 并以 Dirent 判定类型，文件额外 stat 取体积与时间。
   * 目录条目先于其子项产出，便于调用方按父路径渐进式建立索引。
   */
  async *scan(rel = '/') {
    let dirents
    try { dirents = await fsp.readdir(this._abs(rel), { withFileTypes: true }) }
    catch { return }
    for (const d of dirents) {
      if (d.isSymbolicLink() && !this._follow()) continue
      const childRel = (rel === '/' ? '/' : rel.replace(/\/$/, '') + '/') + d.name
      if (childRel.toLowerCase() === '/.clouddrive-trash') continue
      if (d.isDirectory()) {
        yield { rel: childRel, isDir: true, size: 0, mtime: null }
        yield* this.scan(childRel)
        continue
      }
      if (!d.isFile()) continue
      let st
      try { st = await fsp.stat(this._abs(childRel)) }
      catch { continue }
      yield { rel: childRel, isDir: false, size: st.size, mtime: st.mtime }
    }
  }

  async presignedUrl() { return null }

  async quota() {
    try {
      const s = await fsp.statfs(this.root)
      return { total: s.blocks * s.bsize, free: s.bavail * s.bsize, used: (s.blocks - s.bfree) * s.bsize }
    } catch { return null }
  }
}

function loggerSizeMismatch(expected, actual) {
  // 记录一次告警；调用方随后会中止写入并删除临时文件
  if (expected !== actual) console.error(JSON.stringify({ level: 'warn', msg: '上传尺寸校验不一致', expected, actual }))
}

/**
 * 尽力删除上传中转文件，失败只记日志、绝不抛错。
 * 调用时机分两种：① 成品已建立链接后清理中转，失败不影响结果；
 * ② 写入出错时清场，失败也不能覆盖掉真正的错误原因。
 */
async function removeTemp(file) {
  try {
    await fsp.rm(file, { force: true })
    return true
  } catch (err) {
    logger.warn('清理上传临时文件失败（不影响本次上传结果）', { file, error: err.message, code: err.code })
    return false
  }
}

/** 按字节范围裁剪流，用于不支持 Range 的后端兼容 */
export function sliceStream(stream, start, end) {
  let seen = 0
  return stream.pipe(new Transform({
    transform(chunk, _enc, cb) {
      const from = seen, to = seen + chunk.length
      seen = to
      if (to <= start || from > end) return cb()
      const slice = chunk.subarray(Math.max(0, start - from), Math.min(chunk.length, end - from + 1))
      cb(null, slice.length ? slice : undefined)
    }
  }))
}
