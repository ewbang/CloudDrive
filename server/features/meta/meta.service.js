import bcrypt from 'bcryptjs'
import { getConfig } from '../../config/index.js'
import { readMeta, writeMeta } from '../../config/db.js'
import { logger } from '../../core/logger.js'
import { BadRequestError, UnauthorizedError, NotFoundError } from '../../core/errors.js'
import { normalizeVirtual } from '../../utils/virtualPath.js'

const EMPTY = { folderPasswords: {}, hidden: [], settings: {} }

/**
 * 站点元数据：文件夹密码哈希、自定义隐藏项、站点级 KV。
 * 存于 SQLite 的 meta 表（首次启动自动迁移旧 config/metadata.json）。
 * 绝不下发前端；密码只以 bcrypt 哈希形式落库。
 */
export class MetaService {
  constructor() {
    this.data = { ...EMPTY }
    this.load()
  }

  /** 兼容旧字段：返回当前数据库文件名，不再指向 JSON 文件。 */
  get file() { return getConfig().db?.file || 'clouddrive.db' }

  load() {
    try {
      const parsed = readMeta()
      this.data = {
        folderPasswords: parsed.folderPasswords && typeof parsed.folderPasswords === 'object' ? parsed.folderPasswords : {},
        hidden: Array.isArray(parsed.hidden) ? parsed.hidden : [],
        settings: parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {}
      }
    } catch (err) {
      logger.error('元数据读取失败，使用空元数据', { error: err.message })
      this.data = { ...EMPTY }
    }
    return this.data
  }

  /** SQLite 事务保证一次写入全部元数据原子生效，替代旧版 JSON 串行写队列。 */
  async _flush() {
    try { writeMeta(this.data) }
    catch (err) { logger.error('元数据写入失败', { error: err.message }); throw err }
  }

  getFolderHash(vpath) { return this.data.folderPasswords[normalizeVirtual(vpath)] || null }
  listEncrypted() { return Object.keys(this.data.folderPasswords) }

  async setFolderPassword(vpath, password) {
    const p = normalizeVirtual(vpath)
    if (p === '/') throw new BadRequestError('根目录不能加密')
    if (!password || String(password).length < 4) throw new BadRequestError('密码至少 4 位')
    if (this.data.folderPasswords[p]) throw new BadRequestError('该目录已加密，请先取消加密')
    this.data.folderPasswords[p] = bcrypt.hashSync(String(password), 10)
    await this._flush()
    logger.audit('folder.encrypt', { path: p })
    return { path: p }
  }

  async removeFolderPassword(vpath, password) {
    const p = normalizeVirtual(vpath)
    const hash = this.data.folderPasswords[p]
    if (!hash) throw new NotFoundError('该目录未加密')
    if (!bcrypt.compareSync(String(password || ''), hash)) throw new UnauthorizedError('原密码不正确')
    delete this.data.folderPasswords[p]
    await this._flush()
    logger.audit('folder.decrypt', { path: p })
    return { path: p }
  }

  verifyFolderPassword(vpath, password) {
    const hash = this.getFolderHash(vpath)
    return !!hash && bcrypt.compareSync(String(password || ''), hash)
  }

  isHidden(vpath) { return this.data.hidden.includes(normalizeVirtual(vpath)) }
  hiddenList() { return [...this.data.hidden] }

  async setHidden(vpaths, hidden) {
    const set = new Set(this.data.hidden)
    for (const p of vpaths) {
      const key = normalizeVirtual(p)
      if (hidden) set.add(key); else set.delete(key)
    }
    this.data.hidden = [...set]
    await this._flush()
    logger.audit('file.hidden', { count: vpaths.length, hidden })
    return { hidden: this.data.hidden }
  }

  // 云端复制期间源和目标可能同时存在，两边都需要保留隐藏和目录密码。
  async copyPath(from, to) {
    const matches = p => p === from || p.startsWith(from + '/')
    const target = p => to + p.slice(from.length)
    const passwords = Object.entries(this.data.folderPasswords).filter(([p]) => matches(p))
    const hidden = this.data.hidden.filter(matches)
    if (!passwords.length && !hidden.length) return
    for (const [p, hash] of passwords) this.data.folderPasswords[target(p)] = hash
    this.data.hidden = [...new Set([...this.data.hidden, ...hidden.map(target)])]
    await this._flush()
  }

  /** 文件重命名/移动/删除时同步迁移元数据（含子路径），避免遗留孤儿规则。 */
  async renamePath(oldPath, newPath) {
    const from = normalizeVirtual(oldPath), to = normalizeVirtual(newPath)
    let changed = false
    const nextPasswords = {}
    for (const [p, hash] of Object.entries(this.data.folderPasswords)) {
      if (p === from || p.startsWith(from + '/')) {
        nextPasswords[to + p.slice(from.length)] = hash
        changed = true
      } else nextPasswords[p] = hash
    }
    this.data.folderPasswords = nextPasswords
    this.data.hidden = this.data.hidden.map(p => (p === from || p.startsWith(from + '/')) ? to + p.slice(from.length) : p)
    if (changed || this.data.hidden.length) await this._flush()
    return { changed }
  }

  async removePath(vpath) {
    const p = normalizeVirtual(vpath)
    for (const key of Object.keys(this.data.folderPasswords)) {
      if (key === p || key.startsWith(p + '/')) delete this.data.folderPasswords[key]
    }
    this.data.hidden = this.data.hidden.filter(h => h !== p && !h.startsWith(p + '/'))
    await this._flush()
  }

  getSetting(key, fallback = null) { return this.data.settings[key] ?? fallback }
  async setSetting(key, value) { this.data.settings[key] = value; await this._flush() }
}
