/**
 * 浏览器直传地址的协议回归：四家云存储签出来的直传票据必须是 HTTPS。
 *
 * 为什么单独一个脚本：CSP 的 `connect-src` 只放行 'self' / https: / wss:，明文 http 的
 * 直传请求会被浏览器直接拦掉（控制台 "violates ... connect-src"）。而开发模式的 vite
 * dev server 不带这份 CSP，所以同一个配置本地能传、部署到服务器就传不上去。这条差异
 * 只能靠断言「票据 URL 的协议」来兜，跑一遍真实上传是发现不了的。
 *
 * 覆盖范围：单文件票据 + 分片票据 + 协议升级函数本身。
 * 全程用假 client，不联网、不需要真凭据 —— 只验证适配器有没有把协议升级掉。
 *
 * 用法：node scripts/check-direct-https.mjs
 */
import { forceHttpsUrl } from '../server/utils/browserHttps.js'
import { KodoAdapter } from '../server/storage/KodoAdapter.js'
import { OssAdapter } from '../server/storage/OssAdapter.js'
import { CosAdapter } from '../server/storage/CosAdapter.js'
import { UssAdapter } from '../server/storage/UssAdapter.js'

let pass = 0
let fail = 0

function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  \u2713 ${name}${extra ? ' \u2014 ' + extra : ''}`) }
  else { fail++; console.log(`  \u2717 ${name}${extra ? ' \u2014 ' + extra : ''}`) }
}

const isHttps = url => /^https:\/\//i.test(String(url || ''))

/* ---------- 1. 协议升级函数 ---------- */
console.log('[1] forceHttpsUrl')
ok('http 升级为 https', forceHttpsUrl('http://up.qiniup.com/') === 'https://up.qiniup.com/')
ok('保留 host / path / query', forceHttpsUrl('http://a.com/x/y.jpg?e=1&s=2') === 'https://a.com/x/y.jpg?e=1&s=2')
ok('https 原样返回', forceHttpsUrl('https://a.com/x') === 'https://a.com/x')
ok('空值不炸', forceHttpsUrl('') === '' && forceHttpsUrl(null) === '')
ok('大写协议也认', forceHttpsUrl('HTTP://A.COM/x') === 'https://A.COM/x')

/* ---------- 2. 七牛 KODO ---------- */
console.log('\n[2] KODO')
const kodo = new KodoAdapter({
  path: '/kodo', type: 'kodo', bucket: 'demo', accessKey: 'ak', secretKey: 'sk',
  domain: 'cdn.example.com', secure: false
}, {})
kodo.client = {
  uploadToken: () => 'fake-up-token',
  // 故意返回 http：模拟关闭「使用 HTTPS 访问」后 client 的原始输出
  _uploadUrl: () => 'http://up.qiniup.com/',
  partUploadTicket: (key, uid, n) => ({ url: `http://up.qiniup.com/buckets/b/objects/${n}`, headers: {} }),
  initMultipartV2: async () => 'uid-1'
}
const kodoSingle = await kodo.presignUpload('dir/a.txt', { size: 1024, mime: 'text/plain' })
ok('单文件票据走 https', isHttps(kodoSingle.url), kodoSingle.url)
ok('单文件仍带 UpToken 与 key', !!kodoSingle.fields?.token && kodoSingle.fields.key === 'dir/a.txt')

const kodoMulti = await kodo.presignUpload('dir/big.bin', { size: 20, partSize: 5, mime: 'application/octet-stream' })
ok('分片票据共 4 片', kodoMulti.parts?.length === 4, `${kodoMulti.parts?.length || 0} 片`)
ok('每个分片地址都是 https', kodoMulti.parts?.every(p => isHttps(p.url)),
  (kodoMulti.parts || []).map(p => p.url.split(':')[0] + ':').join(' '))

/* ---------- 3. 阿里云 OSS ---------- */
console.log('\n[3] OSS')
const oss = new OssAdapter({
  path: '/oss', type: 'oss', accessKeyId: 'ak', accessKeySecret: 'sk',
  bucket: 'demo', endpoint: 'oss-cn-hangzhou.aliyuncs.com', secure: false
}, {})
oss.client = {
  signatureUrl: (key) => `http://demo.oss-cn-hangzhou.aliyuncs.com/${key}?OSSAccessKeyId=ak&Signature=s`,
  initMultipartUpload: async () => ({ uploadId: 'uid-oss' })
}
const ossSingle = await oss.presignUpload('dir/a.txt', { size: 1024, mime: 'text/plain' })
ok('单文件票据走 https', isHttps(ossSingle.url), ossSingle.url.replace(/\?.*/, '?…'))
ok('签名参数未被破坏', /Signature=s/.test(ossSingle.url))
const ossMulti = await oss.presignUpload('dir/big.bin', { size: 20, partSize: 5 })
ok('每个分片地址都是 https', ossMulti.parts?.every(p => isHttps(p.url)), `${ossMulti.parts?.length || 0} 片`)

/* ---------- 4. 腾讯云 COS ---------- */
console.log('\n[4] COS')
const cos = new CosAdapter({
  path: '/cos', type: 'cos', secretId: 'id', secretKey: 'key',
  bucket: 'demo-1250000000', region: 'ap-guangzhou', secure: false
}, {})
cos.client = {
  getObjectUrl: (params, cb) => cb(null, { Url: `http://demo-1250000000.cos.ap-guangzhou.myqcloud.com/${params.Key}` }),
  multipartInit: (params, cb) => cb(null, { UploadId: 'uid-cos' })
}
const cosSingle = await cos.presignUpload('dir/a.txt', { size: 1024, mime: 'text/plain' })
ok('单文件票据走 https', isHttps(cosSingle.url), cosSingle.url)
const cosMulti = await cos.presignUpload('dir/big.bin', { size: 20, partSize: 5 })
ok('每个分片地址都是 https', cosMulti.parts?.every(p => isHttps(p.url)), `${cosMulti.parts?.length || 0} 片`)

/* ---------- 5. 又拍云 USS ---------- */
console.log('\n[5] USS')
const uss = new UssAdapter({
  path: '/uss', type: 'uss', service: 'demo', operator: 'op', password: 'pwd',
  domain: 'cdn.example.com', secure: false
}, {})
uss.client = {
  formUploadTicket: (key) => ({
    url: 'http://v0.api.upyun.com/demo',
    fields: { policy: 'p', authorization: 'UPYUN op:s' },
    fileField: 'file', fileName: key, mime: 'text/plain'
  })
}
const ussSingle = await uss.presignUpload('dir/a.txt', { size: 1024, mime: 'text/plain' })
ok('表单上传地址走 https', isHttps(ussSingle.url), ussSingle.url)
ok('policy 与签名保留', !!ussSingle.fields?.policy && !!ussSingle.fields?.authorization)

/* ---------- 6. 全站不再硬编码 http 直传 ---------- */
console.log('\n[6] 源码扫描')
const { readFileSync, readdirSync } = await import('node:fs')
const { join } = await import('node:path')
const adapterDir = 'server/storage'
const offenders = []
for (const f of readdirSync(adapterDir).filter(f => /Adapter\.js$/.test(f))) {
  const src = readFileSync(join(adapterDir, f), 'utf8')
  // 只查「拼进票据的 http 字面量」，注释与文档里的 http 说明不算
  for (const line of src.split('\n')) {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue
    if (/['"`]http:\/\/[^'"`]*['"`]/.test(line) && /url/.test(line)) offenders.push(`${f}: ${line.trim()}`)
  }
}
ok('适配器里没有写死的 http 直传地址', offenders.length === 0, offenders.join(' | '))

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
