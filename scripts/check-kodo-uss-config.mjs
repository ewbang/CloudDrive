/**
 * KODO / USS 配置层回归：SQLite 加密凭据读写、网页配置覆盖 env、挂载热重载、
 * 路径冲突顺延、备份导入导出。使用临时数据库，不触碰真实配置。
 * 运行：node scripts/check-kodo-uss-config.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddrive-cfg-'))
process.env.DB_PATH = path.join(root, 'config', 'clouddrive.db')
process.env.METADATA_PATH = path.join(root, 'config', 'metadata.json')
process.env.DATA_ROOT = path.join(root, 'data')
process.env.CONFIG_PATH = path.join(root, 'config.yaml')
process.env.JWT_SECRET = 'test-jwt-secret-0123456789abcdef'
process.env.SHARE_SECRET = 'test-share-secret-0123456789abcdef'
process.env.ADMIN_PASSWORD = 'test-password-1234'
process.env.NODE_ENV = 'development'

const { initConfig, getConfig, reloadConfig } = await import('../server/config/index.js')
const db = await import('../server/config/db.js')

let failed = 0
function check(label, cond, extra = '') {
  const ok = !!cond
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? '  | ' + extra : ''}`)
}

initConfig()
const cfg0 = getConfig()
check('初始配置加载通过', cfg0.storage.mounts.some(m => m.type === 'local' && m.path === '/'))
check('初始无 KODO / USS 配置', db.readKodoSettings() === null && db.readUssSettings() === null)
check('cfg.kodo / cfg.uss 存在', !!cfg0.kodo && !!cfg0.uss)

// —— 网页保存 KODO ——
db.writeKodoSettings({
  enabled: true, mountPath: '/kodo', prefix: 'docs',
  accessKey: 'AK-TEST-123456', secretKey: 'SK-TEST-654321',
  bucket: 'my-space', region: 'z0', domain: 'cdn.example.com',
  publicAccess: false, secure: true
})
const kr = db.readKodoSettings()
check('KODO 明文凭据可解密回读', kr?.accessKey === 'AK-TEST-123456' && kr?.secretKey === 'SK-TEST-654321')
check('KODO 脱敏字段归一', kr?.prefix === 'docs' && kr?.domain === 'cdn.example.com' && kr?.publicAccess === false)
check('KODO 凭据未写入 settings 明文表', !Object.keys(db.readSettingOverrides()).some(k => k.startsWith('kodo.')))

let cfg = await reloadConfig()
const km = cfg.storage.mounts.find(m => m.type === 'kodo')
check('KODO 挂载生效', km?.path === '/kodo' && km?.source === 'web', km ? `${km.path} bucket=${km.bucket}` : '')
check('KODO 挂载携带完整凭据', km?.accessKey === 'AK-TEST-123456' && km?.domain === 'cdn.example.com' && km?.prefix === 'docs')
check('cfg.kodo 同步为网页值', cfg.kodo.bucket === 'my-space' && cfg.kodo.region === 'z0')

// —— 网页保存 USS ——
db.writeUssSettings({
  enabled: true, mountPath: '/uss', prefix: 'photos',
  service: 'my-service', operator: 'operator1', password: 'op-pass-888',
  domain: 'upyun.example.com', publicAccess: false, secure: true
})
const ur = db.readUssSettings()
check('USS 明文凭据可解密回读', ur?.operator === 'operator1' && ur?.password === 'op-pass-888')
cfg = await reloadConfig()
const um = cfg.storage.mounts.find(m => m.type === 'uss')
check('USS 挂载生效', um?.path === '/uss' && um?.source === 'web', um ? `${um.path} service=${um.service}` : '')
check('USS 挂载携带完整凭据', um?.password === 'op-pass-888' && um?.prefix === 'photos')
check('四种云后端可并存配置', cfg.storage.mounts.some(m => m.type === 'local' && m.path === '/'))

// —— 根路径冲突自动顺延 ——
db.writeKodoSettings({ ...db.readKodoSettings(), mountPath: '/' })
cfg = await reloadConfig()
const km2 = cfg.storage.mounts.find(m => m.type === 'kodo' && m.source === 'web')
check('KODO 挂载 / 自动顺延且不覆盖本地根', cfg.storage.mounts.some(m => m.type === 'local' && m.path === '/') && km2?.path !== '/', km2?.path)

// —— 备份导入导出 ——
const snapshot = {
  settings: db.readSettingOverrides(),
  meta: db.readMeta(),
  oss: null, cos: null,
  kodo: db.readKodoSettings(),
  uss: db.readUssSettings()
}
db.deleteKodoSettings()
db.deleteUssSettings()
check('删除后配置清空', db.readKodoSettings() === null && db.readUssSettings() === null)
const written = db.replaceConfigData(snapshot)
check('导入返回包含 kodo / uss', written.kodo === true && written.uss === true)
const kr2 = db.readKodoSettings()
const ur2 = db.readUssSettings()
check('导入后 KODO 凭据仍在', kr2?.secretKey === 'SK-TEST-654321')
check('导入后 USS 凭据仍在', ur2?.password === 'op-pass-888')
cfg = await reloadConfig()
check('导入后两个挂载重新生效', cfg.storage.mounts.some(m => m.type === 'kodo') && cfg.storage.mounts.some(m => m.type === 'uss'))

// —— 清理 ——
db.deleteKodoSettings()
db.deleteUssSettings()
db.closeDatabase()
fs.rmSync(root, { recursive: true, force: true })
console.log(`\n合计 ${failed === 0 ? '全部通过' : failed + ' 项失败'}`)
process.exit(failed ? 1 : 0)
