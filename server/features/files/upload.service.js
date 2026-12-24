import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { getConfig } from '../../config/index.js'
import { logger } from '../../core/logger.js'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, PayloadTooLargeError, TooManyRequestsError } from '../../core/errors.js'
import { normalizeVirtual, joinVirtual, validateName, dedupeName, baseName } from '../../utils/virtualPath.js'

/**
 * ============================================================================
 *  上传服务（UploadService）设计与性能说明
 * ============================================================================
 * 本模块负责「单文件直传」与「大文件分块断点续传」两条路径，统一由 prepare()
 * 解析目标路径、预创建子目录、并应用冲突策略（rename / overwrite / skip）。
 *
 * ── 两条写入路径 ──────────────────────────────────────────────────────────
 * 1) writeDirect：小文件（≤ chunkSize）一次流式写盘。请求体经 limitStream 做
 *    大小超限保护（先读 Content-Length，无长度头时回退到流式计数），再交给
 *    repo.write 落库。skip 策略下只丢弃请求体、不落盘。
 * 2) init + chunk + complete：大文件先 init 建立会话，前端按 5MB 切片并发上传，
 *    每片作为 ${index}.part 原子写入（先写 .tmp 再 rename，避免中断产生半文件），
 *    服务端用 Set 记录已收分片（顺序无关，天然支持乱序并发）；complete 时按序
 *    拼接合并。注意：合并是把所有分片读进内存后一次性写——对超大文件会吃内存，
 *    后续如需要可改为边读边写（Readable 已支持按 index 流式拼接，见 complete）。
 *
 * ── 性能关键（批量上传从 O(n²) 退化到 O(n) 的根因与修复）──────────────────
 * 早期 prepare() 每个文件都调用 repo.list(targetDir) 去「判断同名文件是否存在」，
 * 而 list 会对目录里【每个条目单独 stat】。在 Docker bind mount 上实测单条 stat
 * 约 1ms，于是向同一目录传 n 个文件时，扫描总成本 ≈ Σ(k-1)×1ms：
 *     第 100 个文件 → 扫 99 个；第 1000 个 → 扫 999 个；第 6000 个 → 扫 5999 个
 *     累计 ≈ 1800 万次 stat，6000 个小文件要数小时，且与文件大小【无关】。
 * 修复方式：prepare() 改为「单点探测目标路径」repo.stat(directPath)（本地一次
 * lstat / 云端一次 HEAD），只在确实重名时才走 _availableName() 逐个探测候选名，
 * 彻底消除全量列举。详见 prepare() 内的注释。
 *
 * ── 会话与孤儿清理 ────────────────────────────────────────────────────────
 * 分块会话保存在内存 Map，TTL 30 分钟由 sweep() 周期回收。进程崩溃/重启后内存
 * 会话丢失，磁盘上残留的 .uploads/<id> 目录再也无法续传，cleanOrphans() 在启动时
 * 一次性清掉，避免白占空间。
 * ============================================================================
 */

/** 本地断点续传会话：每片上传都会刷新活跃时间，30 分钟空闲即回收。 */
const SESSION_TTL = 30 * 60 * 1000
/**
 * 云直传会话：浏览器与对象存储之间传输不经过本服务，服务端无法从数据流感知活跃，
 * 因此单独给更长 TTL（6 小时）+ 客户端心跳。不能用 30 分钟创建时间判定过期——
 * 1GB 文件在慢网上传 40 分钟是常态，旧实现会在最后几片时把会话 sweep 掉。
 */
const DIRECT_SESSION_TTL = 6 * 60 * 60 * 1000
/** 预签名地址有效期：1 小时。前端每 2 分钟心跳，过期前可按需重新签发。 */
const DIRECT_URL_TTL = 3600
/** 会话上限：防止批量并发把内存与云端未完成分片堆爆。 */
const MAX_SESSIONS = 500
const MAX_SESSIONS_PER_USER = 50
/** 厂商 multipart 上限 10000 片，且各家最小分片不小于 1MB。 */
const MAX_PARTS = 10_000
const MIN_CLOUD_PART_SIZE = 1024 * 1024

/** 按文件大小与厂商限制推导有效分片大小，避免 10000 片上限被突破。 */
function effectivePartSize(requested, size, cloud) {
  let n = Math.max(1, Number(requested) || MIN_CLOUD_PART_SIZE)
  if (cloud) n = Math.max(n, MIN_CLOUD_PART_SIZE)
  if (size > 0) n = Math.max(n, Math.ceil(size / MAX_PARTS))
  return Math.ceil(n)
}

/** 分片 ETag 直接进入厂商 complete 请求，必须限制字符集与长度。 */
function validPartEtag(value) {
  const s = String(value ?? '')
  // 双引号是 OSS / COS ETag 的正常组成部分，只挡控制字符、空白与 XML/JS 敏感符号。
  return s.length >= 8 && s.length <= 256 && /^[\x21-\x7e]+$/.test(s) && !/[<>&']/.test(s)
}

function limitStream(max, label = '文件') {
  let total = 0
  return new Transform({
    transform(chunk, _enc, cb) {
      total += chunk.length
      if (total > max) return cb(new PayloadTooLargeError(`${label}超过 ${max} 字节上限`))
      cb(null, chunk)
    }
  })
}

/**
 * 上传服务：单文件流式直传 + 大文件分块断点续传。
 * 分块临时数据落在 .uploads/，合并时按顺序流式拼接，不整体载入内存。
 */
export class UploadService {
  constructor(ctx) {
    this.ctx = ctx
    this.sessions = new Map()
    this.timer = setInterval(() => this.sweep(), 60_000)
    this.timer.unref?.()
  }

  get repo() { return this.ctx.repo }
  get auth() { return this.ctx.auth }
  _cfg() { return getConfig() }

  /** 会话归属：单管理员模型下 sub 即用户名；请求缺少身份时拒绝跨会话操作。 */
  _assertSessionOwner(s, req) {
    const owner = req.user?.sub || ''
    if (s.owner && owner && s.owner === owner) return
    if (!s.owner && !owner) return
    throw new ForbiddenError('该上传会话属于其它登录用户')
  }

  /** 会话数量上限：每张票据都占内存，multipart 还对应云端未完成的分片任务。 */
  _assertSessionCapacity(req) {
    if (this.sessions.size >= MAX_SESSIONS) {
      throw new TooManyRequestsError(`上传会话已满（上限 ${MAX_SESSIONS}），请稍后重试`)
    }
    const owner = req.user?.sub || ''
    let own = 0
    for (const s of this.sessions.values()) if (s.owner === owner) own++
    if (own >= MAX_SESSIONS_PER_USER) {
      throw new TooManyRequestsError(`同时进行中的上传过多（上限 ${MAX_SESSIONS_PER_USER}），请先完成或取消部分任务`)
    }
  }

  /** 解析目标路径、创建子目录、应用冲突策略 */
  async prepare({ path: target = '/', name = '', relative = '', size = 0, conflict = null }, req) {
    if (!name && !relative) throw new BadRequestError('缺少文件名')
    const cfg = this._cfg()
    const declared = Number(size || req.headers['x-file-size'] || req.headers['content-length'] || 0)
    if (declared && declared > cfg.upload.maxFileSizeBytes) {
      throw new PayloadTooLargeError(`单文件不能超过 ${cfg.upload.maxFileSize}`)
    }
    const root = normalizeVirtual(target)
    const rel = String(relative || '').replace(/\\/g, '/').replace(/^\/+/, '')
    const segments = rel.split('/').filter(Boolean)
    const filename = validateName(segments.length ? segments.pop() : name)
    for (const seg of segments) validateName(seg)
    const subDir = segments.length ? '/' + segments.join('/') : ''
    const targetDir = normalizeVirtual(joinVirtual(root, subDir))
    this.auth.assertFolderAccess(req, targetDir)
    if (subDir) await this.repo.mkdirp(targetDir)

    const strategy = conflict && ['rename', 'overwrite', 'skip'].includes(conflict) ? conflict : cfg.upload.conflictStrategy

    // 关键性能点：判断同名文件是否存在，只需单点探测目标路径（本地 lstat / 云端 HEAD）。
    // 早期实现每次都 repo.list(targetDir) 列举整个目录，而 list 会逐条 stat，
    // 使得向同一目录批量上传的总成本变成 O(n²)（6000 个文件 ≈ 1800 万次 stat）。
    const directPath = joinVirtual(targetDir, filename)
    const probe = await this.repo.stat(directPath)

    let existing = probe
    let listed = null
    if (probe?.isDir) {
      // 云端 stat 在对象不存在时会退化为「按前缀列举」，若同目录存在同前缀的其他对象
      // （如 a.txt 与 a.txt.bak），可能被误判成目录。此时列举一次目录做精确判定，
      // 避免在 skip 策略下把正常文件误当成已存在而跳过。
      listed = await this.repo.list(targetDir)
      existing = listed.find(e => e.name === filename) || null
    }

    if (!existing) {
      this.auth.assertFolderAccess(req, directPath)
      return { targetDir, targetPath: directPath, finalName: filename, overwrite: false, skipped: false, existed: false, declared, subDir }
    }
    if (strategy === 'skip' || strategy === 'overwrite') {
      this.auth.assertFolderAccess(req, directPath)
      return {
        targetDir,
        targetPath: directPath,
        finalName: filename,
        overwrite: strategy === 'overwrite',
        skipped: strategy === 'skip',
        existed: true,
        declared,
        subDir
      }
    }
    // rename 策略且确实重名：逐个探测候选名（file (1).ext、file (2).ext…），
    // 每次只是一次单点 stat。若退回列举整个目录，重传同一批文件时会再次退化成 O(n²)。
    const finalName = listed
      ? dedupeName(filename, listed.map(e => e.name))
      : await this._availableName(targetDir, filename)
    const targetPath = joinVirtual(targetDir, finalName)
    this.auth.assertFolderAccess(req, targetPath)
    return { targetDir, targetPath, finalName, overwrite: false, skipped: false, existed: false, declared, subDir }
  }

  /** 按 dedupeName 的命名规则（stem (i)ext）探测第一个空位，避免列举整个目录 */
  async _availableName(dir, name, limit = 500) {
    const dot = name.lastIndexOf('.')
    const stem = dot > 0 ? name.slice(0, dot) : name
    const ext = dot > 0 ? name.slice(dot) : ''
    for (let i = 1; i <= limit; i++) {
      const candidate = `${stem} (${i})${ext}`
      if (!(await this.repo.stat(joinVirtual(dir, candidate)))) return candidate
    }
    // 极端情况（同名副本过多）兜底为目录列举，保证不会无限探测
    const entries = await this.repo.list(dir)
    return dedupeName(name, entries.map(e => e.name))
  }

  async writeDirect(req, prepared) {
    const cfg = this._cfg()
    const headerSize = Number(req.headers['content-length'] || 0)
    if (headerSize > cfg.upload.maxFileSizeBytes) throw new PayloadTooLargeError(`单文件不能超过 ${cfg.upload.maxFileSize}`)
    if (prepared.skipped) {
      // 丢弃请求体，保持连接正常关闭
      for await (const _ of req) { /* drain */ }
      return { skipped: true, path: prepared.targetPath }
    }
    const { stream } = await this._writable(req, prepared, cfg.upload.maxFileSizeBytes)
    const entry = await this.repo.write(prepared.targetPath, stream, { overwrite: prepared.overwrite, size: prepared.declared || null })
    logger.audit('upload.file', { path: prepared.targetPath, size: prepared.declared })
    return { path: prepared.targetPath, size: entry?.size ?? prepared.declared, skipped: false }
  }

  async _writable(source, prepared, max) {
    // 超限保护：先由 Content-Length 拦截，流式计数作为无长度头时的兜底
    return { stream: source.pipe(limitStream(max)) }
  }

  /**
   * 签发直传票据。云存储返回预签名 URL / 上传凭证，浏览器直接把字节发给对象存储；
   * 本地存储返回 mode:'relay'，前端回落到原来的服务器中继路径。
   * 服务端只做路径解析、权限判定、冲突策略和完成确认，全程不接收文件字节。
   */
  async ticket(body, req) {
    const cfg = this._cfg()
    const size = Number(body.size || 0)
    if (!Number.isFinite(size) || size < 0) throw new BadRequestError('文件大小无效')
    if (size > cfg.upload.maxFileSizeBytes) throw new PayloadTooLargeError(`单文件不能超过 ${cfg.upload.maxFileSize}`)
    const prepared = await this.prepare({
      path: body.path || '/', name: body.name || '', relative: body.relative || '',
      size, conflict: body.conflict || null
    }, req)
    if (prepared.skipped) return { mode: 'skipped', path: prepared.targetPath, skipped: true }

    this._assertSessionCapacity(req)
    const mime = body.mime || 'application/octet-stream'
    // 覆盖上传先写临时 key：失败时删除临时对象即可，原文件不会被半成品替换。
    // 只有完成确认（含真实大小复核）通过后，才在服务端做 copy/rename 原子替换。
    const uploadPath = prepared.overwrite
      ? joinVirtual(prepared.targetDir, `.clouddrive-upload-${crypto.randomUUID()}-${prepared.finalName}`)
      : prepared.targetPath
    const issued = await this.repo.presignUpload(uploadPath, {
      size, mime, partSize: effectivePartSize(cfg.upload.chunkSizeBytes, size, true), expires: DIRECT_URL_TTL
    })
    if (!issued) return { mode: 'relay', path: prepared.targetPath }

    const ticketId = crypto.randomUUID()
    const now = Date.now()
    this.sessions.set(ticketId, {
      ...prepared, direct: true, uploadPath, ticket: { ...issued, mime }, size,
      owner: req.user?.sub || '',
      received: new Map(), createdAt: now, lastActiveAt: now
    })
    return {
      ...issued, mode: issued.mode, ticketId, path: prepared.targetPath, size,
      expiresAt: now + DIRECT_SESSION_TTL, urlTtl: DIRECT_URL_TTL,
      totalParts: issued.parts?.length || 0,
      // 单文件不需要再回服务端确认以外的步骤；分片必须带 ETag 才能 complete。
      parts: issued.parts?.map(p => ({ index: p.index, url: p.url, headers: p.headers, size: p.size }))
    }
  }

  /**
   * 最终一致性兜底：表单直传成功响应后对象可能还没出现在 HEAD 里，
   * 以及 multipart complete 之后元数据也可能短暂滞后。最多重试 3 次。
   */
  async _statWithRetry(vpath) {
    let st = null
    for (let i = 0; i < 3; i++) {
      st = await this.repo.stat(vpath).catch(() => null)
      if (st) break
      if (i < 2) await new Promise(r => setTimeout(r, 300 * (i + 1)))
    }
    return st
  }

  /**
   * 校验云端真实字节数。预签名 URL 本身不限制 Content-Length（OSS/COS），
   * 客户端声明的 size 完全不可信；必须在完成阶段用 HEAD 复核，否则登录用户
   * 可以用 1KB 的票据上传 1GB 对象，绕过 maxFileSize 并让审计大小失真。
   */
  _verifyUploadedSize(st, declared, cfg) {
    if (!st || st.isDir) throw new ConflictError('对象存储中尚未找到刚上传的文件，请稍后重试')
    const actual = Number(st.size) || 0
    if (actual > cfg.upload.maxFileSizeBytes) {
      throw new PayloadTooLargeError(`实际文件大小 ${actual} 字节超过允许上限 ${cfg.upload.maxFileSizeBytes} 字节`)
    }
    if (declared > 0 && actual > declared) {
      throw new PayloadTooLargeError(`实际上传大小 ${actual} 字节超过票据声明的 ${declared} 字节`)
    }
    return actual
  }

  /** index 必须恰好覆盖 0..n-1 且不重复；etag 会直接进入厂商 complete 请求，不能放行任意字符串。 */
  _assertDirectParts(list, expected) {
    if (!expected) throw new BadRequestError('直传票据没有分片信息')
    const arr = Array.isArray(list) ? list : []
    if (arr.length !== expected) {
      throw new ConflictError(`分片不完整：收到 ${arr.length}/${expected}`, { uploaded: arr.map(p => p?.index) })
    }
    const seen = new Set()
    for (const item of arr) {
      const i = Number(item?.index)
      if (!Number.isInteger(i) || i < 0 || i >= expected || seen.has(i)) {
        throw new BadRequestError('分片序号不合法或重复')
      }
      seen.add(i)
      if (!validPartEtag(item?.etag)) throw new BadRequestError('分片 ETag 格式不合法')
    }
  }

  /**
   * 覆盖落位：原文件先改名为备份，临时对象再改名为目标，最后删备份。
   * 全程走存储服务端的 copy/rename（云厂商不经过本机、不占服务器带宽）。
   * 中途失败时把备份改回目标，避免「原文件已被替换成半成品」。
   */
  async _promoteOverwrite(s, uploadPath) {
    const backup = joinVirtual(s.targetDir, `.clouddrive-backup-${crypto.randomUUID()}-${s.finalName}`)
    let backedUp = false
    try {
      const hadTarget = !!(await this.repo.stat(s.targetPath))
      if (hadTarget) {
        await this.repo.rename(s.targetPath, backup)
        backedUp = true
      }
      await this.repo.rename(uploadPath, s.targetPath)
      if (backedUp) {
        await this.repo.remove(backup).catch(e => logger.warn('删除覆盖备份失败', { backup, error: e.message }))
      }
    } catch (err) {
      if (backedUp) {
        await this.repo.rename(backup, s.targetPath).catch(e => {
          logger.warn('恢复覆盖前的原文件失败，请从备份路径手工恢复', { backup, error: e.message })
        })
      }
      throw err
    }
  }

  /** 分片直传完成后，浏览器回传每片 ETag；服务器只发元数据请求合成对象。 */
  async directComplete(ticketId, parts, req) {
    const s = this.sessions.get(ticketId)
    if (!s || !s.direct) throw new NotFoundError('直传票据不存在或已过期')
    this._assertSessionOwner(s, req)
    const uploadPath = s.uploadPath || s.targetPath
    let actual = 0
    try {
      this.auth.assertFolderAccess(req, s.targetPath)
      if (s.ticket.mode === 'multipart') {
        const list = Array.isArray(parts) ? parts : []
        this._assertDirectParts(list, s.ticket.parts?.length || 0)
        await this.repo.completeUpload(uploadPath, s.ticket, list)
      }
      // 单文件与分片都必须复核真实大小；不能信任 body.size 或 complete 的返回值。
      actual = this._verifyUploadedSize(await this._statWithRetry(uploadPath), s.size, this._cfg())
      if (s.overwrite) await this._promoteOverwrite(s, uploadPath)
    } catch (err) {
      // 只删临时对象：覆盖模式下原文件仍在目标位置（或已由备份恢复）。
      await this.repo.remove(uploadPath).catch(e => logger.warn('清理直传残留对象失败', { path: uploadPath, error: e.message }))
      throw err
    }
    // 单文件直传绕过了 router.write，确认落盘后也要让目录和搜索快照失效。
    if (s.ticket.mode !== 'multipart' && !s.overwrite) this.repo.invalidate?.()
    this.sessions.delete(ticketId)
    logger.audit('upload.direct.complete', { path: s.targetPath, size: actual, declared: s.size, mode: s.ticket.mode })
    return { path: s.targetPath, size: actual, skipped: false }
  }

  _liveDirect(ticketId, req) {
    const s = this.sessions.get(ticketId)
    if (!s || !s.direct) throw new NotFoundError('直传票据不存在或已过期')
    this._assertSessionOwner(s, req)
    this.auth.assertFolderAccess(req, s.targetPath)
    if (Date.now() - s.lastActiveAt > DIRECT_SESSION_TTL) {
      this.sessions.delete(ticketId)
      throw new NotFoundError('直传票据已过期，请重新上传')
    }
    return s
  }

  /** 心跳：只刷新服务端会话活跃时间，不重新签发 URL（避免无谓的 SDK 调用）。 */
  touch(ticketId, req) {
    const s = this._liveDirect(ticketId, req)
    s.lastActiveAt = Date.now()
    return { ok: true, ticketId, expiresAt: s.lastActiveAt + DIRECT_SESSION_TTL }
  }

  /**
   * 按需重签：预签名地址 1 小时后会返回 403，前端收到 403 时调用本接口拿新地址。
   * 必须复用原 uploadId，否则 multipart 会重新 init 出第二个任务、旧分片全部作废。
   */
  async refresh(ticketId, req) {
    const s = this._liveDirect(ticketId, req)
    const cfg = this._cfg()
    const issued = await this.repo.presignUpload(s.uploadPath || s.targetPath, {
      size: s.size,
      mime: s.ticket.mime || 'application/octet-stream',
      partSize: effectivePartSize(s.ticket.partSize || cfg.upload.chunkSizeBytes, s.size, true),
      uploadId: s.ticket.uploadId || '',
      expires: DIRECT_URL_TTL
    })
    if (!issued) throw new ConflictError('存储后端不支持刷新直传票据')
    s.ticket = { ...s.ticket, ...issued }
    s.lastActiveAt = Date.now()
    return { ...issued, ticketId, urlTtl: DIRECT_URL_TTL, expiresAt: s.lastActiveAt + DIRECT_SESSION_TTL }
  }

  async init(body, req) {
    const prepared = await this.prepare(body, req)
    const cfg = this._cfg()
    const size = Number(body.size || 0)
    if (!Number.isFinite(size) || size < 0) throw new BadRequestError('文件大小无效')
    if (size > cfg.upload.maxFileSizeBytes) throw new PayloadTooLargeError(`单文件不能超过 ${cfg.upload.maxFileSize}`)
    this._assertSessionCapacity(req)
    const chunkSize = effectivePartSize(cfg.upload.chunkSizeBytes, size, false)
    const totalChunks = Math.max(1, Math.ceil(size / chunkSize))
    const uploadId = crypto.randomUUID()
    const dir = path.join(cfg.abs.uploads, uploadId)
    await fsp.mkdir(dir, { recursive: true })
    this.sessions.set(uploadId, {
      ...prepared,
      size,
      dir,
      owner: req.user?.sub || '',
      chunkSize,
      totalChunks,
      chunks: new Set(),
      createdAt: Date.now(),
      lastActiveAt: Date.now()
    })
    return {
      uploadId,
      chunkSize,
      totalChunks,
      uploaded: [],
      skipped: prepared.skipped,
      path: prepared.targetPath
    }
  }

  _liveSession(uploadId, req) {
    const s = this.sessions.get(uploadId)
    if (!s) throw new NotFoundError('上传会话不存在或已过期')
    this._assertSessionOwner(s, req)
    this.auth.assertFolderAccess(req, s.targetPath)
    return s
  }

  status(uploadId, req) {
    const s = this._liveSession(uploadId, req)
    return { uploadId, uploaded: [...s.chunks].sort((a, b) => a - b), totalChunks: s.totalChunks, chunkSize: s.chunkSize, size: s.size, path: s.targetPath }
  }

  async chunk(uploadId, index, stream, req) {
    const s = this._liveSession(uploadId, req)
    const i = Number(index)
    if (!Number.isInteger(i) || i < 0 || i >= s.totalChunks) throw new BadRequestError('分片序号无效')
    // 单片只允许写到「声明大小」中属于这一片的字节数：最后一片通常小于 chunkSize。
    // 没有这个上限，任何拿到上传会话的人都能 PUT 一个 10GB 分片占满服务器磁盘。
    const expected = s.size > 0
      ? Math.min(s.chunkSize, s.size - i * s.chunkSize)
      : s.chunkSize
    const headerSize = Number(stream?.headers?.['content-length'] || 0)
    if (headerSize > expected) throw new PayloadTooLargeError(`分片超过 ${expected} 字节上限`)
    const file = path.join(s.dir, `${i}.part`)
    const tmp = file + '.tmp'
    try {
      await pipeline(stream, limitStream(expected, '分片'), fs.createWriteStream(tmp))
      await fsp.rename(tmp, file)
    } catch (err) {
      // 超限 / 客户端中断时 .tmp 会留下半截数据，必须立即清理，不能等会话 TTL。
      await fsp.rm(tmp, { force: true }).catch(() => {})
      throw err
    }
    s.chunks.add(i)
    s.lastActiveAt = Date.now()
    return { uploadId, index: i, uploaded: s.chunks.size, totalChunks: s.totalChunks }
  }

  async complete(uploadId, req) {
    const s = this._liveSession(uploadId, req)
    if (s.direct) return this.directComplete(uploadId, req.body?.parts, req)
    if (s.chunks.size !== s.totalChunks) {
      throw new ConflictError(`分片不完整：已上传 ${s.chunks.size}/${s.totalChunks}`, { uploaded: [...s.chunks] })
    }
    if (s.skipped) { await this.cancel(uploadId, req); return { skipped: true, path: s.targetPath } }
    const dir = s.dir
    const total = s.totalChunks
    // 兜底：即使分片接口被绕过，也要在落库前核对磁盘上的实际总字节。
    const byteLimit = s.size > 0 ? s.size : this._cfg().upload.maxFileSizeBytes
    let actualBytes = 0
    for (let i = 0; i < total; i++) {
      actualBytes += (await fsp.stat(path.join(dir, `${i}.part`))).size
      if (actualBytes > byteLimit) {
        await this.cancel(uploadId, req)
        throw new PayloadTooLargeError('分片总大小超过声明的文件大小')
      }
    }
    const merged = Readable.from((async function* () {
      for (let i = 0; i < total; i++) {
        const buf = await fsp.readFile(path.join(dir, `${i}.part`))
        yield buf
      }
    })())
    // overwrite 时若目标已存在，先移除，保证幂等重传不会残留旧内容
    if (s.overwrite) {
      const exists = await this.repo.stat(s.targetPath)
      if (exists) await this.repo.remove(s.targetPath)
    }
    const entry = await this.repo.write(s.targetPath, merged, { overwrite: false })
    await this.cancel(uploadId, req)
    logger.audit('upload.chunked.complete', { path: s.targetPath, size: entry?.size ?? s.size })
    return { path: s.targetPath, size: entry?.size ?? s.size, skipped: false }
  }

  async cancel(uploadId, req) {
    const s = req ? this._liveSession(uploadId, req) : this.sessions.get(uploadId)
    this.sessions.delete(uploadId)
    if (s?.direct) await this.repo.abortUpload(s.uploadPath || s.targetPath, s.ticket).catch(() => {})
    else if (s?.dir) await fsp.rm(s.dir, { recursive: true, force: true }).catch(() => {})
    return { ok: true }
  }

  sweep() {
    const now = Date.now()
    const expired = []
    for (const [id, s] of this.sessions) {
      const ttl = s.direct ? DIRECT_SESSION_TTL : SESSION_TTL
      if (now - (s.lastActiveAt || s.createdAt) > ttl) {
        this.sessions.delete(id)
        expired.push(s)
      }
    }
    // 限制清理并发：一次过期几百张票据时不能同时发出几百个 abort 请求。
    let cursor = 0
    const workers = Array.from({ length: Math.min(3, expired.length) }, async () => {
      while (cursor < expired.length) {
        const s = expired[cursor++]
        if (s.direct) {
          await this.repo.abortUpload(s.uploadPath || s.targetPath, s.ticket).catch(() => {})
        } else if (s.dir) {
          await fsp.rm(s.dir, { recursive: true, force: true }).catch(() => {})
        }
      }
    })
    Promise.all(workers).catch(() => {})
  }

  /**
   * 启动清理：上次进程崩溃/重启后，内存中的上传会话已丢失，磁盘上的分片目录
   * 再也无法续传，只会白占空间（曾出现数百 MB 残留）。启动时全部清掉。
   */
  async cleanOrphans() {
    const root = this._cfg().abs.uploads
    let names = []
    try { names = await fsp.readdir(root) } catch (err) {
      if (err.code === 'ENOENT') return { removed: 0, bytes: 0 }
      throw err
    }
    let removed = 0
    let bytes = 0
    for (const name of names) {
      const target = path.join(root, name)
      try {
        const st = await fsp.lstat(target)
        bytes += st.isDirectory() ? await dirSize(target) : st.size
        await fsp.rm(target, { recursive: true, force: true })
        removed++
      } catch (err) {
        logger.warn('清理上传残留失败', { dir: target, error: err.message })
      }
    }
    if (removed) logger.info('已清理上传残留目录', { removed, bytes, root })
    return { removed, bytes }
  }

  dispose() { clearInterval(this.timer); this.sessions.clear() }
}

async function dirSize(dir) {
  let total = 0
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) total += await dirSize(p)
    else total += await fsp.stat(p).then(s => s.size).catch(() => 0)
  }
  return total
}
