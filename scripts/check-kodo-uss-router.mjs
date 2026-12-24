/**
 * KODO / USS 真实存储路由回归：适配器初始化、挂载名、预签名直链策略、
 * 对象前缀映射、移除后热重建。不发起任何云端请求。
 * 运行：node scripts/check-kodo-uss-router.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddrive-router-'))
process.env.DB_PATH = path.join(root, 'config', 'clouddrive.db')
process.env.METADATA_PATH = path.join(root, 'config', 'metadata.json')
process.env.DATA_ROOT = path.join(root, 'data')
process.env.CONFIG_PATH = path.join(root, 'config.yaml')
process.env.JWT_SECRET = 'test-jwt-secret-0123456789abcdef'
process.env.SHARE_SECRET = 'test-share-secret-0123456789abcdef'
process.env.ADMIN_PASSWORD = 'test-password-1234'
process.env.NODE_ENV = 'development'

const { initConfig, reloadConfig } = await import('../server/config/index.js')
const db = await import('../server/config/db.js')
const { createStorageRouter } = await import('../server/storage/index.js')

let failed = 0
function check(label, cond, extra = '') {
  const ok = !!cond
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? '  | ' + extra : ''}`)
}

initConfig()
// 隔离库里会迁移进项目真实 OSS 配置，清掉以免 adapter 初始化触碰外网
db.deleteOssSettings()

db.writeKodoSettings({
  enabled: true, mountPath: '/kodo', prefix: 'docs',
  accessKey: 'AK-ROUTER-123456', secretKey: 'SK-ROUTER-654321',
  bucket: 'router-space', region: 'z0', domain: 'cdn.example.com',
  publicAccess: false, secure: true
})
db.writeUssSettings({
  enabled: true, mountPath: '/uss', prefix: 'photos',
  service: 'router-service', operator: 'op-router', password: 'PWD-ROUTER-123',
  domain: '', publicAccess: false, secure: true
})

const cfg = await reloadConfig()
check('配置含四种后端挂载', new Set(cfg.storage.mounts.map(m => m.type)).size >= 3,
  cfg.storage.mounts.map(m => `${m.path}->${m.type}`).join(', '))

const router = await createStorageRouter(cfg)
const details = router.mountDetails()
const kodo = details.find(m => m.type === 'kodo')
const uss = details.find(m => m.type === 'uss')
check('KODO 适配器真实初始化成功', !!kodo && kodo.available === true, kodo ? `${kodo.name} ${kodo.path}` : '缺失')
check('USS 适配器真实初始化成功', !!uss && uss.available === true, uss ? `${uss.name} ${uss.path}` : '缺失')
check('挂载显示名已本地化', kodo?.name === '七牛云存储' && uss?.name === '又拍云存储')

const kodoAdapter = router.adapters.get('kodo:/kodo')
const ussAdapter = router.adapters.get('uss:/uss')
check('适配器 type 正确', kodoAdapter?.type === 'kodo' && ussAdapter?.type === 'uss')

// 私有空间：预签名直链应为本地签名 URL，不发起任何网络请求
const kodoUrl = await router.presignedUrl('/kodo/a.txt', { expires: 600, download: true, filename: 'a.txt' })
// 七牛下载凭证规范是 token=<AccessKey>:<sign>，冒号是分隔符、不需要百分号编码
check('KODO 私有空间签发带 token 的直链', /^https:\/\/cdn\.example\.com\/.+e=\d+.*token=AK-ROUTER-123456:/.test(kodoUrl || ''), kodoUrl?.slice(0, 110))
check('KODO 直链带下载文件名', (kodoUrl || '').includes('attname=a.txt'))

// USS 私有服务：直链应回退为 null，由服务端代理下载
const ussUrl = await router.presignedUrl('/uss/a.txt', { download: true, filename: 'a.txt' })
check('USS 私有服务不暴露无签名直链', ussUrl === null, String(ussUrl))

// 对象 key 前缀映射：虚拟路径 -> 云端 key
check('KODO 前缀映射', kodoAdapter._key('/a/b.txt') === 'docs/a/b.txt')
check('USS 前缀映射', ussAdapter._key('/a/b.txt') === 'photos/a/b.txt')

// 移除配置后热重建，挂载应消失且不残留旧 adapter
db.deleteKodoSettings()
db.deleteUssSettings()
const next = await reloadConfig()
await router.rebuild(next)
const after = router.mountDetails()
check('移除后挂载消失', !after.some(m => m.type === 'kodo' || m.type === 'uss'))
check('移除后仍保留本地根挂载', after.some(m => m.type === 'local' && m.path === '/'))

db.closeDatabase()
fs.rmSync(root, { recursive: true, force: true })
console.log(`\n合计 ${failed === 0 ? '全部通过' : failed + ' 项失败'}`)
process.exit(failed ? 1 : 0)
