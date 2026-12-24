/**
 * 「根路径」（对象前缀 / prefix）回归。
 *
 * 目标是证明一件事：把云端某个已有文件夹指定为网盘根目录之后，
 * 列举、读取、写入、新建、删除、扫描全都落在这个文件夹之内，
 * 既不会漏掉前缀、也不会把前缀暴露到网盘路径里。
 *
 * 覆盖三层：
 *   1. normalizeRootPath —— 各种脏写法的归一化与拒绝；
 *   2. ObjectStorageAdapter —— KODO / USS 共用的骨架，用内存假后端跑真实调用链；
 *   3. OSS / COS 适配器的 key 映射（纯函数，不发网络请求）。
 *
 * 运行：node scripts/check-root-path.mjs
 * 不需要真实云账号、不产生外网流量。
 */
import { ObjectStorageAdapter } from '../server/storage/providers/ObjectStorageAdapter.js'
import { OssAdapter } from '../server/storage/OssAdapter.js'
import { CosAdapter } from '../server/storage/CosAdapter.js'
import { normalizeRootPath } from '../server/utils/virtualPath.js'
import { mimeOf } from '../server/utils/helpers.js'

const checks = []
function check(name, ok, extra = '') {
  checks.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`)
}
function throws(fn) {
  try { fn(); return false } catch { return true }
}

/* ---------------- 1. 归一化 ---------------- */
console.log('\n== normalizeRootPath ==')
const normCases = [
  ['', ''],
  ['   ', ''],
  ['/', ''],
  ['photos', 'photos'],
  ['photos/', 'photos'],
  ['/photos/2024/', 'photos/2024'],
  ['photos//2024', 'photos/2024'],
  ['photos\\2024', 'photos/2024'],
  ['  photos / 2024  ', 'photos/2024'],
  ['/a/b/c/', 'a/b/c']
]
for (const [input, expected] of normCases) {
  const got = normalizeRootPath(input)
  check(`${JSON.stringify(input)} → ${JSON.stringify(expected)}`, got === expected, got === expected ? '' : `实际 ${JSON.stringify(got)}`)
}
check('拒绝 ..', throws(() => normalizeRootPath('a/../b')))
check('拒绝纯 ..', throws(() => normalizeRootPath('..')))
check('拒绝超长路径', throws(() => normalizeRootPath('a'.repeat(513))))

/* ---------------- 2. 内存假后端 + 共用骨架 ---------------- */
/** 最小可用的对象存储：只实现 ObjectStorageAdapter 要求的 8 个厂商方法。 */
class MemoryAdapter extends ObjectStorageAdapter {
  constructor(mount) {
    super(mount, { storage: {} })
    this.objects = new Map()
    this.writeKeys = []
  }
  _ensure() {}
  async _listDir(dirPrefix) {
    const out = []
    const seen = new Set()
    for (const key of this.objects.keys()) {
      if (!key.startsWith(dirPrefix)) continue
      const rest = key.slice(dirPrefix.length)
      if (!rest) continue
      const slash = rest.indexOf('/')
      if (slash >= 0) {
        const name = rest.slice(0, slash)
        if (!name || seen.has(name)) continue
        seen.add(name)
        out.push({ name, key: dirPrefix + name + '/', isDir: true, size: 0, mtime: null, mime: '' })
        continue
      }
      if (rest.endsWith('/')) continue
      const v = this.objects.get(key)
      out.push({ name: rest, key, isDir: false, size: v.size, mtime: null, mime: mimeOf(rest) })
    }
    return out
  }
  async _listAll(prefix) {
    const out = []
    for (const [key, v] of this.objects) if (key.startsWith(prefix)) out.push({ name: key, size: v.size, mtime: null, mime: '' })
    return out
  }
  async _objectMeta(key) {
    const v = this.objects.get(key)
    return v ? { size: v.size, mtime: null, mime: mimeOf(key) } : null
  }
  async _readStream(key) {
    const v = this.objects.get(key)
    if (!v) throw new Error('not found')
    return { stream: v.data, partial: false }
  }
  async _writeObject(key, source) {
    this.writeKeys.push(key)
    const data = source.buffer
      ? Buffer.from(source.buffer)
      : await (async () => {
          const chunks = []
          for await (const c of source.file ? [] : source.stream) chunks.push(Buffer.from(c))
          return Buffer.concat(chunks)
        })()
    this.objects.set(key, { data, size: data.length })
  }
  async _deleteKeys(keys) {
    for (const k of keys) this.objects.delete(k)
  }
  async _copyKeys(pairs) { for (const [from, to] of pairs) { const v = this.objects.get(from); if (v) this.objects.set(to, v) } }
  async _mkdirKey(dirPrefix) { this.objects.set(dirPrefix, { data: Buffer.alloc(0), size: 0 }) }
  async presignedUrl() { return null }
}

console.log('\n== ObjectStorageAdapter · 根路径 photos/2024 ==')
const P = 'photos/2024'
const a = new MemoryAdapter({ path: '/kodo', type: 'kodo', prefix: P })
a.objects.set('photos/2024/a.txt', { data: Buffer.from('hello'), size: 5 })
a.objects.set('photos/2024/sub/b.txt', { data: Buffer.from('inner'), size: 5 })
a.objects.set('photos/2023/old.txt', { data: Buffer.from('other'), size: 5 })
a.objects.set('other/root.txt', { data: Buffer.from('other'), size: 5 })

check('_key 拼上前缀', a._key('/a.txt') === 'photos/2024/a.txt', a._key('/a.txt'))
check('_dirPrefix 根 = 前缀/', a._dirPrefix('/') === 'photos/2024/', a._dirPrefix('/'))
check('_dirPrefix 子目录', a._dirPrefix('/sub') === 'photos/2024/sub/', a._dirPrefix('/sub'))
check('_dirPrefix 容忍结尾斜杠', a._dirPrefix('/sub/') === 'photos/2024/sub/')
check('_toVirtual 去掉前缀', a._toVirtual('photos/2024/sub/b.txt') === '/sub/b.txt', a._toVirtual('photos/2024/sub/b.txt'))
check('_toVirtual 不误伤同名前缀', a._toVirtual('photos/2024x/y.txt') === '/photos/2024x/y.txt', a._toVirtual('photos/2024x/y.txt'))

const rootList = await a.list('/')
check('根目录只看到前缀内的条目', rootList.length === 2 && rootList.every(e => !e.name.includes('2023') && !e.name.includes('root')),
  rootList.map(e => e.name + (e.isDir ? '/' : '')).join(' '))
check('根目录虚拟路径不含前缀', rootList.every(e => !e.path.includes('photos')), rootList.map(e => e.path).join(' '))
// 目录条目的虚拟路径与 OSS / COS 适配器保持一致：结尾带斜杠
check('根目录能识别子文件夹', rootList.some(e => e.isDir && e.name === 'sub' && e.path === '/sub/'),
  rootList.map(e => `${e.name}=${e.path}`).join(' '))

const subList = await a.list('/sub')
check('子目录列举正确', subList.length === 1 && subList[0].name === 'b.txt' && subList[0].path === '/sub/b.txt')

check('stat 根目录永远是目录', (await a.stat('/'))?.isDir === true)
const st = await a.stat('/a.txt')
check('stat 文件命中前缀内的对象', !!st && st.isDir === false && st.size === 5)

const read = await a.read('/a.txt')
const readText = Buffer.concat([].concat(await (async () => { const out = []; for await (const c of read.stream) out.push(Buffer.from(c)); return out })())).toString()
check('read 读到的是前缀内的内容', readText === 'hello' && read.total === 5, readText)

await a.writeBuffer('/new.txt', Buffer.from('abc'), { overwrite: false })
check('写文件落在根路径下', a.objects.has('photos/2024/new.txt') && a.writeKeys.at(-1) === 'photos/2024/new.txt', a.writeKeys.join(','))
check('写文件不会写到桶根', !a.objects.has('new.txt'))

await a.mkdir('/tmpdir')
check('新建文件夹落在根路径下', a.objects.has('photos/2024/tmpdir/'))

const scanned = []
for await (const item of a.scan('/')) scanned.push(item)
const scanPaths = scanned.map(i => i.rel)
check('scan 路径已剥离前缀', scanPaths.every(p => !p.startsWith('/photos')), scanPaths.join(' '))
check('scan 覆盖文件与目录', scanPaths.includes('/a.txt') && scanPaths.includes('/sub') && scanPaths.includes('/sub/b.txt'), scanPaths.join(' '))
check('scan 不越界到其它前缀', !scanPaths.some(p => p.includes('2024x')), scanPaths.join(' '))

await a.remove('/new.txt')
check('删除按前缀内的 key 执行', !a.objects.has('photos/2024/new.txt'))
check('删除不误删桶根同名对象', a.objects.has('photos/2023/old.txt'))

console.log('\n== 空前缀（保持原行为） ==')
const b = new MemoryAdapter({ path: '/oss', type: 'oss', prefix: '' })
b.objects.set('a.txt', { data: Buffer.from('x'), size: 1 })
check('无前缀时 key 不变', b._key('/a.txt') === 'a.txt', b._key('/a.txt'))
check('无前缀时虚拟路径不变', b._toVirtual('a.txt') === '/a.txt')
check('无前缀时能列出桶根', (await b.list('/')).some(e => e.name === 'a.txt'))

/* ---------------- 3. OSS / COS 的 key 映射 ---------------- */
console.log('\n== OSS / COS key 映射 ==')
const oss = new OssAdapter({ path: '/oss', type: 'oss', bucket: 'b', endpoint: 'e', accessKeyId: 'k', accessKeySecret: 's', prefix: 'photos/2024' }, {})
check('OSS _key 带前缀', oss._key('/a.txt') === 'photos/2024/a.txt', oss._key('/a.txt'))
check('OSS _dirPrefix 根', oss._dirPrefix('/') === 'photos/2024/', oss._dirPrefix('/'))
check('OSS _toVirtual 去前缀', oss._toVirtual('photos/2024/a.txt') === '/a.txt')

const cos = new CosAdapter({ path: '/cos', type: 'cos', bucket: 'b-1250000000', region: 'ap-guangzhou', secretId: 'i', secretKey: 'k', prefix: 'photos/2024' }, {})
check('COS _key 带前缀', cos._key('/a.txt') === 'photos/2024/a.txt', cos._key('/a.txt'))
check('COS _dirPrefix 子目录', cos._dirPrefix('/sub') === 'photos/2024/sub/', cos._dirPrefix('/sub'))
check('COS _toVirtual 去前缀', cos._toVirtual('photos/2024/sub/b.txt') === '/sub/b.txt')

/* ---------------- 汇总 ---------------- */
const failed = checks.filter(c => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
if (failed.length) {
  console.log('失败项：')
  for (const f of failed) console.log(' - ' + f.name)
  process.exit(1)
}
console.log('根路径回归全部通过')
