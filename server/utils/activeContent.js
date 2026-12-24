/**
 * 活动内容识别：这些类型一旦被浏览器按同源文档渲染，文件里的脚本就能读写本站
 * 的 localStorage / Cookie 并调用管理 API（存储型 XSS）。网盘文件来自匿名用户
 * 上传与第三方云存储，不能按「用户自己的文件」信任。
 *
 * 判断同时看扩展名与 MIME：扩展名决定 URL 直链的渲染方式，MIME 决定服务端
 * 流式响应送出的 Content-Type；任一命中都按附件处理。
 */
const ACTIVE_EXT = new Set([
  'html', 'htm', 'xhtml', 'shtml', 'svg', 'svgz', 'xml', 'xsl', 'xslt', 'xsd', 'dtd',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'css',
  'php', 'php3', 'php4', 'php5', 'php7', 'phtml', 'jsp', 'jspx', 'asp', 'aspx', 'ashx',
  'hta', 'vbs', 'vbe', 'swf', 'xap', 'htmlx'
])

const ACTIVE_MIME = new Set([
  'text/html', 'application/xhtml+xml', 'image/svg+xml', 'image/svg+xml',
  'application/xml', 'text/xml', 'application/xslt+xml',
  'application/javascript', 'text/javascript', 'application/ecmascript', 'text/ecmascript',
  'text/css', 'application/x-shockwave-flash', 'application/x-httpd-php',
  'application/x-msdownload'
])

export function isActiveContent(name = '', mime = '') {
  const ext = String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1]
  if (ext && ACTIVE_EXT.has(ext)) return true
  const type = String(mime || '').toLowerCase().split(';')[0].trim()
  return ACTIVE_MIME.has(type)
}
