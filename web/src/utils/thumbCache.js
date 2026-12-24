import { rawBlob } from '../api/index.js'

/**
 * 网格视图图片缩略图：懒加载 + 并发限制 + 全局缓存。
 * 同一张图在列表/画廊切换、目录往返时不会重复请求，缓存超过上限后回收最旧项。
 */
const MAX_CACHE = 240
const cache = new Map()        // path -> blob URL（'' 表示加载失败）
const pending = new Map()      // path -> 回调数组
const order = []               // 待加载的 path 队列
const subscribers = new Map()  // element -> 回调
let active = 0

const io = typeof IntersectionObserver !== 'undefined'
  ? new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        const cb = subscribers.get(entry.target)
        const path = entry.target.dataset.thumbPath
        if (cb && path) request(path, cb)
        io.unobserve(entry.target)
      }
    }, { rootMargin: '220px' })
  : null

function request(path, cb) {
  if (!path) return
  if (cache.has(path)) { cb(cache.get(path)); return }
  if (pending.has(path)) { pending.get(path).push(cb); return }
  pending.set(path, [cb])
  order.push(path)
  pump()
}

async function pump() {
  while (active < 3 && order.length) {
    const path = order.shift()
    const callbacks = pending.get(path) || []
    pending.delete(path)
    active++
    let url = ''
    try { url = await rawBlob(path, { thumb: true }) }
    catch { url = '' }
    cache.set(path, url)
    if (cache.size > MAX_CACHE) {
      const oldest = cache.keys().next().value
      const stale = cache.get(oldest)
      if (stale) URL.revokeObjectURL(stale)
      cache.delete(oldest)
      if (oldest === path) url = '' // 极端情况下刚写入即被回收
    }
    for (const cb of callbacks) { try { cb(url) } catch { /* 组件已卸载 */ } }
    active--
  }
}

export function observeThumb(el, path, cb) {
  if (!el || !path) return
  if (!io) { request(path, cb); return }
  el.dataset.thumbPath = path
  subscribers.set(el, cb)
  io.observe(el)
}

export function unobserveThumb(el) {
  if (!el) return
  if (io) io.unobserve(el)
  subscribers.delete(el)
}
