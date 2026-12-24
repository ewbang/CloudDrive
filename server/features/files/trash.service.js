import { randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { getConfig } from '../../config/index.js'
import { trashRecords, saveTrash, forgetTrash, revokePathLinks } from '../../config/db.js'
import { BadRequestError, ConflictError } from '../../core/errors.js'
import { logger } from '../../core/logger.js'
import { ancestorsOf, baseName, parentOf, joinVirtual, dedupeName } from '../../utils/virtualPath.js'

const DAY = 86400000
const root = '/.clouddrive-trash'
function location(adapter) {
  return JSON.stringify([adapter.type, adapter.root, adapter.creds?.bucket, adapter.creds?.service, adapter.prefix])
}
function internalPath(id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new BadRequestError('回收记录无效')
  return root + '/' + id
}

async function inventory(adapter, path) {
  const files = new Map()
  for await (const entry of adapter.walk(path)) {
    if (!entry.isDir) files.set(entry.rel.slice(path.length), Number(entry.size))
  }
  return files
}

// 云端先复制并比对相对路径和大小，任何一步失败都不删除源对象。
async function transfer(adapter, from, to, manifest) {
  if (adapter.type === 'local') return adapter.rename(from, to)
  const expected = manifest || await inventory(adapter, from)
  await adapter.copy(from, to)
  for (const path of [to, from]) {
    const actual = await inventory(adapter, path)
    if (actual.size !== expected.size || [...expected].some(([key, size]) => actual.get(key) !== size)) {
      if (to.startsWith(root + '/')) await adapter.remove(to)
      throw new ConflictError('云端副本校验失败，已保留原文件')
    }
  }
  await adapter.remove(from)
}

export class TrashService {
  constructor(ctx) {
    this.ctx = ctx
    this.busy = new Set()
  }

  get days() {
    const days = Number(getConfig().security.trashDays ?? 30)
    return [7, 15, 30, 90].includes(days) ? days : 0
  }

  enabled(type) { return getConfig().security['trash' + type[0].toUpperCase() + type.slice(1)] !== false }

  async storage(path, row) {
    const { adapter, mount, rel } = this.ctx.router.resolve(path)
    if (!adapter?.available || rel === '/' || (row && (row.location !== location(adapter) || mount.path !== row.mount))) {
      throw new ConflictError('原存储不可用或挂载位置已变更')
    }
    if (adapter.type === 'local') {
      for (const dir of [root, ...ancestorsOf(parentOf(rel)).slice(1)]) {
        const info = await lstat(adapter.realPath(dir)).catch(err => {
          if (err.code !== 'ENOENT') throw err
        })
        if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new ConflictError('目录不可用或包含符号链接')
      }
    }
    return { adapter, mount, rel }
  }

  async recycle(path) {
    const { adapter, mount, rel } = await this.storage(path)
    const st = await adapter.stat(rel)
    if (!st) throw new ConflictError('原文件已不存在')
    let size = Number(st.size)
    let manifest
    if (st.isDir) {
      size = 0
      if (adapter.type !== 'local') manifest = new Map()
      for await (const entry of adapter.walk(rel)) {
        if (entry.isDir) continue
        size += Number(entry.size)
        manifest?.set(entry.rel.slice(rel.length), Number(entry.size))
      }
    } else manifest = new Map([['', size]])
    const row = {
      id: randomUUID(), path, mount: mount.path, location: location(adapter),
      isDir: st.isDir, size, deletedAt: Date.now()
    }
    const dest = internalPath(row.id)
    this.busy.add(row.id)
    try {
      saveTrash(row)
      try {
        await this.ctx.meta.copyPath(path, dest)
        await transfer(adapter, rel, dest, manifest)
      } catch (err) {
        // 云端删除失败时，已复制的文件仍能从回收站找回。
        if (!await adapter.stat(dest)) {
          forgetTrash(row.id)
          await this.ctx.meta.removePath(dest)
        } else revokePathLinks(path)
        throw err
      }
      revokePathLinks(path)
      await this.ctx.meta.removePath(path)
    } finally {
      this.busy.delete(row.id)
      this.ctx.router.invalidate()
    }
  }

  list(req) {
    const days = this.days
    const items = trashRecords().filter(row => !this.busy.has(row.id) && !this.ctx.auth.firstLockedAncestor(req, parentOf(row.path)))
      .map(({ id, path, size, isDir, deletedAt }) => ({
        id, path, size, isDir, deletedAt, expiresAt: days ? deletedAt + days * DAY : null
      })).sort((a, b) => b.deletedAt - a.deletedAt)
    return { items, days }
  }

  async apply(ids, restore, req) {
    if (!Array.isArray(ids) || !ids.length) throw new BadRequestError('请选择回收项目')
    const records = new Map(trashRecords().map(row => [row.id, row]))
    const results = []
    for (const id of new Set(ids)) {
      const row = records.get(id)
      if (!row || this.busy.has(id)) throw new ConflictError('记录已变更，请刷新回收站')
      this.ctx.auth.assertFolderAccess(req, parentOf(row.path))
      results.push(await this.process(row, restore))
    }
    return { results }
  }

  async process(row, restore) {
    const { id, path } = row
    const src = internalPath(id)
    if (this.busy.has(id)) throw new ConflictError('项目正在处理')
    this.busy.add(id)
    try {
      const { adapter, rel } = await this.storage(path, row)
      let target = path
      if (restore) {
        if (!await adapter.stat(src)) throw new ConflictError('未找到回收文件，请检查原存储')
        const parent = parentOf(rel)
        if (parent !== '/' && !await adapter.stat(parent)) await adapter.mkdirp(parent)
        if (await adapter.stat(rel)) {
          const names = (await adapter.list(parent)).map(e => e.name)
          const name = baseName(path)
          names.push(name)
          target = joinVirtual(parentOf(path), dedupeName(name, names))
        }
        const dst = this.ctx.router.resolve(target)
        if (dst.adapter !== adapter || await adapter.stat(dst.rel)) throw new ConflictError('恢复位置已被占用')
        await this.ctx.meta.copyPath(src, target)
        try { await transfer(adapter, src, dst.rel) }
        catch (err) {
          if (!await adapter.stat(dst.rel)) await this.ctx.meta.removePath(target)
          throw err
        }
        await this.ctx.meta.removePath(src)
      } else {
        if (await adapter.stat(src)) await adapter.remove(src)
        await this.ctx.meta.removePath(src)
      }
      forgetTrash(id)
      logger.audit(restore ? 'trash.restore' : 'trash.purge', { path, target })
      return target
    } finally {
      this.busy.delete(id)
      this.ctx.router.invalidate()
    }
  }

  async sweep() {
    if (!this.days || this.sweeping) return
    this.sweeping = true
    try {
      for (const row of trashRecords()) {
        if (!this.days || row.deletedAt + this.days * DAY > Date.now() || this.busy.has(row.id)) continue
        try { await this.process(row, false) }
        catch (err) { logger.warn('回收站清理失败', { id: row.id, error: err.message }) }
      }
    } finally { this.sweeping = false }
  }
}
