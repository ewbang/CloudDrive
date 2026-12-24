/**
 * 生成一个多页测试 PDF（纯手写 PDF 结构，不依赖第三方库）。
 * 仅用于验证预览的滚动加载、跳页与缩放，验证后应删除产物。
 */
import fs from 'node:fs'

const PAGES = 6
const W = 595, H = 842

const objects = []           // { id, body }
const add = body => { objects.push(body); return objects.length }

const catalogId = add('PENDING')   // 占位，稍后回填
const pagesId = add('PENDING')

const fontId = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')

const pageIds = []
for (let i = 1; i <= PAGES; i++) {
  const text = [
    `BT /F1 56 Tf 60 ${H - 140} Td (Page ${i} of ${PAGES}) Tj ET`,
    `BT /F1 20 Tf 60 ${H - 190} Td (CloudDrive PDF preview test) Tj ET`,
    `1 0 0 RG 3 w 60 120 475 560 re S`,
    `0.9 0.9 0.95 rg 60 120 475 560 re f`,
    `0.2 0.4 0.9 rg 80 ${140 + (i - 1) * 80} 434 48 re f`
  ].join('\n')
  const contentId = add(`<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`)
  pageIds.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`))
}

objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`
objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${PAGES} >>`

// 组装并按偏移生成 xref
let pdf = '%PDF-1.4\n'
const offsets = []
objects.forEach((body, i) => {
  offsets.push(Buffer.byteLength(pdf))
  pdf += `${i + 1} 0 obj\n${body}\nendobj\n`
})
const xrefStart = Buffer.byteLength(pdf)
pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
for (const off of offsets) pdf += `${String(off).padStart(10, '0')} 00000 n \n`
pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`

const out = process.argv[2] || 'data/multipage-test.pdf'
fs.writeFileSync(out, Buffer.from(pdf, 'latin1'))
console.log('已生成', out, fs.statSync(out).size, 'bytes, 页数', PAGES)
