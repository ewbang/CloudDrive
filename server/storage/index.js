import { LocalAdapter } from './LocalAdapter.js'
import { OssAdapter } from './OssAdapter.js'
import { CosAdapter } from './CosAdapter.js'
import { KodoAdapter } from './KodoAdapter.js'
import { UssAdapter } from './UssAdapter.js'
import { makeEntry } from './StorageAdapter.js'
import { normalizeVirtual, joinVirtual, baseName } from '../utils/virtualPath.js'
import { NotFoundError, BadRequestError, ConflictError, StorageUnavailableError } from '../core/errors.js'
import { logger } from '../core/logger.js'

// 回收站只能经 TrashService 直接调用适配器，普通虚拟路径不暴露内部目录。
const isTrash = p => /(^|\/)\.clouddrive-trash[. ]*(\/|$)/i.test(p)

/**
 * 挂载点的展示名：侧边栏「存储空间」直接用它做菜单文案，
 * 因此按后端类型给出人类可读的名字，而不是把 /oss 这种路径直接丢给用户。
 */
function mountLabel(mount) {
  if (mount.type === 'oss') return '阿里云存储'
  if (mount.type === 'cos') return '腾讯云存储'
  if (mount.type === 'kodo') return '七牛云存储'
  if (mount.type === 'uss') return '又拍云存储'
  if (mount.path === '/') return '本地存储'
  return baseName(mount.path)
}

/** 厂商类型 → 适配器。新增云厂商时只需在这里登记一行。 */
function createAdapter(mount, config) {
  if (mount.type === 'oss') return new OssAdapter(mount, config)
  if (mount.type === 'cos') return new CosAdapter(mount, config)
  if (mount.type === 'kodo') return new KodoAdapter(mount, config)
  if (mount.type === 'uss') return new UssAdapter(mount, config)
  return new LocalAdapter(mount, config)
}

/**
 * 挂载点路由：把网盘内的虚拟路径映射到具体存储适配器。
 * 支持「全局单一后端」与「按挂载点混合」两种策略，并支持配置热重载后重建适配器。
 */
export class StorageRouter {
  constructor(config) {
    this.config = config
    this.adapters = new Map()
    this.cache = new Map()
    this.revision = 0
    /**
     * 数据版本号：任何写操作或挂载重建都会 +1。
     * 全局搜索的内存快照据此判断是否过期，避免业务层到处手动通知。
     */
    this.dataRevision = 0
  }

  async rebuild(config = this.config, { silent = false } = {}) {
    this.config = config
    const next = new Map()
    for (const mount of config.storage.mounts) {
      const key = `${mount.type}:${mount.path}`
      let adapter = this.adapters.get(key)
      const signature = JSON.stringify(mount) +
        JSON.stringify(config.oss || {}) + JSON.stringify(config.cos || {}) +
        JSON.stringify(config.kodo || {}) + JSON.stringify(config.uss || {})
      if (!adapter || adapter._signature !== signature) {
        adapter = createAdapter(mount, config)
        adapter._signature = signature
        await adapter.init()
      } else {
        adapter.config = config
      }
      next.set(key, adapter)
    }
    this.adapters = next
    this.cache.clear()
    this.revision++
    this.dataRevision++
    if (!silent) logger.info('存储适配器已重建', { revision: this.revision, mounts: [...next.keys()] })
    return this
  }

  _mounts() {
    return [...this.config.storage.mounts].sort((a, b) => b.path.length - a.path.length)
  }

  resolve(vpath) {
    const p = normalizeVirtual(vpath)
    if (isTrash(p)) throw new BadRequestError('回收站目录仅允许通过回收站管理')
    for (const mount of this._mounts()) {
      if (p === mount.path) return this._hit(mount, '/')
      const prefix = mount.path === '/' ? '/' : mount.path + '/'
      if (mount.path !== '/' && p.startsWith(prefix)) return this._hit(mount, p.slice(mount.path.length) || '/')
      if (mount.path === '/') return this._hit(mount, p)
    }
    return { adapter: null, mount: null, rel: null, virtual: true }
  }

  _hit(mount, rel) {
    const adapter = this.adapters.get(`${mount.type}:${mount.path}`)
    if (!adapter) throw new StorageUnavailableError(`挂载 ${mount.path} 尚未就绪，请稍后重试`)
    return { adapter, mount, rel, virtual: false }
  }

  _descendantPrefix(vpath) {
    return vpath === '/' ? '/' : vpath.replace(/\/$/, '') + '/'
  }

  _hasDescendantMount(vpath) {
    const prefix = this._descendantPrefix(vpath)
    return this._mounts().some(m => m.path.startsWith(prefix) && m.path !== vpath)
  }

  _cacheGet(key) {
    const hit = this.cache.get(key)
    if (!hit) return null
    if (hit.expiry < Date.now()) { this.cache.delete(key); return null }
    return hit.data
  }

  _cacheSet(key, data) {
    const ttl = Number(this.config.storage.listCacheTtl || 0)
    if (ttl > 0) this.cache.set(key, { data, expiry: Date.now() + ttl * 1000 })
  }

  invalidate() { this.cache.clear(); this.dataRevision++ }

  async list(vpath, { fresh = false } = {}) {
    const p = normalizeVirtual(vpath)
    const key = `list:${p}`
    const revision = this.dataRevision
    const cached = !fresh && this._cacheGet(key)
    if (cached) return cached
    const r = this.resolve(p)
    let entries = []
    if (r.adapter) {
      if (!r.adapter.available) throw new StorageUnavailableError(`存储后端 ${r.mount.path} 不可用（${r.adapter.unavailableReason}）`)
      const raw = await r.adapter.list(r.rel)
      entries = raw.filter(e => !isTrash(e.path)).map(e => ({ ...e, path: joinVirtual(r.mount.path, e.path), backend: r.adapter.type, mount: r.mount.path }))
    } else if (p !== '/' && !this._hasDescendantMount(p)) {
      throw new NotFoundError('目录不存在')
    }
    // 注意：不把子挂载点（如 /oss）伪造成目录塞进列表。
    // 云端入口统一走侧边栏「存储空间」，本地根目录只展示磁盘上真实存在的文件和文件夹。
    entries.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name, 'zh-CN', { numeric: true }) : a.isDir ? -1 : 1))
    // 写入前发出的慢请求不能重新缓存旧列表。
    if (revision === this.dataRevision) this._cacheSet(key, entries)
    return entries
  }

  /** 虚拟路径对应的宿主机绝对路径；非本地后端或路径非法时返回空串。 */
  realPathOf(vpath) {
    const r = this.resolve(vpath)
    if (!r.adapter) return ''
    try { return r.adapter.realPath(r.rel) || '' } catch { return '' }
  }

  async stat(vpath) {
    const p = normalizeVirtual(vpath)
    const r = this.resolve(p)
    if (!r.adapter) {
      if (p === '/' || this._hasDescendantMount(p)) {
        return { ...makeEntry({ name: baseName(p), rel: p, isDir: true, virtual: true, mime: 'application/x-directory' }), backend: 'virtual', path: p }
      }
      return null
    }
    const st = await r.adapter.stat(r.rel)
    return st ? { ...st, path: p, backend: r.adapter.type, mount: r.mount.path } : null
  }

  _requireFile(vpath) {
    const p = normalizeVirtual(vpath)
    const r = this.resolve(p)
    if (!r.adapter) throw new BadRequestError('虚拟挂载目录不支持该操作')
    if (!r.adapter.available) throw new StorageUnavailableError(`存储后端 ${r.mount.path} 不可用`)
    return { p, ...r }
  }

  async read(vpath, options) { const r = this._requireFile(vpath); return r.adapter.read(r.rel, options) }
  async readText(vpath, maxBytes) { const r = this._requireFile(vpath); return r.adapter.readText(r.rel, maxBytes) }
  async write(vpath, stream, options) { const r = this._requireFile(vpath); const out = await r.adapter.write(r.rel, stream, options); this.invalidate(); return out && { ...out, path: r.p } }
  async writeBuffer(vpath, buffer, options) { const r = this._requireFile(vpath); const out = await r.adapter.writeBuffer(r.rel, buffer, options); this.invalidate(); return out && { ...out, path: r.p } }
  async mkdir(vpath) { const r = this._requireFile(vpath); const out = await r.adapter.mkdir(r.rel); this.invalidate(); return { ...out, path: r.p } }
  async mkdirp(vpath) { const r = this._requireFile(vpath); await r.adapter.mkdirp(r.rel); this.invalidate() }
  async remove(vpath) { const r = this._requireFile(vpath); await r.adapter.remove(r.rel); this.invalidate() }
  async rename(src, dst) {
    const a = this._requireFile(src), b = this._requireFile(dst)
    if (a.mount.path !== b.mount.path) throw new BadRequestError('跨存储后端请使用「复制」而非「移动」', { codeHint: 'CROSS_STORAGE_MOVE' })
    const out = await a.adapter.rename(a.rel, b.rel)
    this.invalidate()
    return { ...out, path: b.p }
  }

  async copy(src, dst) {
    const a = this._requireFile(src), b = this._requireFile(dst)
    if (a.rel === '/') throw new BadRequestError('不能复制存储根目录')
    if (a.mount.path === b.mount.path) {
      const out = await a.adapter.copy(a.rel, b.rel)
      this.invalidate()
      return { ...out, path: b.p }
    }
    return this.copyCross(src, dst)
  }

  /** 跨存储后端复制：逐条读取源流并写入目标，支持目录递归，不整文件载入内存。 */
  async copyCross(src, dst) {
    const a = this._requireFile(src), b = this._requireFile(dst)
    const st = await a.adapter.stat(a.rel)
    if (!st) throw new NotFoundError('源文件或目录不存在')
    if (await b.adapter.stat(b.rel)) throw new ConflictError('目标位置已存在同名文件')
    const base = a.rel.replace(/\/$/, '')
    if (st.isDir) {
      await b.adapter.mkdirp(b.rel)
      for await (const item of a.adapter.walk(a.rel)) {
        if (isTrash(item.rel)) continue
        const suffix = item.rel.slice(base.length) || '/' + baseName(a.rel)
        const targetRel = normalizeVirtual((b.rel === '/' ? '' : b.rel.replace(/\/$/, '')) + suffix)
        if (item.isDir) { await b.adapter.mkdirp(targetRel); continue }
        const { stream } = await a.adapter.read(item.rel)
        await b.adapter.write(targetRel, stream, { overwrite: false })
      }
    } else {
      const { stream } = await a.adapter.read(a.rel)
      await b.adapter.write(b.rel, stream, { overwrite: false })
    }
    this.invalidate()
    return { path: b.p }
  }

  async *walk(vpath) {
    const r = this._requireFile(vpath)
    for await (const item of r.adapter.walk(r.rel)) {
      if (isTrash(item.rel)) continue
      yield { ...item, path: joinVirtual(r.mount.path, item.rel) }
    }
  }

  /**
   * 跨挂载点全量扫描，统一映射为虚拟路径。
   * 挂载点自身（如 /oss）也作为目录条目产出，否则按名称搜不到挂载目录。
   * 多挂载场景下 root 由 local 承载、子挂载由其它后端承载，两者可能重叠，故按路径去重。
   */
  async *scan() {
    const mounts = this.config.storage.mounts
    const seen = mounts.length > 1 ? new Set() : null
    for (const mount of mounts) {
      const adapter = this.adapters.get(`${mount.type}:${mount.path}`)
      if (!adapter || adapter.available === false) continue
      if (mount.path !== '/') {
        const key = `${mount.path}|1`
        if (seen && seen.has(key)) continue
        seen?.add(key)
        yield {
          path: mount.path, name: mountLabel(mount), isDir: true,
          size: 0, mtime: null, backend: mount.type
        }
      }
      for await (const item of adapter.scan('/')) {
        if (isTrash(item.rel)) continue
        const p = joinVirtual(mount.path, item.rel)
        const key = `${p}|${item.isDir ? 1 : 0}`
        if (seen) {
          if (seen.has(key)) continue
          seen.add(key)
        }
        yield { ...item, path: p, name: baseName(p), backend: mount.type }
      }
    }
  }

  async presignedUrl(vpath, options) {
    const r = this._requireFile(vpath)
    if (!['oss', 'cos', 'kodo', 'uss'].includes(r.adapter.type)) return null
    return r.adapter.presignedUrl(r.rel, options)
  }

  /** 直传票据：返回 null 表示本地存储，由上层回落到服务器中继。 */
  async presignUpload(vpath, options) {
    const r = this._requireFile(vpath)
    return r.adapter.presignUpload?.(r.rel, options) ?? null
  }

  async completeUpload(vpath, ticket, parts) {
    const r = this._requireFile(vpath)
    const out = await r.adapter.completeUpload?.(r.rel, ticket, parts)
    this.invalidate()
    return out && { ...out, path: r.p }
  }

  async abortUpload(vpath, ticket) {
    const r = this.resolve(normalizeVirtual(vpath))
    if (!r.adapter) return
    await r.adapter.abortUpload?.(r.rel, ticket)
  }

  /**
   * CDN 直链目标（明文对象地址）。本地 / 虚拟挂载返回 null：
   * 本地文件本来就只在本机，没有 CDN 可言。
   */
  cdnTarget(vpath) {
    const r = this.resolve(normalizeVirtual(vpath))
    if (!r.adapter || !['oss', 'cos', 'kodo', 'uss'].includes(r.adapter.type)) return null
    return r.adapter.cdnTarget(r.rel) || null
  }

  async quota() {
    const out = []
    for (const mount of this.config.storage.mounts) {
      const adapter = this.adapters.get(`${mount.type}:${mount.path}`)
      out.push({ path: mount.path, type: mount.type, available: adapter?.available !== false, ...(await (adapter?.quota?.() || Promise.resolve(null)) || {}) })
    }
    return out
  }

  mountList() {
    return this.config.storage.mounts.map(m => ({
      path: m.path,
      type: m.type,
      name: mountLabel(m),
      available: this.adapters.get(`${m.type}:${m.path}`)?.available !== false
    }))
  }

  /** 供设置面板展示：附带不可用原因与本地磁盘根目录（不下发任何凭据）。 */
  mountDetails() {
    return this.mountList().map(m => {
      const adapter = this.adapters.get(`${m.type}:${m.path}`)
      return {
        ...m,
        // 本地后端暴露根目录，供「属性」与部署状态提示用户去磁盘上找文件
        root: m.type === 'local' ? String(adapter?.root || '') : '',
        reason: adapter?.available === false
          ? (adapter?.unavailableReason || '不可用')
          : null
      }
    })
  }
}

export async function createStorageRouter(config) {
  const router = new StorageRouter(config)
  await router.rebuild(config)
  return router
}
