import crypto from 'node:crypto'
import zlib from 'node:zlib'
import fs from 'node:fs'
import path from 'node:path'
import { getConfig, getRevision, reloadConfig, previewConfig } from '../../config/index.js'
import {
  readSettingOverrides, settingTimestamps, readMeta,
  readOssSettings, readCosSettings, readKodoSettings, readUssSettings, replaceConfigData, dbInfo,
  snapshotDatabase, restoreDatabase, inspectDatabaseFile,
  resealSecrets, listSafetySnapshots, backupDir, countsView
} from '../../config/db.js'
import { normalizeSettings, settingsKeyMaterial } from '../../config/runtime.js'
import { normalizeCosSettings } from '../../config/cosSchema.js'
import { normalizeKodoSettings, KODO_SECRET_FIELDS } from '../../config/kodoSchema.js'
import { normalizeUssSettings, USS_SECRET_FIELDS } from '../../config/ussSchema.js'
import { domainError } from '../../config/customDomain.js'
import { CONFIG_ITEM_MAP, EDITABLE_KEYS, normalizeConfigValue, getConfigValue } from '../../config/schema.js'
import { rootPathError } from './cloudSettings.utils.js'
import { BadRequestError } from '../../core/errors.js'
import { logger } from '../../core/logger.js'

/**
 * 默认下载带独立迁移密钥的 SQLite 快照。下述 v3 JSON 用于兼容旧备份。
 *
 * 这个项目的全部状态都在一个 SQLite 文件里（config/clouddrive.db）：
 *   settings / secrets   站点配置与加密后的云存储凭据
 *   meta                 文件夹密码哈希、隐藏项、管理员密码记录
 *   shares / collects / collect_items / login_logs   业务数据
 * 所以「备份」本质就是搬这个库。v1 那种逐字段搬运只能带走配置，分享与收集记录全丢。
 *
 * ── v3 为什么去掉了导出口令 ────────────────────────────────────────────────
 * v2 强制用户设一个至少 8 位的口令才能导出，导入时还要再输一遍、再点两次确认。
 * 实际使用中这一步几乎必然造成「口令忘了 → 备份打不开」的硬伤，而备份本身
 * 是低频、由管理员在自己机器上完成的动作。v3 的取舍是：
 *   • 导出/下载一律不加密，不设任何选项 —— 三个动作：立即备份、下载、导入；
 *   • 备份文件含数据库快照与 .settings.key 密钥材料，等同于「站点钥匙」，
 *     因此接口只走管理员鉴权、落盘文件权限 0600，UI 上给出等价的显式警示；
 *   • 旧版 v1/v2 加密备份仍然可导入（检测到 encryption 字段才提示输入口令），
 *     保证历史备份不作废。
 *
 * ── 数据一致性 ────────────────────────────────────────────────────────────
 * 快照走 VACUUM INTO（WAL 下也不会漏提交），恢复时先在 config/backups/ 落一份
 * 恢复点，再原子替换文件，失败自动回滚。
 */

const FORMAT = 'clouddrive-backup'
const LEGACY_FORMAT = 'clouddrive-config-backup'
const VERSION = 2            // v2：口令加密的整库备份（仅保留导入能力）
const VERSION_PLAIN = 3      // v3：明文整库备份，当前导出格式
const LEGACY_VERSION = 1

const MAX_INPUT_CHARS = 64 * 1024 * 1024   // 上传 JSON 文本上限（含 base64 膨胀）
const MAX_DB_BYTES = 32 * 1024 * 1024      // 解开后的库体积上限，防止压缩炸弹
const MAX_CONFIG_CHARS = 1_000_000

const OSS_SECRET_FIELDS = ['accessKeyId', 'accessKeySecret', 'securityToken']
const COS_SECRET_FIELDS = ['secretId', 'secretKey', 'sessionToken']

const isPlain = v => !!v && typeof v === 'object' && !Array.isArray(v)
const str = v => String(v ?? '').trim()

/* ---------------- 口令加密 ---------------- */

function deriveKey(password, salt) {
  return crypto.scryptSync(String(password), salt, 32, {
    N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024
  })
}

function decryptBuffer(enc, password) {
  if (!isPlain(enc)) throw new BadRequestError('备份文件缺少加密数据')
  if (enc.alg !== 'AES-256-GCM' || enc.kdf !== 'scrypt') throw new BadRequestError('备份文件使用了不支持的加密方式')
  if (!password) throw new BadRequestError('这份备份已加密，请先填写导出口令')
  try {
    const salt = Buffer.from(enc.salt, 'base64')
    const iv = Buffer.from(enc.iv, 'base64')
    const key = deriveKey(password, salt)
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(Buffer.from(enc.tag, 'base64'))
    return Buffer.concat([decipher.update(Buffer.from(enc.data, 'base64')), decipher.final()])
  } catch {
    // 认证失败与口令错误统一文案，避免泄露「格式对但口令错」这类旁路信息
    throw new BadRequestError('口令不正确，或备份文件已损坏')
  }
}

/* ---------------- 文件外壳 ---------------- */

function readEnvelope(input) {
  let file = input?.file
  if (typeof file === 'string') {
    if (file.length > MAX_INPUT_CHARS) throw new BadRequestError('备份文件过大（上限 64 MB）')
    try { file = JSON.parse(file) } catch { throw new BadRequestError('备份文件不是合法的 JSON') }
  }
  if (!isPlain(file)) throw new BadRequestError('备份文件内容格式不正确')
  if (file.format === LEGACY_FORMAT) {
    if (Number(file.version) !== LEGACY_VERSION) {
      throw new BadRequestError(`备份文件版本 ${file.version} 不受支持（当前支持 v1 / v2）`)
    }
    return { legacy: true, kind: 'config', file }
  }
  if (file.format !== FORMAT) throw new BadRequestError('这不是 CloudDrive 的备份文件')
  // v2 = 加密载荷（旧版导出），v3 = 明文载荷（当前导出）；两者都能导入
  const version = Number(file.version)
  if (version !== VERSION && version !== VERSION_PLAIN) {
    throw new BadRequestError(`备份文件版本 ${file.version} 不受支持（当前支持 v${VERSION_PLAIN}，兼容 v1 / v2）`)
  }
  const kind = file.kind === 'full' ? 'full' : 'config'
  return { legacy: false, kind, file }
}

function publicCloudView(s, kind) {
  if (!s) return null
  if (kind === 'oss') return { enabled: !!s.enabled, mountPath: s.mountPath, bucket: s.bucket, endpoint: s.endpoint, domain: s.domain || '' }
  if (kind === 'cos') return { enabled: !!s.enabled, mountPath: s.mountPath, bucket: s.bucket, region: s.region, domain: s.domain || '' }
  if (kind === 'kodo') return { enabled: !!s.enabled, mountPath: s.mountPath, bucket: s.bucket, domain: s.domain || '' }
  if (kind === 'uss') return { enabled: !!s.enabled, mountPath: s.mountPath, service: s.service, domain: s.domain || '' }
  return null
}

function configSummary(payload) {
  return {
    settingsCount: Object.keys(payload?.settings || {}).length,
    settingKeys: Object.keys(payload?.settings || {}).slice(0, 40),
    oss: publicCloudView(payload?.oss, 'oss'),
    cos: publicCloudView(payload?.cos, 'cos'),
    kodo: publicCloudView(payload?.kodo, 'kodo'),
    uss: publicCloudView(payload?.uss, 'uss'),
    meta: {
      folders: Object.keys(payload?.meta?.folderPasswords || {}).length,
      hidden: Array.isArray(payload?.meta?.hidden) ? payload.meta.hidden.length : 0
    }
  }
}

/* ---------------- 配置项的校验归一到可写库的形态 ---------------- */

function checkCloudShape(s, label, problems) {
  const de = domainError(s.domain)
  if (de) problems.push(`${label} 自定义域名：${de}`)
  const segments = s.mountPath.split('/').slice(1)
  if (s.mountPath !== '/' && segments.some(seg => !seg || seg === '.' || seg === '..' || /[\\:*?"<>|]/.test(seg))) {
    problems.push(`${label} 挂载路径不合法`)
  }
  const pErr = rootPathError(s.prefix)
  if (pErr) problems.push(`${label} ${pErr}`)
}

function sanitizeConfig(payload, { includesCredentials = true } = {}) {
  if (!isPlain(payload)) throw new BadRequestError('备份内容格式不正确')
  if (JSON.stringify(payload).length > MAX_CONFIG_CHARS) throw new BadRequestError('备份内容过大')
  const problems = []

  const settings = {}
  if (isPlain(payload.settings)) {
    for (const [key, value] of Object.entries(payload.settings)) {
      if (!EDITABLE_KEYS.has(key)) continue            // 未来版本删掉的键直接忽略，保证向后兼容
      try { settings[key] = normalizeConfigValue(key, value) }
      catch (err) { problems.push(`${key}: ${err.message}`) }
    }
  }

  let oss = null
  if (isPlain(payload.oss)) {
    oss = normalizeSettings(payload.oss)
    checkCloudShape(oss, 'OSS', problems)
  }
  let cos = null
  if (isPlain(payload.cos)) {
    cos = normalizeCosSettings(payload.cos)
    checkCloudShape(cos, 'COS', problems)
  }
  let kodo = null
  if (isPlain(payload.kodo)) {
    kodo = normalizeKodoSettings(payload.kodo)
    checkCloudShape(kodo, 'KODO', problems)
  }
  let uss = null
  if (isPlain(payload.uss)) {
    uss = normalizeUssSettings(payload.uss)
    checkCloudShape(uss, 'USS', problems)
  }

  const rawMeta = isPlain(payload.meta) ? payload.meta : {}
  const folders = isPlain(rawMeta.folderPasswords) ? rawMeta.folderPasswords : {}
  const meta = {
    folderPasswords: Object.fromEntries(Object.entries(folders).slice(0, 2000)),
    hidden: Array.isArray(rawMeta.hidden) ? rawMeta.hidden.filter(x => typeof x === 'string').slice(0, 5000) : [],
    settings: isPlain(rawMeta.settings) ? rawMeta.settings : {}
  }

  // 不含凭据的备份不能把目标机器上已经配好的密钥冲掉：沿用本机现有凭据
  if (!includesCredentials) {
    const curOss = readOssSettings()
    const curCos = readCosSettings()
    const curKodo = readKodoSettings()
    const curUss = readUssSettings()
    if (oss) for (const k of OSS_SECRET_FIELDS) oss[k] = curOss?.[k] || ''
    if (cos) for (const k of COS_SECRET_FIELDS) cos[k] = curCos?.[k] || ''
    if (kodo) for (const k of KODO_SECRET_FIELDS) kodo[k] = curKodo?.[k] || ''
    if (uss) for (const k of USS_SECRET_FIELDS) uss[k] = curUss?.[k] || ''
  }

  if (problems.length) throw new BadRequestError(`备份内容校验未通过：${problems.slice(0, 6).join('；')}`)
  // 组合校验：单个值合法但组合起来可能让服务起不来，沿用设置保存时的同一套预演
  try { previewConfig(settings) }
  catch (err) { throw new BadRequestError(`配置校验未通过：${err.message}`) }

  return { settings, oss, cos, kodo, uss, meta }
}

/* ---------------- 备份文件命名 / 落盘辅助 ---------------- */

/** backup-20261113-021430.cdbak —— 本地时间戳，文件名即可读 */
function stampName(date = new Date()) {
  const p = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
}

/** 下载时换成通用后缀，用户不会因为 .cdbak 打不开*/
function downloadName(name) {
  const m = /^(?:backup|auto)-(\d{8}-\d{6})\.cdbak$/.exec(name)
  return m ? `clouddrive-backup-${m[1]}.json` : name.replace(/\.cdbak$/, '.json')
}

/** 手动备份最多留 12 份，避免「立即备份」点多了把磁盘占满 */
function pruneUserBackups(keep = 12) {
  const dir = backupDir()
  if (!fs.existsSync(dir)) return
  const items = fs.readdirSync(dir)
    .filter(f => f.endsWith('.cdbak'))
    .map(f => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t)
  for (const item of items.slice(keep)) {
    try { fs.rmSync(path.join(dir, item.f), { force: true }) } catch { /* ignore */ }
  }
}

/* ---------------- 服务 ---------------- */

export const DATABASE_LIMIT = 128 * 1024 * 1024
const MANUAL_DB = /^clouddrive-\d{8}-\d{6}-[a-f0-9]{12}\.db$/

export class BackupService {
  constructor(ctx) { this.ctx = ctx }

  listDatabases() {
    const dir = path.join(backupDir(), 'manual')
    if (!fs.existsSync(dir)) return []
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && MANUAL_DB.test(entry.name))
      .map(({ name }) => {
        const stat = fs.statSync(path.join(dir, name))
        return { name, size: stat.size, createdAt: stat.mtimeMs }
      })
      .sort((a, b) => b.createdAt - a.createdAt)
  }

  createDatabase() {
    const { buffer } = this.downloadDatabase()
    const dir = path.join(backupDir(), 'manual')
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const name = `clouddrive-${stampName()}-${crypto.randomBytes(6).toString('hex')}.db`
    const file = path.join(dir, name)
    const tmp = file + '.part'
    try {
      fs.writeFileSync(tmp, buffer, { flag: 'wx', mode: 0o600 })
      fs.renameSync(tmp, file)
    } finally { fs.rmSync(tmp, { force: true }) }
    logger.audit('config.backup.sqlite.create', { name })
    return this.listDatabases()
  }

  databasePath(name) {
    if (!MANUAL_DB.test(name)) throw new BadRequestError('备份名称无效')
    const file = path.join(backupDir(), 'manual', name)
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new BadRequestError('备份不存在，请刷新列表')
    return file
  }

  deleteDatabase(name) {
    fs.unlinkSync(this.databasePath(name))
    logger.audit('config.backup.sqlite.delete', { name })
    return this.listDatabases()
  }

  downloadDatabase() {
    const cfg = getConfig()
    const portableSettings = Object.fromEntries([...EDITABLE_KEYS].map(key => [key, getConfigValue(cfg, key)]))
    const buffer = snapshotDatabase({ portableSettings })
    if (buffer.length > DATABASE_LIMIT) throw new BadRequestError('数据库超过 128 MB，请使用离线备份')
    logger.audit('config.backup.sqlite', { bytes: buffer.length })
    return { buffer, filename: `clouddrive-${stampName()}.db` }
  }

  restoreSqlite(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length > DATABASE_LIMIT ||
        buffer.subarray(0, 16).toString() !== 'SQLite format 3\0') {
      throw new BadRequestError('请选择有效的 SQLite 数据库备份')
    }
    return this._applyFull({ dbBuffer: buffer, dbBytes: buffer.length, nativeBackup: true }, 'sqlite')
  }

  /** 当前实例概况：库文件、数据量、已有备份，供导入前对照。 */
  overview() {
    const overrides = readSettingOverrides()
    const oss = readOssSettings()
    const cos = readCosSettings()
    const kodo = readKodoSettings()
    const uss = readUssSettings()
    const meta = readMeta()
    const db = dbInfo()
    return {
      revision: getRevision(),
      settingsCount: Object.keys(overrides).length,
      oss: publicCloudView(oss, 'oss'),
      cos: publicCloudView(cos, 'cos'),
      kodo: publicCloudView(kodo, 'kodo'),
      uss: publicCloudView(uss, 'uss'),
      meta: { folders: Object.keys(meta.folderPasswords || {}).length, hidden: (meta.hidden || []).length },
      db,
      timestamps: settingTimestamps(),
      editableKeys: CONFIG_ITEM_MAP.size,
      backups: this.listBackups(),
      // 整库备份已经能带走这些；留在引导配置里的东西仍然需要用户自己准备
      notIncluded: ['.env 中的端口 / JWT 密钥 / 数据目录', 'config.yaml 引导配置', '文件本体（仍在 data/ 与云端存储）'],
      fullIncludes: ['站点设置', 'OSS / COS / 七牛 KODO / 又拍云 USS 配置（含凭据）', '文件夹密码与隐藏项', '管理员密码', '分享记录', '文件收集任务与提交记录', '登录日志']
    }
  }

  /* ---------------- 构造 / 落盘 / 列出 ---------------- */

  /**
   * 构造一份完整备份对象（v3 明文）：整库快照 + 密钥材料 + 摘要。
   * 返回值既可以直接序列化给前端下载，也可以原样写进 config/backups/。
   */
  buildFullBackup() {
    const keyMaterial = settingsKeyMaterial()
    const dbBuffer = snapshotDatabase()
    if (dbBuffer.length > MAX_DB_BYTES) {
      throw new BadRequestError('数据库超过 32 MB，请先在「登录日志」里清理历史记录后再备份')
    }
    const info = dbInfo()
    return {
      format: FORMAT,
      version: VERSION_PLAIN,
      kind: 'full',
      app: 'CloudDrive',
      createdAt: new Date().toISOString(),
      includes: { database: true, credentials: true, settingsKey: !!keyMaterial },
      manifest: {
        dbBytes: dbBuffer.length,
        dbFile: info.file,
        tables: {
          settings: info.settingsCount, secrets: info.secretsCount, meta: info.metaKeys,
          shares: info.shares, collects: info.collects, collectItems: info.collectItems,
          loginLogs: info.loginLogs
        }
      },
      // 快照与密钥材料都 base64 放在 payload 里：一个 JSON 文件就是全部家当
      payload: {
        db: zlib.gzipSync(dbBuffer, { level: 6 }).toString('base64'),
        dbBytes: dbBuffer.length,
        settingsKey: keyMaterial ? keyMaterial.material.toString('base64') : null,
        keySource: keyMaterial ? keyMaterial.source : null
      }
    }
  }

  /**
   * 「立即备份」：把当前状态落一份到 config/backups/，不下载也知道存哪了。
   * 文件名固定前缀 backup-，与恢复点 pre-*.db 区分（两者都会出现在列表里）。
   */
  createBackup({ reason = 'manual' } = {}) {
    const dir = backupDir()
    fs.mkdirSync(dir, { recursive: true })
    const file = this.buildFullBackup()
    const name = `${reason === 'auto' ? 'auto' : 'backup'}-${stampName()}.cdbak`
    const body = JSON.stringify(file)
    fs.writeFileSync(path.join(dir, name), body, { mode: 0o600 })
    pruneUserBackups(12)
    logger.audit('config.backup.create', { name, dbBytes: file.manifest.dbBytes, bytes: body.length })
    return {
      name,
      kind: reason === 'auto' ? 'auto' : 'manual',
      size: Buffer.byteLength(body),
      createdAt: Date.now(),
      tables: file.manifest.tables
    }
  }

  /**
   * 备份列表（两类合一，前端只当成「一份备份」）：
   *   manual  backup-*.cdbak  用户手动/自动生成的完整备份，可下载、可恢复、可删除
   *   auto    pre-*.db        恢复前的安全恢复点，仅可恢复（原始 .db，不适合当迁移文件）
   */
  listBackups() {
    const dir = backupDir()
    if (!fs.existsSync(dir)) return []
    const items = []
    for (const f of fs.readdirSync(dir)) {
      const full = path.join(dir, f)
      let st
      try { st = fs.statSync(full) } catch { continue }
      if (!st.isFile()) continue
      if (f.endsWith('.cdbak')) items.push({ name: f, kind: 'manual', size: st.size, createdAt: st.mtimeMs })
      else if (/^pre-.+\.db$/.test(f)) items.push({ name: f, kind: 'auto', size: st.size, createdAt: st.mtimeMs })
    }
    return items.sort((a, b) => b.createdAt - a.createdAt).slice(0, 20)
  }

  /** 下载：给了 name 就发已落盘的那份，否则现场生成一份（不入库）。 */
  download(name = '') {
    const clean = path.basename(str(name))
    if (clean) {
      const item = this.listBackups().find(x => x.name === clean)
      if (!item) throw new BadRequestError('备份文件不存在或已被删除')
      if (item.kind !== 'manual') throw new BadRequestError('自动恢复点不支持下载，请用「立即备份」生成可迁移的备份文件')
      const buf = fs.readFileSync(path.join(backupDir(), clean))
      logger.audit('config.backup.download', { name: clean, bytes: buf.length })
      return { buffer: buf, filename: downloadName(clean) }
    }
    const file = this.buildFullBackup()
    const buf = Buffer.from(JSON.stringify(file), 'utf8')
    logger.audit('config.backup.download', { name: '(generated)', bytes: buf.length })
    return { buffer: buf, filename: `clouddrive-backup-${stampName()}.json` }
  }

  /** 删除某份备份（只接受列表里的文件名，杜绝路径穿越）。 */
  removeBackup(name = '') {
    const clean = path.basename(str(name))
    const item = this.listBackups().find(x => x.name === clean)
    if (!item) throw new BadRequestError('备份文件不存在或已被删除')
    fs.rmSync(path.join(backupDir(), clean), { force: true })
    logger.audit('config.backup.delete', { name: clean, kind: item.kind })
    return { deleted: clean, backups: this.listBackups() }
  }

  /** 从服务器上的某份备份恢复（.cdbak 与 .db 都支持）。 */
  async restoreBackup(name = '') {
    const clean = path.basename(str(name))
    const item = this.listBackups().find(x => x.name === clean)
    if (!item) throw new BadRequestError('备份文件不存在或已被删除')
    const file = path.join(backupDir(), clean)
    if (clean.endsWith('.cdbak')) {
      let parsed
      try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { throw new BadRequestError('备份文件已损坏，无法解析') }
      if (!isPlain(parsed?.payload)) throw new BadRequestError('备份文件缺少数据库内容')
      return this._applyFull(parseFullPayload(parsed.payload), clean)
    }
    return this.restoreSqlite(fs.readFileSync(file))
  }

  /** 生成备份对象（旧接口，前端已不再使用；保留给脚本/旧版调用）。 */
  export({ kind = 'full' } = {}) {
    if (kind !== 'config') {
      const file = this.buildFullBackup()
      logger.audit('config.backup.export', { kind: 'full', dbBytes: file.manifest.dbBytes })
      return file
    }
    const oss = readOssSettings()
    const cos = readCosSettings()
    const kodo = readKodoSettings()
    const uss = readUssSettings()
    const payload = {
      settings: readSettingOverrides(), meta: readMeta(),
      oss: oss || null, cos: cos || null, kodo: kodo || null, uss: uss || null
    }
    logger.audit('config.backup.export', { kind: 'config' })
    return {
      format: FORMAT,
      version: VERSION_PLAIN,
      kind: 'config',
      app: 'CloudDrive',
      createdAt: new Date().toISOString(),
      includes: { database: false, credentials: true, settingsKey: false },
      manifest: configSummary(payload),
      payload
    }
  }

  /** 预览：不解密也能看到类型、体积与数据量；给了口令则额外做一次完整性体检。 */
  inspect(input = {}) {
    const { legacy, kind, file } = readEnvelope(input)
    const base = {
      kind,
      legacy,
      encrypted: !!file.encryption,
      includesKey: legacy ? !!file.includesCredentials : !!file.includes?.settingsKey,
      createdAt: file.createdAt || null,
      manifest: file.manifest || {}
    }

    if (legacy) {
      // v1：只有配置，摘要存在 file.summary 里
      const summary = file.summary || {}
      return {
        ...base, kind: 'config', legacy: true,
        needsPassword: !!file.encryption && !str(input.password),
        settingsCount: summary.settingsCount || 0,
        oss: summary.oss || null, cos: summary.cos || null,
        kodo: summary.kodo || null, uss: summary.uss || null,
        meta: summary.meta || { folders: 0, hidden: 0 },
        notes: ['这是旧版（v1）配置备份，只含站点设置与云存储配置，不含分享与收集记录']
      }
    }

    if (!file.encryption) {
      if (kind === 'config') {
        if (!isPlain(file.payload)) throw new BadRequestError('备份文件缺少配置内容')
        return { ...base, needsPassword: false, ...configSummary(file.payload) }
      }
      // v3 明文整库备份：不需要口令，直接给出量级与完整性结论
      if (!isPlain(file.payload)) throw new BadRequestError('备份文件缺少数据库内容')
      const payload = parseFullPayload(file.payload)
      return {
        ...base,
        needsPassword: false,
        dbBytes: payload.dbBytes,
        tables: countsView(payload.counts),
        integrity: 'ok',
        notes: [payload.settingsKey
          ? '已校验库完整性；备份内含加密密钥，恢复后云存储凭据可直接使用'
          : '已校验库完整性；备份不含加密密钥，恢复后需重新填写云存储凭据']
      }
    }

    if (!str(input.password)) {
      return { ...base, needsPassword: true, ...(kind === 'config' ? safeSummary(file) : {}) }
    }

    const buf = decryptBuffer(file.encryption, str(input.password))
    if (kind === 'config') {
      let payload
      try { payload = JSON.parse(buf.toString('utf8')) } catch { throw new BadRequestError('备份内容已损坏，无法解析配置') }
      return { ...base, needsPassword: false, ...configSummary(payload) }
    }
    const payload = parseFullPayload(buf)
    return {
      ...base,
      needsPassword: false,
      dbBytes: payload.dbBytes,
      tables: countsView(payload.counts),
      integrity: 'ok',
      notes: payload.settingsKey
        ? ['已校验库完整性；备份内含加密密钥，恢复后云存储凭据可直接使用']
        : ['已校验库完整性；备份不含加密密钥，恢复后需重新填写云存储凭据']
    }
  }

  /** 仅配置导入：白名单归一 → 预演校验 → 单事务写库 → 热重载。 */
  async importConfig(file, password) {
    let payload
    if (file.encryption) {
      const buf = decryptBuffer(file.encryption, str(password))
      try { payload = JSON.parse(buf.toString('utf8')) } catch { throw new BadRequestError('备份内容已损坏，无法解析配置') }
    } else {
      payload = file.payload
    }
    if (!isPlain(payload)) throw new BadRequestError('备份文件缺少配置内容')
    const includesCredentials = file.includesCredentials !== false && file.includes?.credentials !== false
    const clean = sanitizeConfig(payload, { includesCredentials })

    const written = replaceConfigData(clean)
    logger.audit('config.backup.import', { kind: 'config', ...written })
    const next = await reloadConfig()
    if (this.ctx.router.config !== next) await this.ctx.router.rebuild(next)
    return {
      ...this.overview(),
      restored: 'config',
      written,
      warning: '配置已覆盖并即时生效；管理员密码、分享记录、收集任务与文件本体未改动。'
    }
  }

  /** 导入：v3 明文直接读 payload；v2 加密备份才需要口令。 */
  async import(input = {}) {
    const { legacy, kind, file } = readEnvelope(input)
    if (legacy || kind === 'config') {
      const res = await this.importConfig(file, input.password)
      if (legacy) res.warning = '旧版（v1）配置备份已导入，仅覆盖站点设置与云存储配置。'
      return res
    }

    let payload
    if (file.encryption) {
      // 只有 v2 加密备份走这条路：此时才提示「请输入导出口令」
      payload = parseFullPayload(decryptBuffer(file.encryption, str(input.password)))
    } else {
      if (!isPlain(file.payload)) throw new BadRequestError('备份文件缺少数据库内容')
      payload = parseFullPayload(file.payload)
    }
    return this._applyFull(payload, input.name || 'upload')
  }

  /** 整库原子替换：落恢复点 → 换文件 → 重新密封凭据 → 热重载 → 汇总提示。 */
  async _applyFull(payload, source = '') {
    let resealed = null
    const { safety, counts } = restoreDatabase(payload.dbBuffer, {
      reason: 'import', nativeBackup: payload.nativeBackup,
      validate() {
        if (payload.settingsKey) {
          resealed = resealSecrets(Buffer.from(payload.settingsKey, 'base64'))
          if (resealed.failed.length) throw new BadRequestError('迁移包中的凭据无法解密，已取消恢复')
        }
        previewConfig()
      }
    })

    const next = await reloadConfig({ restored: true })
    this.ctx.auth?.invalidateSessions()
    this.ctx.meta?.load()
    this.ctx.search?.invalidate()
    if (this.ctx.router.config !== next) await this.ctx.router.rebuild(next)

    const broken = []
    if (readOssSettings()?.credentialsBroken) broken.push('OSS')
    if (readCosSettings()?.credentialsBroken) broken.push('COS')

    logger.audit('config.backup.import', {
      kind: 'full', source, dbBytes: payload.dbBytes, includesKey: !!payload.settingsKey,
      resealed: resealed?.resealed ?? 0, safety: safety?.name || null
    })

    const warning = [
      `已恢复备份：${counts.shares} 条分享、${counts.collects} 个收集任务、${counts.loginLogs} 条登录日志。`,
      payload.settingsKey ? '云存储凭据已用本机密钥重新加密。' : '',
      safety ? `恢复前的状态已自动存为 ${safety.name}，可在列表里回滚。` : '',
      broken.length ? `${broken.join(' / ')} 凭据无法解密，请在设置里重新填写。` : ''
    ].filter(Boolean).join('')

    return {
      ...this.overview(),
      restored: 'full',
      counts,
      safety,
      resealed,
      warning
    }
  }

  /** 恢复点列表（旧接口，保留给脚本调用）。 */
  snapshots() {
    return {
      dir: 'config/backups',
      items: listSafetySnapshots().slice(0, 20)
    }
  }

  /** 从恢复点回滚（旧接口；与 restoreBackup 等价，只接受 pre-*.db）。 */
  async rollback(input = {}) {
    return this.restoreBackup(input.name)
  }
}

/** 旧版文件没有 manifest，只能从 payload 摘要里取。 */
function safeSummary(file) {
  const s = file.summary || {}
  return {
    settingsCount: Number(s.settingsCount) || 0,
    settingKeys: Array.isArray(s.settingKeys) ? s.settingKeys : [],
    oss: s.oss || null,
    cos: s.cos || null,
    kodo: s.kodo || null,
    uss: s.uss || null,
    meta: s.meta || { folders: 0, hidden: 0 }
  }
}

/**
 * 解开整库载荷：base64 → gzip 解压 → 校验体积与库结构。
 * 顺手把「压缩炸弹」和「拿别的 SQLite 文件冒充」两种情况挡在这里。
 * 入参可以是 JSON 文本（旧版加密备份解出来是 bytes），也可以是 v3 的 payload 对象。
 */
function parseFullPayload(input) {
  let payload
  if (Buffer.isBuffer(input)) {
    try { payload = JSON.parse(input.toString('utf8')) } catch { throw new BadRequestError('备份内容已损坏，无法解析') }
  } else {
    payload = input
  }
  if (!isPlain(payload) || typeof payload.db !== 'string') throw new BadRequestError('备份文件缺少数据库内容')

  let gz
  try { gz = Buffer.from(payload.db, 'base64') } catch { throw new BadRequestError('备份文件中的数据库数据已损坏') }
  if (gz.length > MAX_DB_BYTES) throw new BadRequestError('备份中的数据库过大，拒绝恢复')

  let raw
  try { raw = zlib.gunzipSync(gz, { maxOutputLength: MAX_DB_BYTES }) }
  catch { throw new BadRequestError('备份中的数据库解压失败或超出体积上限') }

  // 用临时文件做一次只读体检（integrity_check + 必备表），确认能安全替换再动手
  const tmp = path.join(path.dirname(backupDir()), `.verify-${process.pid}-${Date.now()}.db`)
  try {
    fs.mkdirSync(path.dirname(tmp), { recursive: true })
    fs.writeFileSync(tmp, raw)
    const check = inspectDatabaseFile(tmp)
    return {
      dbBuffer: raw,
      dbBytes: raw.length,
      counts: check.counts,
      settingsKey: typeof payload.settingsKey === 'string' && payload.settingsKey ? payload.settingsKey : null
    }
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

