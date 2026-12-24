/**
 * 把 pdf.js 的静态资源同步到 web/public/pdfjs/。
 *
 * 为什么需要：
 * - standard_fonts：PDF 未内嵌字体时（Word 导出、不少国产工具生成的 PDF），
 *   pdf.js 要用这 16 个标准字体来绘制文字；缺失时文字会整段不显示。
 * - cmaps：中文/日文/韩文 PDF 的字符映射表；缺失时非嵌入字体的中文会变乱码或空白。
 *
 * 这两个目录随 pdfjs-dist 版本变化，所以不手工拷贝，构建前同步一次。
 * 运行：node scripts/copy-pdfjs-assets.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const src = path.join(root, 'web/node_modules/pdfjs-dist')
const dest = path.join(root, 'web/public/pdfjs')

if (!fs.existsSync(src)) {
  console.error('未找到 pdfjs-dist，请先在 web/ 下执行 npm install')
  process.exit(1)
}

let total = 0
for (const dir of ['standard_fonts', 'cmaps']) {
  const from = path.join(src, dir)
  const to = path.join(dest, dir)
  fs.rmSync(to, { recursive: true, force: true })
  fs.mkdirSync(to, { recursive: true })
  const files = fs.readdirSync(from)
  for (const f of files) {
    fs.copyFileSync(path.join(from, f), path.join(to, f))
    total++
  }
  console.log(`同步 ${dir}: ${files.length} 个文件`)
}
console.log(`完成，共 ${total} 个文件 → web/public/pdfjs/`)
