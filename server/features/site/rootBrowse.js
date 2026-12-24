/**
 * 「根路径」选择器（云端目录浏览）的厂商实现。
 *
 * 云存储上通常已经有一堆文件夹，让用户手打对象前缀既容易错、也不知道有没有打对。
 * 这里提供「像文件管理器一样逐层浏览桶内目录」的能力：只列当前层的子目录 + 文件数，
 * 不递归、不读内容，因此一次请求最多 1 个分页，代价很低。
 *
 * 四个后端的数据形态不同（OSS 前缀、COS CommonPrefixes、七牛 commonPrefixes、
 * 又拍云真实目录），统一收敛成：
 *   { dirs: [{ name, path }], files: Number, truncated: Boolean }
 * 其中 path 是「桶内相对目录」，不带首尾斜杠，可直接写回配置的 prefix。
 */

import { BadRequestError } from '../../core/errors.js'

/** 单层最多回传的子目录数，避免一次渲染上千个条目 */
const MAX_DIRS = 500

/** 浏览结果里 dirs / files 的公共收尾：截断 + 排序，让中文目录也按拼音稳定排列。 */
function shape(dirs, files, truncated) {
  const seen = new Set()
  const out = []
  for (const d of dirs) {
    const name = String(d || '').trim()
    if (!name || name.includes('/') || name === '.' || name === '..' || seen.has(name)) continue
    seen.add(name)
    out.push(name)
  }
  out.sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }))
  return {
    dirs: out.slice(0, MAX_DIRS),
    files: Number(files) || 0,
    truncated: !!truncated || out.length > MAX_DIRS
  }
}

/** 目录浏览：把「当前目录」拼成厂商需要的列举前缀。 */
function dirPrefix(path) {
  const p = String(path || '').replace(/^\/+|\/+$/g, '')
  return p ? p + '/' : ''
}

/** 把子目录名拼回完整路径，供「选择此文件夹」直接写回配置。 */
export function childPath(path, name) {
  const p = String(path || '').replace(/^\/+|\/+$/g, '')
  return p ? `${p}/${name}` : String(name)
}

/** 阿里云 OSS：listV2 + delimiter='/'，prefixes 是本层子目录。 */
export async function browseOss(client, path) {
  const prefix = dirPrefix(path)
  const res = await client.listV2({ prefix, delimiter: '/', 'max-keys': 1000 }, { timeout: 20000 })
  const dirs = (res?.prefixes || []).map(p => String(p).slice(prefix.length).replace(/\/$/, ''))
  const files = (res?.objects || []).filter(o => o?.name && o.name !== prefix).length
  // requestId 顺带给出去：连接测试把它回显给用户，排查工单时能直接定位请求
  return { ...shape(dirs, files, res?.isTruncated), requestId: res?.res?.headers?.['x-oss-request-id'] || null }
}

/** 腾讯云 COS：getBucket + Delimiter='/'，CommonPrefixes 是本层子目录。 */
export function browseCos(client, settings, path) {
  const prefix = dirPrefix(path)
  return new Promise((resolve, reject) => {
    client.getBucket(
      { Bucket: settings.bucket, Region: settings.region, Prefix: prefix, Delimiter: '/', MaxKeys: 1000 },
      (err, data) => {
        if (err) { reject(err); return }
        const dirs = (data?.CommonPrefixes || []).map(cp => String(cp?.Prefix || '').slice(prefix.length).replace(/\/$/, ''))
        const files = (data?.Contents || []).filter(o => o?.Key !== prefix).length
        resolve({
          ...shape(dirs, files, String(data?.IsTruncated) === 'true'),
          requestId: data?.headers?.['x-cos-request-id'] || null
        })
      }
    )
  })
}

/** 七牛 KODO：/list + delimiter='/', commonPrefixes 是本层子目录。 */
export async function browseKodo(client, path) {
  const prefix = dirPrefix(path)
  const r = await client.list({ prefix, delimiter: '/', limit: 1000 })
  const dirs = (r?.prefixes || []).map(p => String(p).slice(prefix.length).replace(/\/$/, ''))
  const files = (r?.items || []).filter(o => o?.name !== prefix).length
  return shape(dirs, files, !!r?.marker)
}

/** 又拍云 USS：目录是真实对象，列一层即可，folder 类型就是子目录。 */
export async function browseUss(client, path) {
  const { entries, next } = await client.listDir(dirPrefix(path))
  const dirs = (entries || []).filter(e => e.isDir).map(e => e.name)
  const files = (entries || []).filter(e => !e.isDir).length
  return shape(dirs, files, !!next)
}

/**
 * 统一把浏览结果补上完整路径，并把「空目录」翻译成人话。
 * UI 只需要渲染 dirs / files，文案则由这里给出，避免四个面板各写一套。
 */
export function describeBrowse(path, result) {
  const p = String(path || '').replace(/^\/+|\/+$/g, '')
  return {
    path: p,
    dirs: (result.dirs || []).map(name => ({ name, path: childPath(p, name) })),
    files: result.files || 0,
    truncated: !!result.truncated,
    empty: !(result.dirs || []).length && !result.files
  }
}

/** 浏览参数校验：路径必须已经过 normalizeRootPath，这里只挡明显的非法输入。 */
export function assertBrowsePath(path) {
  const p = String(path || '')
  if (p.length > 512) throw new BadRequestError('路径过长')
  if (/[\\\u0000-\u001f]/.test(p)) throw new BadRequestError('路径包含非法字符')
  return p
}
