/**
 * 云存储自定义域名验证（不改动任何已保存配置、不产生云端请求）。
 *
 * 覆盖：
 *   1. COS SDK 的 Domain 选项确实改变了 getObjectUrl 生成的预签名直链 host
 *   2. OSS SDK 的 cname + 自定义 endpoint 确实改变了 signatureUrl 的 host
 *   3. CosAdapter / OssAdapter 把 domain 正确传进 SDK 客户端
 *   4. 域名归一与校验（协议、路径、非法字符、端口）
 *   5. 接口层：非法域名被拒、脱敏视图带 domain 字段
 *
 * 用法：先启动服务，再执行 node scripts/check-domain.mjs
 */
import { createRequire } from 'node:module'
import { CosAdapter } from '../server/storage/CosAdapter.js'
import { OssAdapter } from '../server/storage/OssAdapter.js'
import { normalizeCosSettings } from '../server/config/cosSchema.js'
import { normalizeSettings } from '../server/config/runtime.js'
import { normalizeDomain, domainError } from '../server/config/customDomain.js'

const require = createRequire(import.meta.url)
const BASE = process.env.BASE_URL || 'http://localhost:5052'
const USERNAME = process.env.ADMIN_USERNAME || 'admin'
const PASSWORD = process.env.ADMIN_PASSWORD || 'admin123'

let pass = 0
const failures = []
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${name}`) }
  else { failures.push(name); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`) }
}

const COS = require('cos-nodejs-sdk-v5')
const OSS = require('ali-oss')

/* ---------------- 1. SDK 真实签名 URL（本地计算，无网络） ---------------- */
function cosUrl(domain) {
  const opts = { SecretId: 'AKIDFAKE', SecretKey: 'fakekey', Protocol: 'https:' }
  if (domain) opts.Domain = domain
  const client = new COS(opts)
  return new Promise((resolve, reject) => {
    client.getObjectUrl({
      Bucket: 'demo-1250000000', Region: 'ap-shanghai', Key: 'dir/photo.jpg',
      Sign: true, Expires: 3600
    }, (err, data) => err ? reject(err) : resolve(data.Url))
  })
}

console.log('\n[1] 腾讯云 COS 预签名直链域名')
const cosDefault = await cosUrl('')
const cosCustom = await cosUrl('cdn.example.com')
ok('默认公网域名含 myqcloud.com', cosDefault.includes('demo-1250000000.cos.ap-shanghai.myqcloud.com'), cosDefault.slice(0, 90))
ok('自定义域名替换了整段 host', cosCustom.startsWith('https://cdn.example.com/'), cosCustom.slice(0, 90))
ok('对象路径与签名参数仍完整', cosCustom.includes('/dir/photo.jpg?') && cosCustom.includes('q-signature='))
ok('不再残留 myqcloud.com', !cosCustom.includes('myqcloud.com'))

console.log('\n[2] 阿里云 OSS 签名 URL 域名')
function ossUrl(domain) {
  const client = new OSS({
    accessKeyId: 'FAKE', accessKeySecret: 'fake', bucket: 'demo-bucket',
    endpoint: domain || 'oss-cn-hangzhou.aliyuncs.com',
    cname: !!domain, secure: true
  })
  return client.signatureUrl('dir/photo.jpg', { expires: 3600 })
}
const ossDefault = ossUrl('')
const ossCustom = ossUrl('cdn.example.com')
ok('默认 host 是 bucket.endpoint', ossDefault.includes('demo-bucket.oss-cn-hangzhou.aliyuncs.com'), ossDefault.slice(0, 90))
ok('CNAME 模式不再把 bucket 拼到 host 前', ossCustom.startsWith('https://cdn.example.com/') && !ossCustom.includes('demo-bucket.cdn'), ossCustom.slice(0, 90))
ok('签名参数保留', ossCustom.includes('Expires=') || ossCustom.includes('OSSAccessKeyId='))

/* ---------------- 3. Adapter 是否把配置传进 SDK ---------------- */
console.log('\n[3] 适配器 → SDK 客户端')
const cosAdapter = new CosAdapter({
  path: '/cos', type: 'cos', prefix: '', domain: 'cdn.example.com',
  secretId: 'AKIDFAKE', secretKey: 'fake', bucket: 'demo-1250000000', region: 'ap-shanghai', secure: true
}, {})
await cosAdapter.init()
ok('CosAdapter 读取到 domain', cosAdapter.creds.domain === 'cdn.example.com')
ok('COS client.options.Domain 已设置', cosAdapter.client?.options?.Domain === 'cdn.example.com')
ok('协议仍由 secure 决定', cosAdapter.client?.options?.Protocol === 'https:')

const ossAdapter = new OssAdapter({
  path: '/oss', type: 'oss', prefix: '', domain: 'cdn.example.com',
  accessKeyId: 'FAKE', accessKeySecret: 'fake', bucket: 'demo-bucket',
  endpoint: 'oss-cn-hangzhou.aliyuncs.com', region: 'oss-cn-hangzhou', secure: true
}, {})
await ossAdapter.init()
ok('OssAdapter 读取到 domain', ossAdapter.creds.domain === 'cdn.example.com')
ok('OSS client.options.cname = true', ossAdapter.client?.options?.cname === true)
ok('OSS endpoint 指向自定义域名', ossAdapter.client?.options?.endpoint?.hostname === 'cdn.example.com')

const cosPlain = new CosAdapter({
  path: '/cos', type: 'cos', secretId: 'AKIDFAKE', secretKey: 'fake',
  bucket: 'demo-1250000000', region: 'ap-shanghai', secure: true
}, {})
await cosPlain.init()
ok('未填 domain 时 SDK 不设置 Domain', !cosPlain.client?.options?.Domain)

/* ---------------- 4. 归一与校验 ---------------- */
console.log('\n[4] 域名归一与校验')
ok('去掉协议与路径', normalizeDomain('HTTPS://CDN.Example.COM/some/path?x=1') === 'cdn.example.com')
ok('保留合法端口', normalizeDomain('cdn.example.com:8443') === 'cdn.example.com:8443')
ok('空值合法', domainError('') === '' && domainError(null) === '')
ok('常规域名合法', domainError('cdn.example.com') === '')
ok('拒绝 ..', !!domainError('a..b.com'))
ok('拒绝含 @ 的认证信息', !!domainError('user:pw@cdn.example.com'))
ok('拒绝超大端口', !!domainError('cdn.example.com:70000'))
ok('COS 归一化后写入 domain', normalizeCosSettings({ domain: 'https://CDN.Example.com/' }).domain === 'cdn.example.com')
ok('OSS 归一化后写入 domain', normalizeSettings({ endpoint: 'oss-cn-hangzhou.aliyuncs.com', domain: 'cdn.example.com' }).domain === 'cdn.example.com')
ok('OSS 原有 endpoint 不受影响', normalizeSettings({ endpoint: 'oss-cn-hangzhou.aliyuncs.com', domain: 'cdn.example.com' }).endpoint === 'oss-cn-hangzhou.aliyuncs.com')

/* ---------------- 5. 接口层 ---------------- */
let token = ''
async function request(path, { body, method = 'GET', auth = true } = {}) {
  const h = {}
  if (auth && token) h.Authorization = `Bearer ${token}`
  let payload = body
  if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body) }
  const res = await fetch(BASE + path, { method, headers: h, body: payload })
  const ct = res.headers.get('content-type') || ''
  return { status: res.status, data: ct.includes('json') ? await res.json() : await res.text() }
}
const cap = await request('/api/auth/captcha', { auth: false })
const login = await request('/api/auth/login', {
  method: 'POST', auth: false,
  body: { username: USERNAME, password: PASSWORD, captchaId: cap.data.id, captchaCode: cap.data.devAnswer }
})
token = login.data?.accessToken || ''

console.log('\n[5] 接口层（只读 + 参数校验）')
const cosInfo = await request('/api/config/cos')
const ossInfo = await request('/api/config/oss')
ok('COS 设置视图含 domain 字段', 'domain' in (cosInfo.data?.settings || {}), JSON.stringify(cosInfo.data?.settings?.domain))
ok('OSS 设置视图含 domain 字段', 'domain' in (ossInfo.data?.settings || {}))
ok('COS 挂载仍在线', (cosInfo.data?.mounts || []).some(m => m.type === 'cos' && m.available))
ok('OSS 挂载仍在线', (ossInfo.data?.mounts || []).some(m => m.type === 'oss' && m.available))

const badCos = await request('/api/config/cos/test', {
  method: 'POST',
  body: {
    secretId: 'AKIDFAKE', secretKey: 'fake', bucket: 'demo-1250000000',
    region: 'ap-shanghai', domain: 'http://bad..domain.com/x', prefix: '', mountPath: '/cos', secure: true
  }
})
ok('非法 COS 自定义域名被拒', badCos.status === 400 && /自定义域名/.test(JSON.stringify(badCos.data)), `${badCos.status}`)

const badOss = await request('/api/config/oss/test', {
  method: 'POST',
  body: {
    accessKeyId: 'FAKE', accessKeySecret: 'fake', bucket: 'demo-bucket',
    endpoint: 'oss-cn-hangzhou.aliyuncs.com', domain: 'bad..host/x', prefix: '', mountPath: '/oss', secure: true
  }
})
ok('非法 OSS 自定义域名被拒', badOss.status === 400 && /自定义域名/.test(JSON.stringify(badOss.data)), `${badOss.status}`)

console.log(`\n结果：${pass} 项通过，${failures.length} 项失败`)
if (failures.length) { console.log(failures.map(f => `  - ${f}`).join('\n')); process.exit(1) }
