import { getConfig } from '../../config/index.js'
import { logger } from '../../core/logger.js'
import { BadRequestError } from '../../core/errors.js'
import { kindOf, formatSize } from '../../utils/helpers.js'
import { baseName, parentOf } from '../../utils/virtualPath.js'

/**
 * 全局搜索：不建索引，直接对存储做全量扫描并把结果快照留在内存。
 *
 * 为什么不用 SQLite 索引：OSS 是扁平对象存储，没有服务端按名称检索的能力，
 * 索引只能靠定时扫描维护，一旦有人直接往桶里传文件就会和真实数据不一致。
 * 这里改用「扫描一次 + 内存快照 + 短 TTL」：结果永远与存储一致，代价是冷启动要等一次全量扫描。
 * 服务启动后会空闲预热，正常使用时命中快照，查询是纯内存匹配（几万条在几十毫秒内）。
 */

/**
 * 快照有效期。写操作会通过 dataRevision 立即失效，这里的 TTL 只兜底
 * 「绕过本服务直接改存储」的情况，因此可以放宽到 60 秒，避免频繁全量扫描。
 */
const SNAPSHOT_TTL = 60_000
/** 单次扫描的硬上限，防止超大桶把进程内存吃满或长时间占住事件循环。 */
const SCAN_TIMEOUT = 20_000
const SCAN_MAX_ITEMS = 200_000
/** 命中收集上限，超过后只计数不计算，足够覆盖任何合理的结果页。 */
const MATCH_MAX_ITEMS = 5000
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200

function isSubsequence(needle, haystack) {
  let i = 0
  for (let j = 0; j < haystack.length && i < needle.length; j++) {
    if (haystack[j] === needle[i]) i++
  }
  return i === needle.length
}

/**
 * 名称匹配打分。顺序即优先级：全等 > 前缀 > 词边界包含 > 普通包含 > 子序列。
 * 同档内名称越短越靠前，因为短名通常更精确（搜「报告」时「报告.pdf」应排在「年度报告归档.pdf」前）。
 */
function scoreName(name, needle) {
  const lower = name.toLowerCase()
  if (lower === needle) return 1000
  const idx = lower.indexOf(needle)
  if (idx === 0) return 800 - Math.min(150, name.length - needle.length)
  if (idx > 0) {
    const boundary = /[\s\-_.·、，,（）()[\]{}]/.test(lower[idx - 1])
    return (boundary ? 620 : 520) - Math.min(150, name.length - needle.length)
  }
  if (isSubsequence(needle, lower)) return 300 - Math.min(100, name.length - needle.length)
  return 0
}

export class SearchService {
  constructor(ctx) {
    this.ctx = ctx
    this.snapshot = null
    this.building = null
  }

  get repo() { return this.ctx.router }
  get meta() { return this.ctx.meta }
  get auth() { return this.ctx.auth }
  _cfg() { return getConfig() }

  /** 存储内容或隐藏标记变化后调用，下一次查询重新扫描。 */
  invalidate() { this.snapshot = null }

  warmup() { return this._snapshot().catch(() => null) }

  _snapshot() {
    if (this.building) return this.building
    const rev = this.repo.dataRevision
    if (this.snapshot && this.snapshot.rev === rev && Date.now() - this.snapshot.at < SNAPSHOT_TTL) {
      return Promise.resolve(this.snapshot)
    }
    this.building = this._build(rev).finally(() => { this.building = null })
    return this.building
  }

  /** 隐藏正则与自定义隐藏路径在扫描时一次性判定并入快照，避免每次查询对几万条路径重复跑正则。 */
  _hiddenState() {
    const sources = (this._cfg().security.hiddenRegexes || []).map(re => re.source)
    return {
      re: sources.length ? new RegExp(sources.join('|'), 'i') : null,
      paths: this.meta.hiddenList()
    }
  }

  _isHidden(path, name, { re, paths }) {
    for (const h of paths) {
      if (path === h || path.startsWith(h + '/')) return 1
    }
    if (!re) return 0
    if (re.test(name)) return 1
    // 中间目录被隐藏时，其下所有文件同样不应出现在搜索结果中
    const segments = path.split('/').filter(Boolean)
    for (let i = 0; i < segments.length - 1; i++) {
      if (re.test(segments[i])) return 1
    }
    return 0
  }

  async _build(rev) {
    const started = Date.now()
    const deadline = started + SCAN_TIMEOUT
    const hidden = this._hiddenState()
    const items = []
    let partial = false
    try {
      for await (const entry of this.repo.scan()) {
        if (items.length >= SCAN_MAX_ITEMS) { partial = true; break }
        if (Date.now() > deadline) { partial = true; break }
        const path = entry.path
        const name = entry.name || baseName(path)
        items.push({
          p: path,
          n: name,
          d: entry.isDir ? 1 : 0,
          s: entry.size || 0,
          m: entry.mtime ? new Date(entry.mtime).getTime() : 0,
          h: this._isHidden(path, name, hidden)
        })
      }
    } catch (err) {
      partial = true
      logger.warn('全局搜索扫描中断，返回已扫描部分', { error: err.message, scanned: items.length })
    }
    const snapshot = { items, at: Date.now(), partial, duration: Date.now() - started, rev }
    logger.info('全局搜索快照已更新', { items: items.length, partial, duration: snapshot.duration })
    this.snapshot = snapshot
    return snapshot
  }

  /**
   * 当前请求不可见的加密目录根集合。
   * 只解析一次解锁 Cookie：逐个路径调用 auth.isUnlocked 会重复验签 JWT，几万条直接拖垮查询。
   */
  _lockedRoots(req) {
    const encrypted = this.meta.listEncrypted()
    if (!encrypted.length) return []
    const unlocked = this.auth.foldersFromCookie(req) || []
    if (!unlocked.length) return encrypted
    // 与 auth.isUnlocked 保持同一口径：命中自身或位于已解锁目录之下都算已解锁
    return encrypted.filter(root => !unlocked.some(f => root === f || root.startsWith(f + '/')))
  }

  _underLocked(path, lockedRoots) {
    for (const root of lockedRoots) {
      if (path === root || path.startsWith(root + '/')) return true
    }
    return false
  }

  async search({ q, limit, path, showHidden } = {}, req) {
    const query = String(q || '').trim()
    if (!query) throw new BadRequestError('请输入搜索关键词')
    if (query.length > 100) throw new BadRequestError('搜索关键词过长')
    const needle = query.toLowerCase()
    const max = Math.min(MAX_LIMIT, Math.max(1, Number(limit) || DEFAULT_LIMIT))
    const scope = path ? String(path) : '/'
    const prefix = scope === '/' ? '/' : scope.replace(/\/$/, '') + '/'
    const includeHidden = showHidden === '1' || showHidden === true || showHidden === 1

    const started = Date.now()
    const before = this.snapshot
    const snapshot = await this._snapshot()
    const cached = !!before && before === snapshot
    const lockedRoots = this._lockedRoots(req)
    const withinScope = scope !== '/'

    const hits = []
    let total = 0
    for (const item of snapshot.items) {
      if (withinScope && item.p !== scope && !item.p.startsWith(prefix)) continue
      if (item.h && !includeHidden) continue
      // 权限判断先于计数：否则「总共有 N 个结果」会泄露加密目录里的文件数量
      if (lockedRoots.length && this._underLocked(item.p, lockedRoots)) continue
      const score = scoreName(item.n, needle)
      if (!score) continue
      total++
      if (hits.length < MATCH_MAX_ITEMS) hits.push({ item, score })
    }

    hits.sort((a, b) =>
      b.score - a.score ||
      b.item.d - a.item.d ||
      a.item.n.length - b.item.n.length ||
      b.item.m - a.item.m ||
      a.item.p.localeCompare(b.item.p, 'zh-CN', { numeric: true })
    )

    const items = hits.slice(0, max).map(({ item, score }) => {
      const idx = item.n.toLowerCase().indexOf(needle)
      return {
        path: item.p,
        name: item.n,
        parent: parentOf(item.p),
        isDir: !!item.d,
        kind: kindOf(item.n, !!item.d),
        size: item.s,
        sizeLabel: item.d ? '-' : formatSize(item.s),
        mtime: item.m ? new Date(item.m).toISOString() : null,
        score,
        // 只有连续命中才有可高亮的区间；子序列命中的位置不连续，交给前端整名展示
        matchStart: idx,
        matchLength: idx >= 0 ? needle.length : 0
      }
    })

    return {
      query,
      scope,
      total,
      returned: items.length,
      items,
      // partial=true 表示扫描未跑完（超时或超过条目上限），结果可能不完整
      partial: snapshot.partial,
      scanned: snapshot.items.length,
      cached,
      elapsed: Date.now() - started
    }
  }
}
