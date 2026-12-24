/**
 * KODO / USS 配置接口回归：GET/PUT/POST test/DELETE 四组路由、脱敏、挂载生效、
 * 校验失败返回 400。使用临时数据库与临时端口，不触碰真实配置。
 * 运行：node scripts/check-kodo-uss-api.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import express from 'express'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddrive-api-'))
process.env.DB_PATH = path.join(root, 'config', 'clouddrive.db')
process.env.METADATA_PATH = path.join(root, 'config', 'metadata.json')
process.env.DATA_ROOT = path.join(root, 'data')
process.env.CONFIG_PATH = path.join(root, 'config.yaml')
process.env.JWT_SECRET = 'test-jwt-secret-0123456789abcdef'
process.env.SHARE_SECRET = 'test-share-secret-0123456789abcdef'
process.env.ADMIN_PASSWORD = 'test-password-1234'
process.env.NODE_ENV = 'development'
// 清掉本机 .env 里的真实云凭据：否则「缺凭据返回 400」会变成拿真实 AK 去列真实桶，
// 既跑出了外网流量，也测不到参数校验这一层（.env 只在变量未定义时才会写入）。
for (const key of Object.keys(process.env)) {
  if (/^(OSS|COS|KODO|USS)_/.test(key) || key === 'STORAGE_TYPE') delete process.env[key]
}

const { initConfig, getConfig } = await import('../server/config/index.js')
const { createSiteRouter } = await import('../server/features/site/site.routes.js')
const { OssSettingsService } = await import('../server/features/site/ossSettings.service.js')
const { CosSettingsService } = await import('../server/features/site/cosSettings.service.js')
const { KodoSettingsService } = await import('../server/features/site/kodoSettings.service.js')
const { UssSettingsService } = await import('../server/features/site/ussSettings.service.js')
const { errorHandler } = await import('../server/core/middleware.js')
const { closeDatabase } = await import('../server/config/db.js')

initConfig()

let failed = 0
function check(label, cond, extra = '') {
  const ok = !!cond
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? '  | ' + extra : ''}`)
}

const fakeRouter = {
  config: null,
  rebuild: async () => {},
  mountList: () => getConfig().storage.mounts.map(m => ({ path: m.path, type: m.type })),
  mountDetails: () => getConfig().storage.mounts.map(m => ({ path: m.path, type: m.type, available: true }))
}
const stub = { get: () => ({}), save: async () => ({}), reset: async () => ({}), test: async () => ({}), remove: async () => ({}), overview: () => ({}) }
const ctx = {
  router: fakeRouter,
  site: { publicConfig: () => ({}), subscribe: () => {} },
  settings: stub, backup: stub
}
// 四家都用真实服务实例：路由在 createSiteRouter 里就取定了 ctx 上的引用，
// 因此必须在建路由之前装配，否则测到的还是旧 stub。
ctx.ossSettings = new OssSettingsService(ctx)
ctx.cosSettings = new CosSettingsService(ctx)
ctx.kodoSettings = new KodoSettingsService(ctx)
ctx.ussSettings = new UssSettingsService(ctx)

const app = express()
app.use(express.json())
// 测试路由层，鉴权用直通中间件替代（服务层行为已在 config 自测中验证）
app.use('/api/config', createSiteRouter(ctx, (req, res, next) => next()))
// 与生产一致地挂上错误处理：否则 4xx 的响应体会是 Express 默认的空对象，测不出文案
app.use(errorHandler)
const server = app.listen(0)
await new Promise(r => server.once('listening', r))
const base = `http://127.0.0.1:${server.address().port}/api/config`

async function call(method, url, body) {
  const res = await fetch(base + url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  })
  let data = null
  try { data = await res.json() } catch { /* ignore */ }
  return { status: res.status, data }
}

// —— KODO ——
let r = await call('GET', '/kodo')
check('GET /kodo 返回 200 与默认视图', r.status === 200 && r.data?.settings?.mountPath === '/kodo', `status=${r.status}`)
check('GET /kodo 标注无需 SDK', r.data?.sdkRequired === false)
check('GET /kodo 初始未配置', r.data?.configured === false && r.data?.source === 'none')

r = await call('PUT', '/kodo', {
  enabled: true, mountPath: '/kodo', prefix: 'docs', verify: false,
  accessKey: 'AK-API-1234567890', secretKey: 'SK-API-0987654321',
  bucket: 'api-space', region: 'z0', domain: 'cdn.example.com',
  publicAccess: false, secure: true
})
check('PUT /kodo 保存成功', r.status === 200 && r.data?.configured === true, `status=${r.status} ${r.data?.message || ''}`)
check('PUT /kodo 挂载生效', r.data?.source === 'web' && r.data?.mounts?.some(m => m.type === 'kodo'))
const kodoText = JSON.stringify(r.data || {})
check('PUT /kodo 响应不含明文密钥', !kodoText.includes('SK-API-0987654321'))
check('PUT /kodo AccessKey 已掩码', r.data?.settings?.accessKey?.includes('****') && r.data?.settings?.hasSecretKey === true)

r = await call('GET', '/kodo')
check('GET /kodo 回读已保存配置', r.data?.configured === true && r.data?.effective?.bucket === 'api-space')

r = await call('POST', '/kodo/test', {})
check('POST /kodo/test 缺字段返回 400', r.status === 400, `status=${r.status}`)

r = await call('DELETE', '/kodo')
check('DELETE /kodo 清除配置', r.status === 200 && r.data?.configured === false, `status=${r.status}`)

// —— USS ——
r = await call('GET', '/uss')
check('GET /uss 返回 200 与默认视图', r.status === 200 && r.data?.settings?.mountPath === '/uss', `status=${r.status}`)
check('GET /uss 标注无需 SDK', r.data?.sdkRequired === false)

r = await call('PUT', '/uss', {
  enabled: true, mountPath: '/uss', prefix: 'photos', verify: false,
  service: 'api-service', operator: 'operator-api', password: 'PWD-API-123456',
  domain: 'uss.example.com', publicAccess: false, secure: true
})
check('PUT /uss 保存成功', r.status === 200 && r.data?.configured === true, `status=${r.status} ${r.data?.message || ''}`)
check('PUT /uss 挂载生效', r.data?.source === 'web' && r.data?.mounts?.some(m => m.type === 'uss'))
const ussText = JSON.stringify(r.data || {})
check('PUT /uss 响应不含明文密码', !ussText.includes('PWD-API-123456'))
check('PUT /uss 操作员名已掩码', r.data?.settings?.operator?.includes('****') && r.data?.settings?.hasPassword === true)

r = await call('GET', '/uss')
check('GET /uss 回读已保存配置', r.data?.configured === true && r.data?.effective?.service === 'api-service')

r = await call('POST', '/uss/test', {})
check('POST /uss/test 缺字段返回 400', r.status === 400, `status=${r.status}`)

r = await call('DELETE', '/uss')
check('DELETE /uss 清除配置', r.status === 200 && r.data?.configured === false, `status=${r.status}`)

// —— 根路径浏览接口：四家都要有路由，缺凭据时给 400（或沿用已生效挂载返回 200），不能是 404 / 500 ——
for (const provider of ['oss', 'cos', 'kodo', 'uss']) {
  r = await call('POST', `/${provider}/browse`, { path: 'photos/2024' })
  const body = JSON.stringify(r.data || {})
  check(`POST /${provider}/browse 路由已注册`, r.status === 400 || r.status === 200, `status=${r.status} ${body.slice(0, 100)}`)
  if (r.status === 400) check(`POST /${provider}/browse 错误信息可读`, /请填写|浏览/.test(body), body.slice(0, 140))
  else check(`POST /${provider}/browse 沿用生效挂载时返回目录结构`, r.data?.ok === true && Array.isArray(r.data?.dirs), body.slice(0, 100))
}

r = await call('POST', '/kodo/browse', { path: 'a/../b' })
check('POST /kodo/browse 拒绝 ..', r.status === 400, `status=${r.status}`)

server.close()
closeDatabase()
fs.rmSync(root, { recursive: true, force: true })
console.log(`\n合计 ${failed === 0 ? '全部通过' : failed + ' 项失败'}`)
process.exit(failed ? 1 : 0)
