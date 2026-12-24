#!/usr/bin/env node
/**
 * CDN 直链回归（域名规则 + 私有空间签名回退 + 真实接口）。
 *
 * 覆盖用户提出的两条规则：
 *   - 有自定义域名 → 用它代替厂商默认 CDN 域名（四家都验）
 *   - 本地存储 → 没有 CDN 直链，只有一条默认下载链接
 * 另外验证根路径 prefix、中文/空格/# 的对象 key 编码、私有空间自动改用签名地址。
 *
 * 运行：node scripts/check-cdn-link.mjs（接口部分需要本机 5052 服务）
 */
import fss from 'node:fs'
import path from 'node:path'
import { OssAdapter } from '../server/storage/OssAdapter.js'
import { CosAdapter } from '../server/storage/CosAdapter.js'
import { KodoAdapter } from '../server/storage/KodoAdapter.js'
import { UssAdapter } from '../server/storage/UssAdapter.js'
import { LocalAdapter } from '../server/storage/LocalAdapter.js'
import { DownloadLinksService } from '../server/features/share/downloadLinks.service.js'

const BASE = process.env.BASE_URL || 'http://localhost:5052'
const results = []
function check(name, ok, extra = '') {
  results.push({ name, ok: !!ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`)
}

function resolveDataRoot() {
  try {
    const env = fss.readFileSync(path.resolve('.env'), 'utf8')
    const m = /^\s*DATA_ROOT\s*=\s*(.+)$/m.exec(env)
    if (m) return path.resolve(m[1].trim().replace(/^["']|["']$/g, ''))
  } catch { /* 缺省值 */ }
  return path.resolve('clouddrive_data')
}

/* ---------------- 1. 四家域名规则 ---------------- */
const mount = (type, extra) => ({ path: '/' + type, type, prefix: 'pan', ...extra })
const cfg = {}

const oss = new OssAdapter(mount('oss', {
  bucket: 'mybkt', endpoint: 'oss-cn-hangzhou.aliyuncs.com', accessKeyId: 'x', accessKeySecret: 'y'
}), cfg)
const ossDefault = oss.cdnTarget('/a.txt')
check('OSS 无自定义域名时用 <Bucket>.<Endpoint>', ossDefault.url === 'https://mybkt.oss-cn-hangzhou.aliyuncs.com/pan/a.txt' && !ossDefault.customDomain, ossDefault.url)
oss.creds.domain = 'file.example.com'
const ossCustom = oss.cdnTarget('/a.txt')
check('OSS 自定义域名代替默认域名', ossCustom.url === 'https://file.example.com/pan/a.txt' && ossCustom.customDomain, ossCustom.url)
oss.creds.endpoint = 'mybkt.oss-cn-hangzhou.aliyuncs.com'
check('OSS Endpoint 已含 Bucket 时不重复拼接', oss.cdnTarget('/a.txt').domain === 'file.example.com' && new OssAdapter(mount('oss', { bucket: 'mybkt', endpoint: 'mybkt.oss-cn-hangzhou.aliyuncs.com', accessKeyId: 'x', accessKeySecret: 'y', domain: '' }), cfg).cdnTarget('/a.txt').domain === 'mybkt.oss-cn-hangzhou.aliyuncs.com')

const cos = new CosAdapter(mount('cos', { bucket: 'mybkt-125', region: 'ap-guangzhou', secretId: 'x', secretKey: 'y' }), cfg)
const cosDefault = cos.cdnTarget('/a.txt')
check('COS 无自定义域名时用 cos.<Region>.myqcloud.com', cosDefault.url === 'https://mybkt-125.cos.ap-guangzhou.myqcloud.com/pan/a.txt' && !cosDefault.customDomain, cosDefault.url)
cos.creds.domain = 'cdn.example.com'
check('COS 自定义域名代替默认域名', cos.cdnTarget('/a.txt').url === 'https://cdn.example.com/pan/a.txt' && cos.cdnTarget('/a.txt').customDomain)

const kodo = new KodoAdapter(mount('kodo', {
  bucket: 'sp', domain: 'abc.bkt.clouddn.com', accessKey: 'x', secretKey: 'y', publicAccess: false
}), cfg)
check('KODO 七牛测试域名算「默认域名」', kodo.cdnTarget('/a.txt').url === 'https://abc.bkt.clouddn.com/pan/a.txt' && !kodo.cdnTarget('/a.txt').customDomain)
kodo.creds.domain = 'cdn.example.com'
check('KODO 自定义 CDN 域名代替默认域名', kodo.cdnTarget('/a.txt').url === 'https://cdn.example.com/pan/a.txt' && kodo.cdnTarget('/a.txt').customDomain)

const uss = new UssAdapter(mount('uss', { service: 'svc', operator: 'op', password: 'pw' }), cfg)
const ussDefault = uss.cdnTarget('/a.txt')
check('USS 未绑定域名时用又拍默认域名', ussDefault.url === 'https://svc.b0.upaiyun.com/pan/a.txt' && !ussDefault.customDomain, ussDefault.url)
uss.creds.domain = 'cdn.example.com'
check('USS 自定义域名代替默认域名', uss.cdnTarget('/a.txt').url === 'https://cdn.example.com/pan/a.txt' && uss.cdnTarget('/a.txt').customDomain)

const encoded = oss.cdnTarget('/中文 目录/a b#1.txt')
check('对象 key 逐段编码且保留根路径 prefix', encoded.url === 'https://file.example.com/pan/%E4%B8%AD%E6%96%87%20%E7%9B%AE%E5%BD%95/a%20b%231.txt', encoded.url)
check('http 开关生效', (() => { const a = new KodoAdapter(mount('kodo', { bucket: 'sp', domain: 'cdn.example.com', accessKey: 'x', secretKey: 'y', secure: false }), cfg); return a.cdnTarget('/a.txt').url.startsWith('http://cdn.example.com/') })())

const local = new LocalAdapter({ path: '/', type: 'local', root: resolveDataRoot() }, cfg)
check('本地存储没有 CDN 直链', local.cdnTarget('/a.txt') === null)

/* ---------------- 2. 匿名 / 私有空间签名回退 ---------------- */
const fakeTarget = {
  url: 'https://private.example.com/pan/a.txt', domain: 'private.example.com',
  customDomain: true, provider: 'oss', providerName: '阿里云 OSS'
}
const fakeRepo = {
  stat: async () => ({ name: 'a.txt', isDir: false, size: 10 }),
  cdnTarget: () => fakeTarget,
  presignedUrl: async () => 'https://private.example.com/pan/a.txt?Expires=1&Signature=abc'
}
const realFetch = globalThis.fetch
try {
  globalThis.fetch = async () => ({ ok: true, body: { cancel: async () => {} } })
  const publicSvc = new DownloadLinksService({ repo: fakeRepo })
  const pub = await publicSvc.cdn('/oss/a.txt', { expiresIn: 3600 })
  check('公开空间返回不带签名的明文直链', pub.available && pub.signed === false && pub.url === fakeTarget.url && pub.expiresAt === null)
  check('公开空间说明使用自定义域名', /自定义域名/.test(pub.note), pub.note?.slice(0, 40))

  globalThis.fetch = async () => { throw new Error('403 private') }
  const privateSvc = new DownloadLinksService({ repo: fakeRepo })
  const priv = await privateSvc.cdn('/oss/a.txt', { expiresIn: 3600 })
  check('私有空间自动回退到签名直链', priv.available && priv.signed === true && /Signature=abc/.test(priv.url))
  check('签名直链带到期时间且不超过 7 天', !!priv.expiresAt && new Date(priv.expiresAt) - Date.now() <= 7 * 86400000 + 5000)

  const noSignRepo = { ...fakeRepo, presignedUrl: async () => null }
  const noneSvc = new DownloadLinksService({ repo: noSignRepo })
  const none = await noneSvc.cdn('/oss/a.txt', {})
  check('无法签发外链时给出可读原因', none.available === false && /匿名读取/.test(none.reason || ''))

  const localSvc = new DownloadLinksService({ repo: { stat: fakeRepo.stat, cdnTarget: () => null } })
  const loc = await localSvc.cdn('/a.txt', {})
  check('本地文件接口返回 available=false', loc.available === false && loc.provider === 'local')
} finally {
  globalThis.fetch = realFetch
}

/* ---------------- 3. 真实接口（可选） ---------------- */
let live = true
try {
  const cap = await realFetch(BASE + '/api/auth/captcha').then(r => r.json())
  const body = { username: 'admin', password: 'admin123' }
  if (cap.required && cap.devAnswer) { body.captchaId = cap.id; body.captchaCode = cap.devAnswer }
  const login = await realFetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  }).then(r => r.json())
  const H = { Authorization: 'Bearer ' + login.accessToken }
  const cdnGet = p => realFetch(BASE + '/api/share/cdn-link?path=' + encodeURIComponent(p), { headers: H }).then(r => r.json())
  const listGet = p => realFetch(BASE + '/api/files?path=' + encodeURIComponent(p), { headers: H }).then(r => r.json())

  // 本地文件：只应有一条链接
  const localEntries = (await listGet('/')).entries || []
  const localFile = localEntries.find(e => !e.isDir)
  if (localFile) {
    const r = await cdnGet(localFile.path)
    check('接口：本地文件明确没有 CDN 直链', r.available === false && r.provider === 'local', JSON.stringify(r).slice(0, 90))
  }

  // 找一个云端文件，验证真实直链域名与匿名可读
  let cloudFile = null
  for (const m of ['/oss', '/cos', '/kodo', '/uss']) {
    const top = (await listGet(m)).entries || []
    for (const e of top.slice(0, 15)) {
      if (!e.isDir) { cloudFile = e; break }
      const inner = (await listGet(e.path)).entries || []
      const f = inner.find(x => !x.isDir)
      if (f) { cloudFile = f; break }
    }
    if (cloudFile) break
  }
  if (!cloudFile) {
    console.log('SKIP  云端文件验证（当前没有可用的云端文件）')
  } else {
    const r = await cdnGet(cloudFile.path)
    check('接口：云端文件返回可用 CDN 直链', r.available === true && typeof r.url === 'string' && r.url.startsWith('http'), `${cloudFile.path} → ${r.domain}`)
    check('接口：自定义域名优先于默认 CDN 域名', r.customDomain === true && !/aliyuncs\.com|myqcloud\.com|clouddn\.com|upaiyun\.com/.test(r.domain || ''), r.domain)
    check('接口：URL 含云存储根路径与编码后的文件名', r.url.includes(encodeURIComponent(cloudFile.name)), r.url.slice(0, 120))
    const anon = await realFetch(r.url, { method: 'GET', headers: { Range: 'bytes=0-0' } })
    try { await anon.body?.cancel() } catch { /* 已关闭 */ }
    check('接口：CDN 直链无需登录即可读取', anon.ok, `status ${anon.status}`)
  }
} catch (err) {
  live = false
  console.log('SKIP  真实接口验证（服务未就绪）：' + err.message)
}

const pass = results.filter(r => r.ok).length
console.log(`\n${pass}/${results.length} 通过${live ? '' : '（接口部分跳过）'}`)
if (pass !== results.length) {
  console.log('失败项：' + results.filter(r => !r.ok).map(r => r.name).join('、'))
  process.exitCode = 1
}
