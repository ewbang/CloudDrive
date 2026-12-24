/**
 * 全局搜索控制器：把查询请求转交给 SearchService，并提供手动失效快照的入口。
 * 真正的扫描 / 内存快照 / 权限过滤逻辑都在 search.service.js 里。
 */
export function createSearchController(ctx) {
  return {
    search(req, res) {
      return ctx.search.search(req.query, req).then(data => res.json(data))
    },
    /** 手动让快照失效：文件增删改后前端可立即刷新，不必等 TTL。 */
    invalidate(req, res) {
      ctx.search.invalidate()
      res.json({ ok: true })
    }
  }
}
