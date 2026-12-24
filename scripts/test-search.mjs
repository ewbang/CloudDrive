/**
 * 全局搜索单元测试：只验证搜索服务自身的匹配、排序、权限与隐藏过滤逻辑，
 * 不依赖真实存储后端（用假 ctx 提供固定数据集）。
 * 运行：node scripts/test-search.mjs
 */
import { initConfig } from '../server/config/index.js'
import { SearchService } from '../server/features/search/search.service.js'

// 搜索服务通过 getConfig() 读取隐藏文件规则，这里做一次配置初始化
initConfig()

let pass = 0
let fail = 0
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name} ${extra}`) }
}

const DATA = [
  { path: '/', name: '', isDir: true },
  { path: '/报告', name: '报告', isDir: true },
  { path: '/报告/年度报告.pdf', name: '年度报告.pdf', isDir: false, size: 2048, mtime: new Date('2026-01-02') },
  { path: '/报告/报告.pdf', name: '报告.pdf', isDir: false, size: 1024, mtime: new Date('2026-03-04') },
  { path: '/机密', name: '机密', isDir: true },
  { path: '/机密/报告-机密.pdf', name: '报告-机密.pdf', isDir: false, size: 999, mtime: null },
  { path: '/机密/子目录', name: '子目录', isDir: true },
  { path: '/机密/子目录/报告-深层.txt', name: '报告-深层.txt', isDir: false, size: 10, mtime: null },
  { path: '/.git', name: '.git', isDir: true },
  { path: '/.git/config', name: 'config', isDir: false, size: 5, mtime: null },
  { path: '/隐藏项', name: '隐藏项', isDir: true },
  { path: '/隐藏项/报告-隐藏.pdf', name: '报告-隐藏.pdf', isDir: false, size: 7, mtime: null }
]

function makeCtx({ encrypted = [], hidden = [], unlocked = [] } = {}) {
  return {
    dataRevision: 1,
    router: {
      dataRevision: 1,
      async *scan() { for (const e of DATA) yield e }
    },
    meta: {
      listEncrypted: () => encrypted,
      hiddenList: () => hidden
    },
    auth: { foldersFromCookie: req => (req?.unlocked || unlocked) }
  }
}

async function main() {
  console.log('\n【匹配与排序】')
  {
    const ctx = makeCtx()
    const svc = new SearchService(ctx)
    const r = await svc.search({ q: '报告' }, {})
    ok('命中 6 个（.git 内文件因不含关键词自然不命中）', r.total === 6, `实得 ${r.total}: ${r.items.map(i => i.name)}`)
    ok('全等的文件夹「报告」排第一', r.items[0]?.name === '报告', r.items.map(i => i.name).join(','))
    ok('短名「报告.pdf」排在「年度报告.pdf」前', r.items.findIndex(i => i.name === '报告.pdf') < r.items.findIndex(i => i.name === '年度报告.pdf'))
    ok('包含「报告」的文件夹也被搜到', r.items.some(i => i.isDir && i.name === '报告'))
    ok('matchStart 指向连续命中位置', r.items.find(i => i.name === '年度报告.pdf')?.matchStart === 2)
  }

  {
    const svc = new SearchService(makeCtx())
    const exact = await svc.search({ q: '报告.pdf' }, {})
    ok('全等匹配排第一', exact.items[0]?.name === '报告.pdf')
    const prefix = await svc.search({ q: '年度' }, {})
    ok('前缀匹配可命中', prefix.items[0]?.name === '年度报告.pdf')
    const upper = await svc.search({ q: 'REPORT' }, {})
    ok('无匹配返回空而非报错', upper.total === 0 && upper.items.length === 0)
  }

  console.log('\n【加密目录权限】')
  {
    const svc = new SearchService(makeCtx({ encrypted: ['/机密'] }))
    const r = await svc.search({ q: '报告' }, { unlocked: [] })
    ok('未解锁时看不到加密目录内的文件', !r.items.some(i => i.path.startsWith('/机密')), r.items.map(i => i.path).join(','))
    ok('未解锁时看不到加密目录本身', !r.items.some(i => i.path === '/机密'))
    ok('total 不把加密项计入（不泄露数量）', r.total === 4, `实得 ${r.total}`)
  }
  {
    const svc = new SearchService(makeCtx({ encrypted: ['/机密'] }))
    const r = await svc.search({ q: '报告' }, { unlocked: ['/机密'] })
    ok('解锁后能看到加密目录内文件', r.items.some(i => i.path === '/机密/报告-机密.pdf'))
    ok('解锁后 total 包含加密项', r.total === 6, `实得 ${r.total}`)
  }
  {
    const svc = new SearchService(makeCtx({ encrypted: ['/机密', '/机密/子目录'] }))
    const r = await svc.search({ q: '报告' }, { unlocked: ['/机密'] })
    ok('已解锁父目录但子目录单独加密时仍按现有语义放行', r.items.some(i => i.path === '/机密/子目录/报告-深层.txt'))
  }

  console.log('\n【隐藏项】')
  {
    const svc = new SearchService(makeCtx({ hidden: ['/隐藏项'] }))
    const r = await svc.search({ q: '报告' }, {})
    ok('自定义隐藏目录内的文件默认不出现', !r.items.some(i => i.path.startsWith('/隐藏项')))
    const r2 = await svc.search({ q: '报告', showHidden: '1' }, {})
    ok('showHidden=1 时隐藏项出现', r2.items.some(i => i.path === '/隐藏项/报告-隐藏.pdf'))
  }
  {
    const svc = new SearchService(makeCtx())
    const r = await svc.search({ q: 'config' }, {})
    ok('.git 等隐藏正则目录内的文件不出现', r.total === 0, `实得 ${r.total}`)
  }

  console.log('\n【范围限定与边界】')
  {
    const svc = new SearchService(makeCtx())
    const all = await svc.search({ q: '报告', path: '/' }, {})
    const scoped = await svc.search({ q: '报告', path: '/报告' }, {})
    ok('path 限定只搜该目录子树', scoped.items.every(i => i.path === '/报告' || i.path.startsWith('/报告/')))
    ok('限定后结果数少于全量', scoped.total < all.total)
    const limited = await svc.search({ q: '报告', limit: 1 }, {})
    ok('limit 生效且 total 仍为全量', limited.items.length === 1 && limited.total === all.total)
  }
  {
    const svc = new SearchService(makeCtx())
    let code = ''
    try { await svc.search({ q: '   ' }, {}) } catch (err) { code = err.code }
    ok('空白关键词被拒绝', code === 'BAD_REQUEST', code)
    try { code = ''; await svc.search({ q: 'x'.repeat(101) }, {}) } catch (err) { code = err.code }
    ok('超长关键词被拒绝', code === 'BAD_REQUEST', code)
  }

  console.log('\n【快照与失效】')
  {
    const ctx = makeCtx()
    const svc = new SearchService(ctx)
    const first = await svc.search({ q: '报告' }, {})
    const second = await svc.search({ q: '报告' }, {})
    ok('第二次命中快照', second.cached === true && first.cached === false)
    ctx.router.dataRevision = 2
    const third = await svc.search({ q: '报告' }, {})
    ok('数据版本变化后重建快照', third.cached === false)
    const t = Date.now()
    await svc.search({ q: '报告' }, {})
    ok('热查询在 50ms 内返回', Date.now() - t < 50, `${Date.now() - t}ms`)
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`)
  process.exit(fail ? 1 : 0)
}

main().catch(err => { console.error(err); process.exit(1) })
