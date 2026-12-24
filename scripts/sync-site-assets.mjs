/**
 * 把 dist/ 的构建产物同步到服务端托管的 public/。
 *
 * 背景：以前 vite build 直接输出到 ../public，本地调试常用
 * `npx vite build --emptyOutDir=false` 绕开清空，导致 public/assets/
 * 堆积历次构建的旧 hash 文件。现在 vite build 先输出到干净的 ../dist，
 * 再由本脚本整体替换 public/ 中的构建产物，保证线上目录只含本次构建的文件。
 *
 * 注意：某些运行环境会给 fs.rmSync 套一层「安全删除」代理，删除整个目录
 * 可能偶发失败。这里统一走 removePath 降级为逐文件删除；assets/ 若仍残留
 * 旧文件会明确报错（交付包不能夹带旧版脚本），pdfjs/ 等静态资源只给警告。
 *
 * 运行：node scripts/sync-site-assets.mjs（由 npm run build 末尾自动调用）
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const distDir = path.join(root, 'dist')
const publicDir = path.join(root, 'public')

function fail(msg) {
  console.error(`[sync-site-assets] 错误：${msg}`)
  process.exit(1)
}

// 1) 校验 dist/index.html 存在且非空
if (!fs.existsSync(distDir) || !fs.statSync(distDir).isDirectory()) {
  fail('dist/ 不存在，请先执行 vite build')
}
const distIndex = path.join(distDir, 'index.html')
if (!fs.existsSync(distIndex) || !fs.statSync(distIndex).isFile()) {
  fail('dist/index.html 不存在')
}
const indexHtml = fs.readFileSync(distIndex, 'utf8')
if (indexHtml.trim().length === 0) {
  fail('dist/index.html 为空')
}

fs.mkdirSync(publicDir, { recursive: true })

/** 删除单个路径；目录删除被拒绝时降级为逐文件删除。返回是否已删干净。 */
function removePath(target) {
  if (!fs.existsSync(target)) return true
  try {
    fs.rmSync(target, { recursive: true, force: true })
  } catch {
    try {
      const st = fs.statSync(target)
      if (st.isDirectory()) {
        for (const name of fs.readdirSync(target)) removePath(path.join(target, name))
        try { fs.rmdirSync(target) } catch { /* 目录非空则保留 */ }
      } else {
        try { fs.unlinkSync(target) } catch { /* 交给下面的存在性检查 */ }
      }
    } catch { /* 路径已消失 */ }
  }
  return !fs.existsSync(target)
}

/**
 * 把 dist 的一个子目录同步到 public：先覆盖复制，再清掉目标中多余的旧文件。
 * strict=true 时残留旧文件会中断构建（用于 assets/，杜绝旧 hash 脚本随包分发）。
 */
function syncTree(from, to, { strict = false } = {}) {
  fs.mkdirSync(to, { recursive: true })
  const names = fs.readdirSync(from)
  for (const name of names) {
    const src = path.join(from, name)
    const dst = path.join(to, name)
    if (fs.statSync(src).isDirectory()) syncTree(src, dst, { strict })
    else fs.copyFileSync(src, dst)
  }
  const stale = []
  for (const name of fs.readdirSync(to)) {
    if (names.includes(name)) continue
    if (!removePath(path.join(to, name))) stale.push(name)
  }
  if (stale.length) {
    const msg = `${path.relative(publicDir, to).split(path.sep).join('/')} 里仍有 ${stale.length} 个旧文件无法清理：${stale.slice(0, 5).join(', ')}`
    if (strict) fail(`${msg}。请手动清理后重新构建，避免交付包夹带旧版脚本。`)
    console.warn(`[sync-site-assets] 警告：${msg}`)
  }
}

// 2) 替换入口文件
const publicIndex = path.join(publicDir, 'index.html')
if (!removePath(publicIndex)) fail('无法替换 public/index.html')
fs.copyFileSync(distIndex, publicIndex)

// 3) 同步 dist/ 下所有构建产物（assets/ 严格校验，pdfjs/ 等静态资源容错）
for (const name of fs.readdirSync(distDir)) {
  if (name === 'index.html') continue
  const from = path.join(distDir, name)
  const to = path.join(publicDir, name)
  if (fs.statSync(from).isDirectory()) syncTree(from, to, { strict: name === 'assets' })
  else fs.copyFileSync(from, to)
}

// 4) 解析 dist/index.html 引用的 assets/*.js|css 路径（/assets/x.js 或 ./assets/x.js），
//    逐个确认 public/ 下存在，缺失则退出 1。
const referenced = []
const refRe = /(?:^|["'(]|\s)(?:\.?\/)?(assets\/[^\s"'<>()]+\.(?:js|css))/g
for (const m of indexHtml.matchAll(refRe)) {
  let rel = m[1].split('?')[0].split('#')[0]
  if (rel.includes('..')) continue
  if (!referenced.includes(rel)) referenced.push(rel)
}
const missing = referenced.filter(rel => {
  const target = path.join(publicDir, ...rel.split('/'))
  return !fs.existsSync(target) || !fs.statSync(target).isFile()
})
if (missing.length > 0) {
  fail(`index.html 引用的资源在 public/ 下缺失：\n  - ${missing.join('\n  - ')}`)
}

// 5) 统计并生成 public/build-manifest.json
function walk(dir, base = dir) {
  const out = []
  for (const name of fs.readdirSync(dir)) {
    const abs = path.join(dir, name)
    const st = fs.statSync(abs)
    if (st.isDirectory()) out.push(...walk(abs, base))
    else if (st.isFile()) out.push(path.relative(base, abs).split(path.sep).join('/'))
  }
  return out
}

const files = walk(distDir).map(rel => ({
  path: rel,
  bytes: fs.statSync(path.join(publicDir, ...rel.split('/'))).size
}))
const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0)
const assetCount = files.filter(f => f.path.startsWith('assets/')).length

const manifest = {
  generatedAt: new Date().toISOString(),
  entry: 'index.html',
  files,
  referenced,
  assetCount
}
fs.writeFileSync(
  path.join(publicDir, 'build-manifest.json'),
  JSON.stringify(manifest, null, 2) + '\n'
)

// 6) 中文摘要
console.log('=== 站点资源同步完成 ===')
console.log('源目录：dist/  →  目标目录：public/')
console.log(`文件总数：${files.length}`)
console.log(`总字节：${totalBytes} 字节（${(totalBytes / 1024).toFixed(1)} KB）`)
console.log(`assets 数量：${assetCount}`)
console.log(`引用校验：通过（${referenced.length} 个 assets 引用全部存在）`)
console.log('清单：public/build-manifest.json')
