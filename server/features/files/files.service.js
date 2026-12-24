import { revokePathLinks } from '../../config/db.js'
import { getConfig } from '../../config/index.js'
import { ConflictError, BadRequestError, NotFoundError } from '../../core/errors.js'
import { logger } from '../../core/logger.js'
import { kindOf, isPreviewable, formatSize } from '../../utils/helpers.js'
import { normalizeVirtual, joinVirtual, parentOf, baseName, validateName, dedupeName } from '../../utils/virtualPath.js'

/** 文件管理业务规则：名称校验、重名与冲突策略、隐藏过滤、加密逐级校验。 */
export class FilesService {
  constructor(ctx) {
    this.ctx = ctx
  }

  get repo() { return this.ctx.repo }
  get auth() { return this.ctx.auth }
  get meta() { return this.ctx.meta }
  _cfg() { return getConfig() }

  _conflictName(name, entries, strategy, action) {
    const names = entries.map(e => e.name)
    const existing = entries.find(e => e.name === name)
    if (!existing) return { name, skip: false, remove: null }
    if (strategy === 'skip') return { name, skip: true, remove: null }
    if (strategy === 'overwrite') return { name, skip: false, remove: existing.path }
    // 默认 rename 策略：追加序号，避免阻塞批量任务
    return { name: dedupeName(name, names), skip: false, remove: null }
  }

  _isHidden(name, path) {
    const cfg = this._cfg()
    return cfg.security.hiddenRegexes.some(re => re.test(name)) || this.meta.isHidden(path)
  }

  /**
   * 是否可在线预览。Office 格式依赖 ONLYOFFICE，关闭开关后要退回「只能下载」，
   * 否则右键/双击会打开一个必然报错的预览抽屉。其它格式沿用 kindOf 的既有判定。
   */
  _previewable(entry) {
    if (entry.isDir) return false
    if (kindOf(entry.name) === 'office') return this._cfg().preview.onlyOfficeEnabled !== false
    return isPreviewable(entry.name)
  }

  async list(vpath, { showHidden = false, fresh = false, req }) {
    const p = normalizeVirtual(vpath)
    this.auth.assertFolderAccess(req, p)
    const raw = await this.repo.list(p, { fresh })
    const entries = []
    for (const e of raw) {
      const hidden = this._isHidden(e.name, e.path)
      if (hidden && !showHidden) continue
      entries.push({
        ...e,
        hidden,
        kind: kindOf(e.name, e.isDir),
        previewable: this._previewable(e),
        locked: e.isDir && !!this.meta.getFolderHash(e.path),
        sizeLabel: e.isDir ? '-' : formatSize(e.size)
      })
    }
    return {
      path: p,
      parent: parentOf(p),
      entries,
      total: entries.length,
      folders: entries.filter(e => e.isDir).length,
      files: entries.filter(e => !e.isDir).length,
      size: entries.reduce((n, e) => n + (e.isDir ? 0 : e.size), 0),
      quota: await this.repo.quota(),
      mounts: this.repo.mountList()
    }
  }

  async stat(vpath, req) {
    const p = normalizeVirtual(vpath)
    this.auth.assertFolderAccess(req, p)
    const st = await this.repo.stat(p)
    if (!st) throw new NotFoundError('文件或目录不存在')
    return this._decorate(st)
  }

  _decorate(entry) {
    return {
      ...entry,
      hidden: this._isHidden(entry.name, entry.path),
      kind: kindOf(entry.name, entry.isDir),
      previewable: this._previewable(entry),
      locked: !!this.meta.getFolderHash(entry.path),
      sizeLabel: entry.isDir ? '-' : formatSize(entry.size)
    }
  }

  async properties(vpath, req) {
    const entry = await this.stat(vpath, req)
    return {
      ...entry,
      // 仅本地磁盘后端有真实路径：属性面板据此提示"去磁盘哪个位置找这个文件"。
      // 只在这条已鉴权的接口返回，文件列表与分享接口不下发，避免无谓地扩散服务器路径。
      realPath: this.repo.realPathOf(entry.path) || '',
      parent: parentOf(entry.path),
      extension: entry.isDir ? '' : (entry.name.includes('.') ? '.' + entry.name.split('.').pop() : ''),
      backendLabel: {
        local: '本地文件系统', oss: '阿里云 OSS', cos: '腾讯云 COS',
        kodo: '七牛云 KODO', uss: '又拍云 USS', virtual: '虚拟挂载'
      }[entry.backend] || entry.backend
    }
  }

  async createFolder(vpath, name, req) {
    const p = normalizeVirtual(vpath)
    const clean = validateName(name)
    this.auth.assertFolderAccess(req, p)
    const entries = await this.repo.list(p)
    if (entries.some(e => e.name === clean)) throw new ConflictError(`文件夹 "${clean}" 已存在`)
    const created = await this.repo.mkdir(joinVirtual(p, clean))
    logger.audit('file.mkdir', { path: created.path })
    return this._decorate(created)
  }

  async rename(vpath, name, req) {
    const p = normalizeVirtual(vpath)
    if (p === '/') throw new BadRequestError('根目录不能重命名')
    const clean = validateName(name)
    const parent = parentOf(p)
    this.auth.assertFolderAccess(req, p)
    const siblings = await this.repo.list(parent)
    if (siblings.some(e => e.name === clean && e.path !== p)) throw new ConflictError(`名称 "${clean}" 已被占用`)
    const dst = joinVirtual(parent, clean)
    const out = await this.repo.rename(p, dst)
    await this.meta.renamePath(p, dst)
    logger.audit('file.rename', { from: p, to: dst })
    return this._decorate(out)
  }

  /**
   * 删除前预检：只拦截「绝对不能删」的项——根目录、存储挂载点、不存在的路径。
   *
   * 非空文件夹不再阻止删除：四个存储适配器的 remove() 都已实现递归删除
   * （本地 fs.rm recursive、OSS/COS 按前缀批量删、USS 逐层删空目录），
   * 在这里拦下只会逼用户一层层点开清空，反而更容易误删中间层。
   * 预检改为返回 recursive 清单，让前端在确认框里说清「会连带删除多少内容」。
   *
   * repo.list() 返回未经隐藏过滤的原始条目，统计数量时不会漏掉隐藏文件。
   */
  async deleteCheck(paths, req) {
    const blocked = []
    const recursive = []
    const permanent = []
    // 开关关闭时退回「必须先清空」的保守策略，由站点设置决定。
    const allowRecursive = this._cfg().security.allowDeleteNonEmptyDir !== false
    const mounts = this.repo.mountList()
    for (const raw of paths || []) {
      const p = normalizeVirtual(raw)
      const name = baseName(p) || p
      if (p === '/') { blocked.push({ path: p, name, reason: 'ROOT' }); continue }
      this.auth.assertFolderAccess(req, p)
      if (mounts.some(m => m.path === p || m.path.startsWith(p + '/'))) { blocked.push({ path: p, name, reason: 'MOUNT_POINT' }); continue }
      const st = await this.repo.stat(p)
      if (!st) { blocked.push({ path: p, name, reason: 'NOT_FOUND' }); continue }
      if (!this.ctx.trash.enabled(st.backend)) permanent.push(p)
      if (!st.isDir) continue
      const children = await this.repo.list(p)
      if (!children.length) continue
      if (allowRecursive) recursive.push({ path: p, name, count: children.length })
      else blocked.push({ path: p, name, count: children.length, reason: 'NOT_EMPTY' })
    }
    return { canDelete: blocked.length === 0, blocked, recursive, permanent }
  }

  static _blockedMessage(b, extra = 0) {
    const suffix = extra ? `（另有 ${extra} 项未通过检查）` : ''
    if (b.reason === 'ROOT') return `根目录不能删除${suffix}`
    if (b.reason === 'MOUNT_POINT') return `「${b.name}」是存储挂载目录，不能删除，请在系统设置中移除${suffix}`
    if (b.reason === 'NOT_FOUND') return `「${b.name}」不存在或已被删除${suffix}`
    if (b.reason === 'NOT_EMPTY') return `文件夹「${b.name}」内还有 ${b.count} 个文件或子文件夹，请先清空后再删除${suffix}`
    return `「${b.name}」无法删除${suffix}`
  }

  async remove(paths, req, confirmed = []) {
    const list = (paths || []).map(normalizeVirtual)
    if (!list.length) return { removed: [] }
    // 先全量预检再执行：任一项不合法就整批拒绝，避免「删掉一半才发现某个文件夹非空」
    const { canDelete, blocked, permanent } = await this.deleteCheck(list, req)
    if (!canDelete) {
      const message = FilesService._blockedMessage(blocked[0], blocked.length - 1)
      throw new ConflictError(message, { codeHint: 'FOLDER_NOT_EMPTY', blocked })
    }
    if (permanent.some(p => !Array.isArray(confirmed) || !confirmed.includes(p))) {
      throw new ConflictError('回收站设置已变更，请重新确认永久删除')
    }
    const removed = []
    for (const p of list) {
      if (p === '/') throw new BadRequestError('不能删除根目录')
      this.auth.assertFolderAccess(req, p)
      if (permanent.includes(p)) {
        await this.repo.remove(p)
        revokePathLinks(p)
        await this.meta.removePath(p)
      } else {
        await this.ctx.trash.recycle(p)
      }
      removed.push(p)
    }
    logger.audit('file.delete', { count: removed.length, paths: removed })
    return { removed }
  }

  async _batch(paths, target, req, action) {
    const t = normalizeVirtual(target)
    this.auth.assertFolderAccess(req, t)
    const targetStat = await this.repo.stat(t)
    if (!targetStat || !targetStat.isDir) throw new BadRequestError('目标路径必须是文件夹')
    const strategy = this._cfg().upload.conflictStrategy
    const result = { moved: [], copied: [], skipped: [] }
    for (const raw of paths) {
      const src = normalizeVirtual(raw)
      if (src === '/' || t === src || t.startsWith(src + '/')) throw new BadRequestError('不能把目录移动或复制到其自身内部')
      this.auth.assertFolderAccess(req, src)
      const entries = await this.repo.list(t)
      const resolved = this._conflictName(baseName(src), entries, strategy, action === 'move' ? 'rename' : 'copy')
      if (resolved.skip) { result.skipped.push(src); continue }
      const dst = joinVirtual(t, resolved.name)
      if (resolved.remove) await this.repo.remove(resolved.remove)
      if (action === 'move') await this.repo.rename(src, dst)
      else await this.repo.copy(src, dst)
      if (action === 'move') await this.meta.renamePath(src, dst)
      result[action === 'move' ? 'moved' : 'copied'].push(dst)
    }
    logger.audit(`file.${action}`, { count: paths.length, target: t })
    return result
  }

  move(paths, target, req) { return this._batch(paths, target, req, 'move') }
  copy(paths, target, req) { return this._batch(paths, target, req, 'copy') }

  async setHidden(paths, hidden, req) {
    for (const p of paths) this.auth.assertFolderAccess(req, normalizeVirtual(p))
    const result = await this.meta.setHidden(paths, hidden)
    // 隐藏标记不入存储层，不会触发 dataRevision，需显式让搜索快照失效
    this.ctx.search?.invalidate()
    logger.audit('file.hide', { count: paths.length, hidden })
    return result
  }
}
