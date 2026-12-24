import fs from 'node:fs'
import { createHash, randomBytes, randomInt } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { BadRequestError } from '../core/errors.js'
import { logger } from '../core/logger.js'
import { EDITABLE_KEYS } from './schema.js'
import {
  readRuntimeSettings, normalizeSettings, seal, unseal, runtimeFilePath,
  sealWith, unsealWith, settingsKeyMaterial
} from './runtime.js'
import { COS_PUBLIC_FIELDS, COS_SECRET_FIELDS, normalizeCosSettings } from './cosSchema.js'
import {
  KODO_PUBLIC_FIELDS, KODO_SECRET_FIELDS, normalizeKodoSettings
} from './kodoSchema.js'
import {
  USS_PUBLIC_FIELDS, USS_SECRET_FIELDS, normalizeUssSettings
} from './ussSchema.js'

/**
 * SQLite 配置存储层（Node 内置 node:sqlite，零第三方依赖）。
 *
 * 存什么：
 *   settings  网页可编辑的站点配置（扁平 key -> JSON 值），以及四种云存储的非敏感字段
 *   secrets   四种云存储的凭据（AccessKey / SecretKey / 操作员密码等），AES-256-GCM 密文
 *   meta      文件夹加密哈希、隐藏项、站点级 KV（原 config/metadata.json）
 *
 * 不存什么：文件本体（仍在 data/ 与 OSS）、引导配置（端口 / 数据目录 / DB 路径 / 密钥，
 * 它们决定「如何打开数据库」，必须留在 .env 与 config.yaml）。
 *
 * 迁移：首次启动时把 config/runtime.json 与 config/metadata.json 导入 DB，
 * 原文件保留作为回退，不再写入。DB_PATH 可指向其他位置以便隔离测试。
 */
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

export function dbFilePath() {
  const p = process.env.DB_PATH || './config/clouddrive.db'
  return path.isAbsolute(p) ? p : path.resolve(PROJECT_ROOT, p)
}

const OSS_PUBLIC_FIELDS = ['enabled', 'mountPath', 'prefix', 'endpoint', 'region', 'bucket', 'domain', 'secure']
const OSS_SECRET_FIELDS = ['accessKeyId', 'accessKeySecret', 'securityToken']
const META_KEYS = ['folderPasswords', 'hidden', 'settings']
const ADMIN_PASSWORD_KEY = 'auth.password'

let db = null

export function getDb() {
  if (!db) throw new Error('SQLite 数据库尚未初始化，请先调用 initDatabase()')
  return db
}

function transaction(fn) {
  const conn = getDb()
  conn.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    conn.exec('COMMIT')
    return result
  } catch (err) {
    try { conn.exec('ROLLBACK') } catch { /* ignore */ }
    throw err
  }
}

function createTables() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS secrets (
      key        TEXT PRIMARY KEY,
      sealed     TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS link_revocations (
      path TEXT PRIMARY KEY,
      revoked_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_rooms (
      id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, name TEXT NOT NULL, nickname TEXT,
      created INTEGER NOT NULL, expires INTEGER NOT NULL, closed INTEGER DEFAULT 0,
      admin_read INTEGER DEFAULT 0, guest_read INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, sender TEXT NOT NULL,
      text TEXT NOT NULL, created INTEGER NOT NULL, filename TEXT, bytes INTEGER,
      attachment TEXT, image TEXT
    );
    CREATE INDEX IF NOT EXISTS chat_history ON chat_messages(room,id);
    CREATE TABLE IF NOT EXISTS trash (
      id TEXT PRIMARY KEY,
      record TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shares (
      id           TEXT PRIMARY KEY,
      code         TEXT NOT NULL,
      path         TEXT NOT NULL,
      name         TEXT NOT NULL,
      is_dir       INTEGER NOT NULL DEFAULT 0,
      kind         TEXT,
      size         INTEGER,
      backend      TEXT,
      require_code INTEGER NOT NULL DEFAULT 1,
      expire_mode  TEXT NOT NULL DEFAULT 'forever',
      expire_days  INTEGER,
      expires_at   INTEGER,
      views        INTEGER NOT NULL DEFAULT 0,
      downloads    INTEGER NOT NULL DEFAULT 0,
      disabled     INTEGER NOT NULL DEFAULT 0,
      created_at   INTEGER NOT NULL,
      last_view_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_shares_created ON shares(created_at DESC);
    CREATE TABLE IF NOT EXISTS login_logs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      username    TEXT,
      result      TEXT NOT NULL,
      reason      TEXT,
      ip          TEXT,
      location    TEXT,
      browser     TEXT,
      browser_ver TEXT,
      os          TEXT,
      device      TEXT,
      ua          TEXT,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_login_logs_created ON login_logs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_login_logs_result ON login_logs(result, created_at DESC);
    /* 文件收集：一个任务 = 一个可匿名提交的公开入口，提交的条目单独存表便于追溯 */
    CREATE TABLE IF NOT EXISTS collects (
      id           TEXT PRIMARY KEY,
      name         TEXT NOT NULL,
      description  TEXT,
      path         TEXT NOT NULL,
      require_code INTEGER NOT NULL DEFAULT 0,
      code         TEXT,
      expire_mode  TEXT NOT NULL DEFAULT 'forever',
      expire_days  INTEGER,
      expires_at   INTEGER,
      max_size     INTEGER,
      disabled     INTEGER NOT NULL DEFAULT 0,
      views        INTEGER NOT NULL DEFAULT 0,
      files        INTEGER NOT NULL DEFAULT 0,
      bytes        INTEGER NOT NULL DEFAULT 0,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_collects_created ON collects(created_at DESC);
    CREATE TABLE IF NOT EXISTS collect_items (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      collect_id TEXT NOT NULL,
      name       TEXT NOT NULL,
      path       TEXT NOT NULL,
      size       INTEGER NOT NULL DEFAULT 0,
      note       TEXT,
      ip         TEXT,
      ua         TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_collect_items ON collect_items(collect_id, created_at DESC);
    /* 免登录下载链接：JWT 里的 jti 落库，使链接可以随时单独撤销（不必等到期） */
    CREATE TABLE IF NOT EXISTS download_links (
      id               TEXT PRIMARY KEY,
      token_hash       TEXT NOT NULL UNIQUE,
      path             TEXT NOT NULL,
      name             TEXT NOT NULL,
      size             INTEGER NOT NULL DEFAULT 0,
      expires_at       INTEGER,
      downloads        INTEGER NOT NULL DEFAULT 0,
      last_download_at INTEGER,
      revoked          INTEGER NOT NULL DEFAULT 0,
      created_at       INTEGER NOT NULL,
      created_by       TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_download_links_path ON download_links(path, created_at DESC);
  `)
  if (!getDb().prepare('PRAGMA table_info(chat_rooms)').all().some(col => col.name === 'nickname')) {
    getDb().exec('ALTER TABLE chat_rooms ADD COLUMN nickname TEXT')
  }
  // 早期构建曾建过不含 token_hash 的同名表：CREATE TABLE IF NOT EXISTS 不会补列，
  // 这里就地补齐，避免老库升级后签发链接直接 500。无哈希的旧行无法校验，直接作废。
  const cols = getDb().prepare('PRAGMA table_info(download_links)').all().map(r => r.name)
  if (!cols.includes('token_hash')) {
    getDb().exec('ALTER TABLE download_links ADD COLUMN token_hash TEXT')
    getDb().exec('DELETE FROM download_links')
    getDb().exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_download_links_token ON download_links(token_hash)')
    logger.warn('download_links 缺少 token_hash 列，已就地迁移并清空旧记录')
  }
}

function metaRow(key, fallback) {
  const row = getDb().prepare('SELECT value FROM meta WHERE key = ?').get(key)
  if (!row) return fallback
  try { return JSON.parse(row.value) } catch { return fallback }
}

/**
 * 一次性导入旧版 JSON 配置；只在对应数据为空且未迁移过时执行。
 * 迁移标记很关键：原 JSON 会保留作回退，若不加标记，用户在网页「移除网页配置」
 * 后重启服务会被旧文件重新导入，导致配置「复活」。
 */
function migrateLegacy() {
  const conn = getDb()
  const done = name => !!conn.prepare('SELECT 1 FROM meta WHERE key = ?').get(`migration.${name}`)
  const mark = name => conn.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
    .run(`migration.${name}`, JSON.stringify({ at: new Date().toISOString() }))

  const ossExists = conn.prepare("SELECT 1 FROM settings WHERE key LIKE 'oss.%' LIMIT 1").get()
  const legacyOss = readRuntimeSettings()
  if (legacyOss && !ossExists && !done('runtime')) {
    if (legacyOss.credentialsBroken) {
      logger.warn('旧版 runtime.json 的凭据无法解密，仅迁移非敏感字段；请在网页重新填写 AccessKey', {
        file: path.basename(runtimeFilePath())
      })
    }
    writeOssSettings(legacyOss)
    mark('runtime')
    logger.info('已把旧版网页 OSS 配置迁移到 SQLite（原文件保留作回退）', {
      mountPath: legacyOss.mountPath, bucket: legacyOss.bucket, credentialsBroken: !!legacyOss.credentialsBroken
    })
  }

  const legacyMetaPath = process.env.METADATA_PATH
    ? (path.isAbsolute(process.env.METADATA_PATH) ? process.env.METADATA_PATH : path.resolve(PROJECT_ROOT, process.env.METADATA_PATH))
    : path.join(PROJECT_ROOT, 'config/metadata.json')
  const metaMigrated = done('metadata')
  const metaHasData = !!conn.prepare("SELECT 1 FROM meta WHERE key IN ('folderPasswords','hidden','settings') LIMIT 1").get()
  if (!metaMigrated && !metaHasData && fs.existsSync(legacyMetaPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(legacyMetaPath, 'utf8'))
      transaction(() => {
        const stmt = conn.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
        for (const k of META_KEYS) {
          const v = k === 'hidden' ? (Array.isArray(parsed[k]) ? parsed[k] : [])
            : (parsed[k] && typeof parsed[k] === 'object' ? parsed[k] : {})
          stmt.run(k, JSON.stringify(v))
        }
        mark('metadata')
      })
      logger.info('已把旧版 metadata.json 迁移到 SQLite（原文件保留作回退）', { file: path.basename(legacyMetaPath) })
    } catch (err) {
      logger.warn('旧版元数据迁移失败，已忽略', { error: err.message })
    }
  }

  // 兼容「由旧版代码创建的数据库」：里面已有数据但没有迁移标记。
  // 补上标记，避免之后用户移除 OSS 配置或新增元数据时被旧 JSON 覆盖。
  if (legacyOss && !done('runtime')) mark('runtime')
  if (fs.existsSync(legacyMetaPath) && !done('metadata')) mark('metadata')
}

/**
 * 探测当前目录是否真的能跑 WAL。
 *
 * WAL 需要在库同目录创建 -wal / -shm，并对 -shm 做共享内存映射（mmap MAP_SHARED）。
 * overlayfs、CIFS/NFS、ntfs3 等文件系统不支持时，设置 WAL 会抛 SQLITE_IOERR（"disk I/O error"），
 * 而且**出错后该连接即不可用**，事后在同一个连接上改回 DELETE 也救不回来。
 * 因此用独立的临时库探测，并且必须真正写一次——只执行 PRAGMA 在不支持的文件系统上也可能返回成功。
 */
function walSupported(file) {
  const probe = `${file}.wal-probe`
  try {
    const conn = new DatabaseSync(probe)
    try {
      conn.exec('PRAGMA journal_mode = WAL')
      conn.exec('CREATE TABLE probe(x); INSERT INTO probe VALUES(1); DROP TABLE probe')
    } finally {
      try { conn.close() } catch { /* ignore */ }
    }
    return true
  } catch {
    return false
  } finally {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try { fs.rmSync(probe + suffix, { force: true }) } catch { /* ignore */ }
    }
  }
}

export function initDatabase() {
  if (db) return db
  const file = dbFilePath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  // 清理畸形的 -shm：WAL 共享内存文件的有效大小恒为 32768 的倍数。
  // 异常退出/传输截断会留下非倍数（实测出现过 3 字节）的残骸，SQLite 打开它做 WAL 恢复
  // 会直接抛 "disk I/O error"，且 restart 策略下每次重启都复现——只有删掉它才能解开。
  try {
    const shm = `${file}-shm`
    if (fs.existsSync(shm)) {
      const size = fs.statSync(shm).size
      if (size % 32768 !== 0) {
        fs.rmSync(shm, { force: true })
        logger.warn('检测到畸形的 WAL 共享内存文件，已删除以恢复启动', { file: shm, size })
      }
    }
  } catch { /* 兜底清理失败时交给后续打开流程自行报错 */ }
  const useWal = walSupported(file)
  db = new DatabaseSync(file)
  let walReady = false
  if (useWal) {
    try {
      db.exec('PRAGMA journal_mode = WAL')
      walReady = true
    } catch (err) {
      // 探测通过但主库仍失败：多为库文件/目录状态异常。换一条新连接退回回滚日志，
      // 避免 restart 策略下永远卡在启动失败；若磁盘本身已损坏，随后的建表写入仍会报错。
      logger.warn('WAL 初始化失败，改用回滚日志（DELETE）模式', { error: err.message })
      try { db.close() } catch { /* ignore */ }
      db = new DatabaseSync(file)
    }
  } else {
    logger.warn('当前目录不支持 SQLite WAL，已降级为回滚日志（DELETE）模式：写入串行化，备份只需单个 .db 文件', {
      dir: path.dirname(file)
    })
  }
  if (!walReady) {
    // 新库默认就是 DELETE；从支持 WAL 的环境迁来的库要显式切回，否则后续写入仍会走 -wal
    db.exec('PRAGMA journal_mode = DELETE')
  }
  db.exec(walReady ? 'PRAGMA synchronous = NORMAL' : 'PRAGMA synchronous = FULL')
  db.exec('PRAGMA busy_timeout = 5000')
  createTables()
  migrateLegacy()
  logger.info('配置数据库已就绪', {
    path: path.relative(PROJECT_ROOT, file) || file, driver: 'node:sqlite', journalMode: walReady ? 'wal' : 'delete'
  })
  return db
}

export function closeDatabase() {
  if (!db) return
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* ignore */ }
  try { db.close() } catch { /* ignore */ }
  db = null
}

/* ---------------- 站点配置 ---------------- */

/** 返回全部数据库覆盖值（扁平 key -> 值）。assemble() 只采用 schema 白名单内的键。 */
export function readSettingOverrides() {
  const out = {}
  for (const row of getDb().prepare('SELECT key, value FROM settings').all()) {
    if (!EDITABLE_KEYS.has(row.key)) continue
    try { out[row.key] = JSON.parse(row.value) } catch { /* 跳过损坏行 */ }
  }
  return out
}

/** 只提交 schema 内的键；值为 undefined 表示删除覆盖（回退到 env / config.yaml / 默认值）。 */
export function writeSettingOverrides(patch = {}) {
  const now = Date.now()
  return transaction(() => {
    const upsert = getDb().prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
    const del = getDb().prepare('DELETE FROM settings WHERE key = ?')
    let changed = 0
    for (const [key, value] of Object.entries(patch)) {
      if (!EDITABLE_KEYS.has(key)) continue
      if (value === undefined) { del.run(key); changed++; continue }
      upsert.run(key, JSON.stringify(value), now)
      changed++
    }
    return changed
  })
}

/** 重置站点配置：只清除网页可编辑项，保留四种云存储配置与元数据。 */
export function clearSiteSettings() {
  return transaction(() => {
    const del = getDb().prepare('DELETE FROM settings WHERE key = ?')
    for (const key of EDITABLE_KEYS) del.run(key)
    return EDITABLE_KEYS.size
  })
}

/** 每项配置的写入时间，用于前端展示来源徽标。 */
export function settingTimestamps() {
  const out = {}
  for (const row of getDb().prepare('SELECT key, updated_at FROM settings').all()) out[row.key] = row.updated_at
  return out
}

/* ---------------- OSS 配置 ---------------- */

/** 含明文凭据，仅供服务端内部使用；接口层必须经 publicSettingsView() 脱敏。 */
export function readOssSettings() {
  const conn = getDb()
  const rows = conn.prepare("SELECT key, value FROM settings WHERE key LIKE 'oss.%'").all()
  if (!rows.length) return null
  const raw = {}
  let updatedAt = null
  let lastTs = 0
  for (const row of rows) {
    const field = row.key.slice(4)
    if (!OSS_PUBLIC_FIELDS.includes(field)) continue
    try { raw[field] = JSON.parse(row.value) } catch { /* skip */ }
  }
  const tsRows = conn.prepare("SELECT MAX(updated_at) AS ts FROM settings WHERE key LIKE 'oss.%'").get()
  lastTs = Number(tsRows?.ts || 0)
  if (lastTs) updatedAt = new Date(lastTs).toISOString()

  const s = normalizeSettings(raw)
  s.updatedAt = updatedAt
  s.credentialsBroken = false
  const sealedRow = conn.prepare("SELECT sealed FROM secrets WHERE key = 'oss.credentials'").get()
  if (sealedRow) {
    try {
      const secrets = unseal(JSON.parse(sealedRow.sealed))
      for (const k of OSS_SECRET_FIELDS) s[k] = String(secrets[k] || '')
    } catch (err) {
      s.credentialsBroken = true
      logger.error('数据库中的 OSS 凭据无法解密（加密密钥可能已更换），请重新填写 AccessKey', { error: err.message })
    }
  }
  return s
}

export function writeOssSettings(settings) {
  const s = normalizeSettings(settings)
  const now = Date.now()
  const secrets = {}
  for (const k of OSS_SECRET_FIELDS) secrets[k] = String(s[k] || '')
  return transaction(() => {
    const conn = getDb()
    const upsert = conn.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
    for (const k of OSS_PUBLIC_FIELDS) upsert.run(`oss.${k}`, JSON.stringify(s[k]), now)
    conn.prepare('INSERT OR REPLACE INTO secrets (key, sealed, updated_at) VALUES (?, ?, ?)')
      .run('oss.credentials', JSON.stringify(seal(secrets)), now)
  })
}

export function deleteOssSettings() {
  return transaction(() => {
    const conn = getDb()
    const a = conn.prepare("DELETE FROM settings WHERE key LIKE 'oss.%'").run().changes
    const b = conn.prepare("DELETE FROM secrets WHERE key = 'oss.credentials'").run().changes
    return a + b
  })
}

/* ---------------- 腾讯云 COS 配置 ---------------- */

/**
 * 与 OSS 共用 settings / secrets 两张表，靠 `cos.` / `cos.credentials` 前缀区分，
 * 好处是备份、迁移、密钥轮换逻辑完全复用，不需要新表。
 */

/** 含明文凭据，仅供服务端内部使用；接口层必须经 maskCosView() 脱敏。 */
export function readCosSettings() {
  const conn = getDb()
  const rows = conn.prepare("SELECT key, value FROM settings WHERE key LIKE 'cos.%'").all()
  if (!rows.length) return null
  const raw = {}
  for (const row of rows) {
    const field = row.key.slice(4)
    if (!COS_PUBLIC_FIELDS.includes(field)) continue
    try { raw[field] = JSON.parse(row.value) } catch { /* skip */ }
  }
  const ts = conn.prepare("SELECT MAX(updated_at) AS ts FROM settings WHERE key LIKE 'cos.%'").get()
  const s = normalizeCosSettings(raw)
  s.updatedAt = Number(ts?.ts || 0) ? new Date(Number(ts.ts)).toISOString() : null
  s.credentialsBroken = false
  const sealedRow = conn.prepare("SELECT sealed FROM secrets WHERE key = 'cos.credentials'").get()
  if (sealedRow) {
    try {
      const secrets = unseal(JSON.parse(sealedRow.sealed))
      for (const k of COS_SECRET_FIELDS) s[k] = String(secrets[k] || '')
    } catch (err) {
      s.credentialsBroken = true
      logger.error('数据库中的 COS 凭据无法解密（加密密钥可能已更换），请重新填写 SecretId', { error: err.message })
    }
  }
  return s
}

export function writeCosSettings(settings) {
  const s = normalizeCosSettings(settings)
  const now = Date.now()
  const secrets = {}
  for (const k of COS_SECRET_FIELDS) secrets[k] = String(s[k] || '')
  return transaction(() => {
    const conn = getDb()
    const upsert = conn.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
    for (const k of COS_PUBLIC_FIELDS) upsert.run(`cos.${k}`, JSON.stringify(s[k]), now)
    conn.prepare('INSERT OR REPLACE INTO secrets (key, sealed, updated_at) VALUES (?, ?, ?)')
      .run('cos.credentials', JSON.stringify(seal(secrets)), now)
  })
}

export function deleteCosSettings() {
  return transaction(() => {
    const conn = getDb()
    const a = conn.prepare("DELETE FROM settings WHERE key LIKE 'cos.%'").run().changes
    const b = conn.prepare("DELETE FROM secrets WHERE key = 'cos.credentials'").run().changes
    return a + b
  })
}

/* ---------------- 七牛云 KODO / 又拍云 USS 配置 ---------------- */

/**
 * 四个云后端共用 settings / secrets 两张表，靠 `oss.` / `cos.` / `kodo.` / `uss.`
 * 前缀区分，好处是备份、迁移、密钥轮换逻辑完全复用，不需要新表。
 *
 * OSS / COS 的实现保留在上方原样（历史代码），新增的两个后端在这里用同一份
 * 工厂生成，避免再复制四段几乎相同的 SQL。非敏感字段落 settings，
 * 凭据经 AES-256-GCM 加密后落 secrets。
 */
function cloudSettingsIO({ prefix, publicFields, secretFields, normalize, label, credentialHint }) {
  const like = `${prefix}.%`
  const secretKey = `${prefix}.credentials`
  const skip = prefix.length + 1

  function read() {
    const conn = getDb()
    const rows = conn.prepare('SELECT key, value FROM settings WHERE key LIKE ?').all(like)
    if (!rows.length) return null
    const raw = {}
    for (const row of rows) {
      const field = row.key.slice(skip)
      if (!publicFields.includes(field)) continue
      try { raw[field] = JSON.parse(row.value) } catch { /* skip */ }
    }
    const ts = conn.prepare('SELECT MAX(updated_at) AS ts FROM settings WHERE key LIKE ?').get(like)
    const s = normalize(raw)
    s.updatedAt = Number(ts?.ts || 0) ? new Date(Number(ts.ts)).toISOString() : null
    s.credentialsBroken = false
    const sealedRow = conn.prepare('SELECT sealed FROM secrets WHERE key = ?').get(secretKey)
    if (sealedRow) {
      try {
        const secrets = unseal(JSON.parse(sealedRow.sealed))
        for (const k of secretFields) s[k] = String(secrets[k] || '')
      } catch (err) {
        s.credentialsBroken = true
        logger.error(`数据库中的 ${label} 凭据无法解密（加密密钥可能已更换），请重新填写${credentialHint}`, { error: err.message })
      }
    }
    return s
  }

  function write(settings) {
    const s = normalize(settings)
    const now = Date.now()
    const secrets = {}
    for (const k of secretFields) secrets[k] = String(s[k] || '')
    return transaction(() => {
      const conn = getDb()
      const upsert = conn.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
      for (const k of publicFields) upsert.run(`${prefix}.${k}`, JSON.stringify(s[k]), now)
      conn.prepare('INSERT OR REPLACE INTO secrets (key, sealed, updated_at) VALUES (?, ?, ?)')
        .run(secretKey, JSON.stringify(seal(secrets)), now)
    })
  }

  function remove() {
    return transaction(() => {
      const conn = getDb()
      const a = conn.prepare('DELETE FROM settings WHERE key LIKE ?').run(like).changes
      const b = conn.prepare('DELETE FROM secrets WHERE key = ?').run(secretKey).changes
      return a + b
    })
  }

  return { read, write, remove, prefix, publicFields, secretFields, normalize, secretKey }
}

const KODO_IO = cloudSettingsIO({
  prefix: 'kodo', label: 'KODO', credentialHint: ' AccessKey / SecretKey',
  publicFields: KODO_PUBLIC_FIELDS, secretFields: KODO_SECRET_FIELDS,
  normalize: normalizeKodoSettings
})
const USS_IO = cloudSettingsIO({
  prefix: 'uss', label: 'USS', credentialHint: '操作员与密码',
  publicFields: USS_PUBLIC_FIELDS, secretFields: USS_SECRET_FIELDS,
  normalize: normalizeUssSettings
})

/** 含明文凭据，仅供服务端内部使用；接口层必须经 maskKodoView() 脱敏。 */
export function readKodoSettings() { return KODO_IO.read() }
export function writeKodoSettings(settings) { return KODO_IO.write(settings) }
export function deleteKodoSettings() { return KODO_IO.remove() }

/** 含明文凭据，仅供服务端内部使用；接口层必须经 maskUssView() 脱敏。 */
export function readUssSettings() { return USS_IO.read() }
export function writeUssSettings(settings) { return USS_IO.write(settings) }
export function deleteUssSettings() { return USS_IO.remove() }

/** 供 replaceConfigData() 在同一事务内内联写入，不能调用会另开事务的 write()。 */
function inlineCloudSettings(conn, upsert, putSecret, io, value, now) {
  const s = io.normalize(value)
  for (const k of io.publicFields) upsert.run(`${io.prefix}.${k}`, JSON.stringify(s[k]), now)
  const secrets = {}
  for (const k of io.secretFields) secrets[k] = String(s[k] || '')
  putSecret.run(io.secretKey, JSON.stringify(seal(secrets)), now)
}

/* ---------------- 配置导入（备份恢复） ---------------- */

/**
 * 在一个事务里替换全部「配置类」数据。
 *
 * 只动 settings / secrets 里的配置项与 meta 三键；分享记录、收集任务、登录日志、
 * 管理员密码哈希、迁移标记一概不碰。导入失败时事务回滚，不会留下半套配置。
 * 这里内联了写云存储配置的语句，因为 writeOssSettings 内部会另开事务，不能嵌套。
 */
export function replaceConfigData(data = {}) {
  return transaction(() => {
    const conn = getDb()
    const now = Date.now()
    const del = conn.prepare('DELETE FROM settings WHERE key = ?')
    for (const key of EDITABLE_KEYS) del.run(key)
    conn.prepare("DELETE FROM settings WHERE key LIKE 'oss.%'").run()
    conn.prepare("DELETE FROM settings WHERE key LIKE 'cos.%'").run()
    conn.prepare("DELETE FROM settings WHERE key LIKE 'kodo.%'").run()
    conn.prepare("DELETE FROM settings WHERE key LIKE 'uss.%'").run()
    conn.prepare("DELETE FROM secrets WHERE key IN ('oss.credentials','cos.credentials','kodo.credentials','uss.credentials')").run()

    const upsert = conn.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
    const putSecret = conn.prepare('INSERT OR REPLACE INTO secrets (key, sealed, updated_at) VALUES (?, ?, ?)')
    let settingCount = 0
    for (const [key, value] of Object.entries(data.settings || {})) {
      if (!EDITABLE_KEYS.has(key)) continue
      upsert.run(key, JSON.stringify(value), now)
      settingCount++
    }

    if (data.oss) {
      const s = normalizeSettings(data.oss)
      for (const k of OSS_PUBLIC_FIELDS) upsert.run(`oss.${k}`, JSON.stringify(s[k]), now)
      const secrets = {}
      for (const k of OSS_SECRET_FIELDS) secrets[k] = String(s[k] || '')
      putSecret.run('oss.credentials', JSON.stringify(seal(secrets)), now)
    }
    if (data.cos) {
      const s = normalizeCosSettings(data.cos)
      for (const k of COS_PUBLIC_FIELDS) upsert.run(`cos.${k}`, JSON.stringify(s[k]), now)
      const secrets = {}
      for (const k of COS_SECRET_FIELDS) secrets[k] = String(s[k] || '')
      putSecret.run('cos.credentials', JSON.stringify(seal(secrets)), now)
    }
    if (data.kodo) inlineCloudSettings(conn, upsert, putSecret, KODO_IO, data.kodo, now)
    if (data.uss) inlineCloudSettings(conn, upsert, putSecret, USS_IO, data.uss, now)
    if (data.meta) {
      const stmt = conn.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
      for (const k of META_KEYS) stmt.run(k, JSON.stringify(data.meta[k] ?? (k === 'hidden' ? [] : {})))
    }
    return {
      settings: settingCount, oss: !!data.oss, cos: !!data.cos,
      kodo: !!data.kodo, uss: !!data.uss, meta: !!data.meta
    }
  })
}

/* ---------------- 管理员密码 ---------------- */

/**
 * ONLYOFFICE 的 JWT 密钥：网页可改，但密钥本身绝不出现在任何接口响应里。
 *
 * 以前只能由环境变量 ONLYOFFICE_JWT_SECRET 提供，改一次密钥就要重建容器；
 * 这段把它挪进 secrets 表（AES-256-GCM，与云存储凭据共用 .settings.key），
 * 保存后调用 reloadConfig() 即可生效，无需重启。
 *
 * 读取时环境变量仍然优先（见 config/index.js），避免已经写在 compose 里的
 * 部署被网页上的旧值悄悄覆盖。密钥不进 EDITABLE_KEYS，因此「恢复默认」不会误删。
 */
const OFFICE_JWT_KEY = 'office.jwt'

export function readOfficeJwtSecret() {
  const row = getDb()
    .prepare('SELECT sealed, updated_at FROM secrets WHERE key = ?')
    .get(OFFICE_JWT_KEY)
  if (!row) return { secret: '', updatedAt: null }
  try {
    const rec = unseal(JSON.parse(row.sealed))
    return { secret: String(rec?.secret || ''), updatedAt: Number(rec?.updatedAt || row.updated_at) || null }
  } catch (err) {
    logger.error('数据库中的 ONLYOFFICE 密钥无法解密（加密密钥可能已更换），请在网页重新填写', { error: err.message })
    return { secret: '', updatedAt: null }
  }
}

/** 传空字符串表示清除网页保存的密钥（之后回到环境变量或"未配置"）。 */
export function writeOfficeJwtSecret(secret) {
  const value = String(secret || '')
  if (!value) {
    getDb().prepare('DELETE FROM secrets WHERE key = ?').run(OFFICE_JWT_KEY)
    return null
  }
  const now = Date.now()
  getDb().prepare('INSERT OR REPLACE INTO secrets (key, sealed, updated_at) VALUES (?, ?, ?)')
    .run(OFFICE_JWT_KEY, JSON.stringify(seal({ secret: value, updatedAt: now })), now)
  return now
}

/**
 * 网页「重置密码」写入的记录，独立于站点配置：
 * - 只存 bcrypt 哈希，再用 AES-256-GCM 加密（与 OSS 凭据共用 .settings.key）。
 * - version 随每次密码变更递增，JWT 中带上它，使修改前签发的令牌永久失效。
 * - 不在 EDITABLE_KEYS 白名单内，因此「恢复默认」不会误删账户凭据。
 */
export function readAdminPasswordRecord() {
  const row = getDb()
    .prepare('SELECT sealed, updated_at FROM secrets WHERE key = ?')
    .get(ADMIN_PASSWORD_KEY)
  if (!row) return null
  try {
    const rec = unseal(JSON.parse(row.sealed))
    if (!validPasswordRecord(rec)) throw new Error('密码哈希无效')
    return {
      username: rec.username,
      weak: !!rec.weak,
      isDefault: !!rec.isDefault,
      hash: rec.hash,
      version: Number(rec.version) || 0,
      updatedAt: Number(rec.updatedAt || row.updated_at) || null
    }
  } catch (err) {
    throw new Error('管理员记录无法读取，请检查数据库和站点加密密钥', { cause: err })
  }
}

// 只在首次初始化时读取环境变量，密钥不进入可编辑设置或站点接口。
export function signingKeys(create) {
  const key = 'auth.signing.v1'
  return transaction(() => {
    const row = getDb().prepare('SELECT sealed FROM secrets WHERE key = ?').get(key)
    if (row) {
      try { return unseal(JSON.parse(row.sealed)) }
      catch (cause) { throw new Error('无法解密签名密钥，请检查站点加密密钥', { cause }) }
    }
    const keys = create()
    getDb().prepare('INSERT INTO secrets (key, sealed, updated_at) VALUES (?, ?, ?)')
      .run(key, JSON.stringify(seal(keys)), Date.now())
    return keys
  })
}

export function writeAdminPasswordRecord(rec) {
  getDb().prepare('INSERT OR REPLACE INTO secrets (key, sealed, updated_at) VALUES (?, ?, ?)')
    .run(ADMIN_PASSWORD_KEY, JSON.stringify(seal(rec)), Date.now())
}

export function deleteAdminPasswordRecord() {
  return getDb().prepare('DELETE FROM secrets WHERE key = ?').run(ADMIN_PASSWORD_KEY).changes
}

/* ---------------- 站点元数据 ---------------- */

export function trashRecords() {
  return getDb().prepare('SELECT record FROM trash').all().map(row => JSON.parse(row.record))
}

export function saveTrash(row) {
  getDb().prepare('INSERT OR REPLACE INTO trash (id, record) VALUES (?, ?)').run(row.id, JSON.stringify(row))
}

export function forgetTrash(id) {
  getDb().prepare('DELETE FROM trash WHERE id = ?').run(id)
}

// 永久清理后无需留存明文路径，旧临时链接仍须保持失效。
const linkPathKey = path => createHash('sha256').update(path).digest('hex')

export function tempLinkRevoked(paths, issuedAt) {
  const stmt = getDb().prepare('SELECT revoked_at FROM link_revocations WHERE path = ?')
  return paths.some(path => stmt.get(linkPathKey(path))?.revoked_at >= issuedAt)
}

export function revokePathLinks(path) {
  transaction(() => {
    getDb().prepare('INSERT OR REPLACE INTO link_revocations VALUES (?, ?)').run(linkPathKey(path), Date.now())
    const match = " WHERE path = ? OR instr(path, ? || '/') = 1"
    getDb().prepare('UPDATE shares SET disabled = 1' + match).run(path, path)
    getDb().prepare('UPDATE download_links SET revoked = 1' + match).run(path, path)
  })
}

export function readMeta() {
  return {
    folderPasswords: metaRow('folderPasswords', {}),
    hidden: metaRow('hidden', []),
    settings: metaRow('settings', {})
  }
}

/** 一次写入全部元数据，替代旧版 JSON「串行写队列」；SQLite 事务天然保证原子性。 */
export function writeMeta(data) {
  return transaction(() => {
    const stmt = getDb().prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
    for (const k of META_KEYS) stmt.run(k, JSON.stringify(data[k] ?? (k === 'hidden' ? [] : {})))
  })
}

/* ---------------- 分享记录 ---------------- */

/** 排序列白名单：列名会拼进 SQL，只允许固定枚举，杜绝注入。 */
const SHARE_SORTS = { created: 'created_at', views: 'views', downloads: 'downloads', expires: 'expires_at', code: 'code', name: 'name' }

function shareRow(row) {
  if (!row) return null
  return {
    id: row.id,
    code: row.code,
    path: row.path,
    name: row.name,
    isDir: !!row.is_dir,
    kind: row.kind || 'other',
    size: Number(row.size) || 0,
    backend: row.backend || 'local',
    requireCode: !!row.require_code,
    expireMode: row.expire_mode,
    expireDays: row.expire_days ?? null,
    expiresAt: row.expires_at ?? null,
    views: Number(row.views) || 0,
    downloads: Number(row.downloads) || 0,
    disabled: !!row.disabled,
    createdAt: Number(row.created_at) || 0,
    lastViewAt: row.last_view_at ?? null
  }
}

export function insertShare(rec) {
  getDb().prepare(`
    INSERT INTO shares (id, code, path, name, is_dir, kind, size, backend, require_code,
                        expire_mode, expire_days, expires_at, views, downloads, disabled,
                        created_at, last_view_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    rec.id, rec.code, rec.path, rec.name, rec.isDir ? 1 : 0, rec.kind || 'other',
    Number(rec.size) || 0, rec.backend || 'local', rec.requireCode ? 1 : 0,
    rec.expireMode, rec.expireDays ?? null, rec.expiresAt ?? null,
    Number(rec.views) || 0, Number(rec.downloads) || 0, rec.disabled ? 1 : 0,
    Number(rec.createdAt) || Date.now(), rec.lastViewAt ?? null
  )
  return selectShare(rec.id)
}

export function selectShare(id) {
  return shareRow(getDb().prepare('SELECT * FROM shares WHERE id = ?').get(String(id)))
}

/**
 * 记录列表：关键词匹配文件名/路径，status 过滤有效/过期/已取消。
 * 过期判定用当前时间戳比较，避免「到期了但仍显示有效」。
 */
export function selectShares({ keyword = '', status = 'all', sort = 'created', dir = 'desc', limit = 100, offset = 0 } = {}) {
  const order = SHARE_SORTS[sort] || SHARE_SORTS.created
  // expires_at 为 NULL（永久）时，升序把它放到最后
  const orderSql = order === 'expires_at'
    ? `CASE WHEN expires_at IS NULL THEN 1 ELSE 0 END, expires_at ${dir === 'asc' ? 'ASC' : 'DESC'}`
    : `${order} ${dir === 'asc' ? 'ASC' : 'DESC'}`
  const where = []
  const params = []
  const kw = String(keyword || '').trim()
  if (kw) { where.push('(name LIKE ? OR path LIKE ?)'); params.push(`%${kw}%`, `%${kw}%`) }
  const now = Date.now()
  if (status === 'active') { where.push('disabled = 0 AND (expires_at IS NULL OR expires_at > ?)'); params.push(now) }
  else if (status === 'expired') { where.push('disabled = 0 AND expires_at IS NOT NULL AND expires_at <= ?'); params.push(now) }
  else if (status === 'disabled') where.push('disabled = 1')
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const total = Number(getDb().prepare(`SELECT COUNT(*) AS n FROM shares ${clause}`).get(...params)?.n || 0)
  const rows = getDb()
    .prepare(`SELECT * FROM shares ${clause} ORDER BY ${orderSql} LIMIT ? OFFSET ?`)
    .all(...params, Math.max(1, Math.min(500, Number(limit) || 100)), Math.max(0, Number(offset) || 0))
  return { total, rows: rows.map(shareRow) }
}

export function updateShareRow(id, patch = {}) {
  const cols = {
    code: 'code', requireCode: 'require_code', expireMode: 'expire_mode',
    expireDays: 'expire_days', expiresAt: 'expires_at', disabled: 'disabled', name: 'name'
  }
  const sets = []
  const params = []
  for (const [key, col] of Object.entries(cols)) {
    if (!(key in patch)) continue
    let v = patch[key]
    if (key === 'requireCode' || key === 'disabled') v = v ? 1 : 0
    sets.push(`${col} = ?`)
    params.push(v ?? null)
  }
  if (!sets.length) return selectShare(id)
  getDb().prepare(`UPDATE shares SET ${sets.join(', ')} WHERE id = ?`).run(...params, String(id))
  return selectShare(id)
}

export function deleteShareRow(id) {
  return getDb().prepare('DELETE FROM shares WHERE id = ?').run(String(id)).changes
}

export function deleteShareRows(ids = []) {
  if (!ids.length) return 0
  const stmt = getDb().prepare('DELETE FROM shares WHERE id = ?')
  return transaction(() => ids.reduce((n, id) => n + Number(stmt.run(String(id)).changes || 0), 0))
}

/** 浏览次数 / 下载次数自增；浏览量只在真正打开分享页时记一次。 */
export function bumpShare(id, { view = false, download = false } = {}) {
  const sets = []
  const params = []
  if (view) { sets.push('views = views + 1', 'last_view_at = ?'); params.push(Date.now()) }
  if (download) sets.push('downloads = downloads + 1')
  if (!sets.length) return
  getDb().prepare(`UPDATE shares SET ${sets.join(', ')} WHERE id = ?`).run(...params, String(id))
}

/** 清理失效超过 retentionMs 的记录（默认由服务层传入 365 天）。 */
export function pruneShares(retentionMs) {
  const now = Date.now()
  const cutoff = now - retentionMs
  const a = getDb()
    .prepare('DELETE FROM shares WHERE disabled = 1 AND created_at < ?')
    .run(cutoff).changes
  const b = getDb()
    .prepare('DELETE FROM shares WHERE expires_at IS NOT NULL AND expires_at < ?')
    .run(now - retentionMs).changes
  return Number(a || 0) + Number(b || 0)
}

export function shareStats() {
  const conn = getDb()
  const now = Date.now()
  const total = Number(conn.prepare('SELECT COUNT(*) AS n FROM shares').get()?.n || 0)
  const active = Number(conn.prepare('SELECT COUNT(*) AS n FROM shares WHERE disabled = 0 AND (expires_at IS NULL OR expires_at > ?)').get(now)?.n || 0)
  const views = Number(conn.prepare('SELECT SUM(views) AS n FROM shares').get()?.n || 0)
  const downloads = Number(conn.prepare('SELECT SUM(downloads) AS n FROM shares').get()?.n || 0)
  return { total, active, expired: total - active, views, downloads }
}

/* ---------------- 免登录下载链接 ---------------- */

function downloadLinkRow(row) {
  if (!row) return null
  return {
    id: String(row.id),
    tokenHash: row.token_hash,
    path: row.path,
    name: row.name,
    size: Number(row.size) || 0,
    expiresAt: row.expires_at ?? null,
    downloads: Number(row.downloads) || 0,
    lastDownloadAt: row.last_download_at ?? null,
    revoked: !!row.revoked,
    createdAt: Number(row.created_at) || 0,
    createdBy: row.created_by ?? null
  }
}

export function insertDownloadLink(rec) {
  getDb().prepare(`
    INSERT INTO download_links (id, token_hash, path, name, size, expires_at, downloads, last_download_at,
                                revoked, created_at, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    String(rec.id), String(rec.tokenHash), rec.path, rec.name, Number(rec.size) || 0, rec.expiresAt ?? null,
    Number(rec.downloads) || 0, rec.lastDownloadAt ?? null, rec.revoked ? 1 : 0,
    Number(rec.createdAt) || Date.now(), rec.createdBy ?? null
  )
  return selectDownloadLink(rec.id)
}

export function selectDownloadLink(id) {
  return downloadLinkRow(getDb().prepare('SELECT * FROM download_links WHERE id = ?').get(String(id)))
}

/** 匿名入口只拿到随机 token，先哈希再查库；库里从不保存明文 token。 */
export function selectDownloadLinkByTokenHash(hash) {
  return downloadLinkRow(getDb().prepare('SELECT * FROM download_links WHERE token_hash = ?').get(String(hash)))
}

/** 按文件列链接（默认只列该路径最近 50 条）；path 省略时列全站最近 200 条。 */
export function selectDownloadLinks({ path = '', limit = 50 } = {}) {
  const n = Math.max(1, Math.min(200, Number(limit) || 50))
  const sql = path
    ? 'SELECT * FROM download_links WHERE path = ? ORDER BY created_at DESC LIMIT ?'
    : 'SELECT * FROM download_links ORDER BY created_at DESC LIMIT ?'
  const rows = path
    ? getDb().prepare(sql).all(String(path), n)
    : getDb().prepare(sql).all(n)
  return rows.map(downloadLinkRow)
}

/** 撤销是软删除：保留记录用于展示「已撤销」，同时让 verify() 立刻拒绝该 jti。 */
export function revokeDownloadLink(id) {
  return Number(getDb().prepare('UPDATE download_links SET revoked = 1 WHERE id = ?').run(String(id)).changes || 0)
}

/** 记一次成功下载。HEAD 探测与 Range 续传由服务层过滤后再调用，避免重复计数。 */
export function bumpDownloadLink(id) {
  const now = Date.now()
  getDb().prepare('UPDATE download_links SET downloads = downloads + 1, last_download_at = ? WHERE id = ?').run(now, String(id))
}

/** 清理过期/撤销超过一年的记录，防止匿名链接表无限增长。 */
export function pruneDownloadLinks(retentionMs = 365 * 24 * 3600 * 1000) {
  const cutoff = Date.now() - retentionMs
  const a = getDb().prepare('DELETE FROM download_links WHERE revoked = 1 AND created_at < ?').run(cutoff).changes
  const b = getDb().prepare('DELETE FROM download_links WHERE expires_at IS NOT NULL AND expires_at < ?').run(cutoff).changes
  return Number(a || 0) + Number(b || 0)
}

/* ---------------- 文件收集 ---------------- */

function collectRow(row) {
  if (!row) return null
  return {
    id: row.id,
    name: row.name || '',
    description: row.description || '',
    path: row.path,
    requireCode: !!row.require_code,
    code: row.code || '',
    expireMode: row.expire_mode || 'forever',
    expireDays: row.expire_days ?? null,
    expiresAt: row.expires_at ?? null,
    maxSize: row.max_size ?? null,
    disabled: !!row.disabled,
    views: Number(row.views) || 0,
    files: Number(row.files) || 0,
    bytes: Number(row.bytes) || 0,
    createdAt: Number(row.created_at) || 0,
    updatedAt: row.updated_at ?? null
  }
}

export function insertCollect(rec) {
  getDb().prepare(`
    INSERT INTO collects (id, name, description, path, require_code, code, expire_mode, expire_days,
                          expires_at, max_size, disabled, views, files, bytes, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    rec.id, rec.name, rec.description || '', rec.path, rec.requireCode ? 1 : 0, rec.code || null,
    rec.expireMode || 'forever', rec.expireDays ?? null, rec.expiresAt ?? null, rec.maxSize ?? null,
    rec.disabled ? 1 : 0, Number(rec.views) || 0, Number(rec.files) || 0, Number(rec.bytes) || 0,
    Number(rec.createdAt) || Date.now(), rec.updatedAt ?? null
  )
  return selectCollect(rec.id)
}

export function selectCollect(id) {
  return collectRow(getDb().prepare('SELECT * FROM collects WHERE id = ?').get(String(id)))
}

export function selectCollects({ keyword = '', status = 'all', limit = 100, offset = 0 } = {}) {
  const where = []
  const params = []
  const kw = String(keyword || '').trim()
  if (kw) { where.push('(name LIKE ? OR description LIKE ? OR path LIKE ?)'); params.push(`%${kw}%`, `%${kw}%`, `%${kw}%`) }
  const now = Date.now()
  if (status === 'active') { where.push('disabled = 0 AND (expires_at IS NULL OR expires_at > ?)'); params.push(now) }
  else if (status === 'expired') { where.push('disabled = 0 AND expires_at IS NOT NULL AND expires_at <= ?'); params.push(now) }
  else if (status === 'disabled') where.push('disabled = 1')
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const total = Number(getDb().prepare(`SELECT COUNT(*) AS n FROM collects ${clause}`).get(...params)?.n || 0)
  const rows = getDb()
    .prepare(`SELECT * FROM collects ${clause} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
    .all(...params, Math.max(1, Math.min(500, Number(limit) || 100)), Math.max(0, Number(offset) || 0))
  return { total, rows: rows.map(collectRow) }
}

export function updateCollectRow(id, patch = {}) {
  const cols = {
    name: 'name', description: 'description', path: 'path',
    requireCode: 'require_code', code: 'code',
    expireMode: 'expire_mode', expireDays: 'expire_days', expiresAt: 'expires_at',
    maxSize: 'max_size', disabled: 'disabled'
  }
  const sets = []
  const params = []
  for (const [key, col] of Object.entries(cols)) {
    if (!(key in patch)) continue
    let v = patch[key]
    if (key === 'requireCode' || key === 'disabled') v = v ? 1 : 0
    sets.push(`${col} = ?`)
    params.push(v ?? null)
  }
  if (!sets.length) return selectCollect(id)
  sets.push('updated_at = ?')
  params.push(Date.now(), String(id))
  getDb().prepare(`UPDATE collects SET ${sets.join(', ')} WHERE id = ?`).run(...params)
  return selectCollect(id)
}

export function deleteCollectRow(id) {
  const n = getDb().prepare('DELETE FROM collects WHERE id = ?').run(String(id)).changes
  if (n) getDb().prepare('DELETE FROM collect_items WHERE collect_id = ?').run(String(id))
  return n
}

/** 计数累加：浏览量、收件数、累计字节。用 SQL 自增避免并发覆盖。 */
export function bumpCollect(id, { view = false, files = 0, bytes = 0 } = {}) {
  getDb().prepare(`
    UPDATE collects SET views = views + ?, files = files + ?, bytes = bytes + ? WHERE id = ?
  `).run(view ? 1 : 0, Number(files) || 0, Number(bytes) || 0, String(id))
}

function collectItemRow(row) {
  if (!row) return null
  return {
    id: Number(row.id),
    collectId: row.collect_id,
    name: row.name,
    path: row.path,
    size: Number(row.size) || 0,
    note: row.note || '',
    ip: row.ip || '',
    ua: row.ua || '',
    createdAt: Number(row.created_at) || 0
  }
}

export function insertCollectItem(rec) {
  const info = getDb().prepare(`
    INSERT INTO collect_items (collect_id, name, path, size, note, ip, ua, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    rec.collectId, rec.name, rec.path, Number(rec.size) || 0, rec.note || null,
    rec.ip || null, rec.ua || null, Number(rec.createdAt) || Date.now()
  )
  return collectItemRow(getDb().prepare('SELECT * FROM collect_items WHERE id = ?').get(info.lastInsertRowid))
}

export function selectCollectItems(collectId, { limit = 200, offset = 0 } = {}) {
  const rows = getDb()
    .prepare('SELECT * FROM collect_items WHERE collect_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?')
    .all(String(collectId), Math.max(1, Math.min(500, Number(limit) || 200)), Math.max(0, Number(offset) || 0))
  return rows.map(collectItemRow)
}

export function collectItemCount(collectId) {
  return Number(getDb().prepare('SELECT COUNT(*) AS n FROM collect_items WHERE collect_id = ?').get(String(collectId))?.n || 0)
}

/** 收集任务删除后，提交记录一并清理；文件本体保留在存储目录，由管理员自行处理。 */
export function deleteCollectItemsOf(collectId) {
  return getDb().prepare('DELETE FROM collect_items WHERE collect_id = ?').run(String(collectId)).changes
}

/* ---------------- 登录日志 ---------------- */

/** 结果白名单：同时用于前端筛选参数的校验，避免拼进 SQL。 */
export const LOGIN_RESULTS = ['success', 'failed', 'captcha', 'locked', 'logout']

function loginLogRow(row) {
  if (!row) return null
  return {
    id: Number(row.id),
    username: row.username || '',
    result: row.result,
    reason: row.reason || '',
    ip: row.ip || '',
    location: row.location || '',
    browser: row.browser || '',
    browserVersion: row.browser_ver || '',
    os: row.os || '',
    device: row.device || '',
    ua: row.ua || '',
    createdAt: Number(row.created_at) || 0
  }
}

export function insertLoginLog(rec) {
  const info = getDb().prepare(`
    INSERT INTO login_logs (username, result, reason, ip, location, browser, browser_ver, os, device, ua, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    rec.username || '', rec.result, rec.reason || '', rec.ip || '', rec.location || '',
    rec.browser || '', rec.browserVersion || '', rec.os || '', rec.device || '',
    String(rec.ua || '').slice(0, 400), Number(rec.createdAt) || Date.now()
  )
  return Number(info.lastInsertRowid)
}

/** 异步解析出归属地后回填（只更新一次，避免覆盖人工判断）。 */
export function updateLoginLogLocation(id, location) {
  if (!location) return 0
  return getDb().prepare('UPDATE login_logs SET location = ? WHERE id = ?').run(String(location), Number(id)).changes
}

/**
 * 列表：result / keyword（IP、用户名、地点、浏览器）/ range（24h / 7d / 30d / all）过滤。
 * 按时间倒序，limit 上限 200，防止一次拉爆内存。
 */
export function selectLoginLogs({ result = 'all', keyword = '', range = 'all', limit = 50, offset = 0 } = {}) {
  const where = []
  const params = []
  if (LOGIN_RESULTS.includes(result)) { where.push('result = ?'); params.push(result) }
  const kw = String(keyword || '').trim()
  if (kw) {
    where.push('(ip LIKE ? OR username LIKE ? OR location LIKE ? OR browser LIKE ? OR os LIKE ? OR device LIKE ?)')
    for (let i = 0; i < 6; i++) params.push(`%${kw}%`)
  }
  const spans = { '24h': 86400000, '7d': 7 * 86400000, '30d': 30 * 86400000 }
  if (spans[range]) { where.push('created_at >= ?'); params.push(Date.now() - spans[range]) }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const conn = getDb()
  const total = Number(conn.prepare(`SELECT COUNT(*) AS n FROM login_logs ${clause}`).get(...params)?.n || 0)
  const rows = conn
    .prepare(`SELECT * FROM login_logs ${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...params, Math.max(1, Math.min(200, Number(limit) || 50)), Math.max(0, Number(offset) || 0))
  return { total, rows: rows.map(loginLogRow) }
}

/** 统计卡 + 最近 7 天趋势（按服务器本地时区切天）。 */
export function loginLogStats(days = 7) {
  const conn = getDb()
  const one = sql => Number(conn.prepare(sql).get()?.n || 0)
  const dayStart = new Date()
  dayStart.setHours(0, 0, 0, 0)
  const todayStart = dayStart.getTime()
  const success = one(`SELECT COUNT(*) AS n FROM login_logs WHERE result = 'success'`)
  const failed = one(`SELECT COUNT(*) AS n FROM login_logs WHERE result IN ('failed','captcha','locked')`)
  const todaySuccess = one(`SELECT COUNT(*) AS n FROM login_logs WHERE result = 'success' AND created_at >= ${todayStart}`)
  const todayFailed = one(`SELECT COUNT(*) AS n FROM login_logs WHERE result IN ('failed','captcha','locked') AND created_at >= ${todayStart}`)
  const ips = one('SELECT COUNT(DISTINCT ip) AS n FROM login_logs')
  const lastFail = Number(conn.prepare(
    `SELECT MAX(created_at) AS n FROM login_logs WHERE result IN ('failed','captcha','locked')`
  ).get()?.n || 0)

  const spanStart = new Date(dayStart)
  spanStart.setDate(spanStart.getDate() - (days - 1))
  const grouped = conn.prepare(`
    SELECT date(created_at / 1000, 'unixepoch', 'localtime') AS d, result, COUNT(*) AS n
    FROM login_logs WHERE created_at >= ? GROUP BY d, result
  `).all(spanStart.getTime())
  const buckets = new Map()
  // 键必须用本地日期（与 SQLite 的 localtime 分组保持一致）；
  // 用 toISOString 会按 UTC 切天，东八区凌晨会把今天的记录算到昨天。
  const dayKey = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  for (let i = 0; i < days; i++) {
    const d = new Date(spanStart)
    d.setDate(d.getDate() + i)
    buckets.set(dayKey(d), { date: dayKey(d), success: 0, failed: 0 })
  }
  for (const row of grouped) {
    const bucket = buckets.get(row.d)
    if (!bucket) continue
    if (row.result === 'success') bucket.success += Number(row.n) || 0
    else if (row.result !== 'logout') bucket.failed += Number(row.n) || 0
  }
  return {
    total: success + failed + one(`SELECT COUNT(*) AS n FROM login_logs WHERE result = 'logout'`),
    success, failed, todaySuccess, todayFailed, ips, lastFailAt: lastFail || null,
    daily: [...buckets.values()]
  }
}

/** 清理：before 之前（含）的记录；不传则清空全部。返回删除条数。 */
export function clearLoginLogs(before) {
  const b = Number(before)
  if (!Number.isFinite(b) || b <= 0) return Number(getDb().prepare('DELETE FROM login_logs').run().changes || 0)
  return Number(getDb().prepare('DELETE FROM login_logs WHERE created_at <= ?').run(b).changes || 0)
}

export function pruneLoginLogs(before) {
  const b = Number(before)
  if (!Number.isFinite(b) || b <= 0) return 0
  return Number(getDb().prepare('DELETE FROM login_logs WHERE created_at < ?').run(b).changes || 0)
}

/* ---------------- 整库快照 / 恢复 ---------------- */

/** 会被整库备份带走的业务表，同时用于恢复前的完整性核对。 */
export const DATA_TABLES = ['settings', 'secrets', 'meta', 'shares', 'download_links', 'collects', 'collect_items', 'login_logs']

/** 恢复点目录：刻意放在 config/ 而不是 data/，避免被文件接口当成用户文件下载。 */
export function backupDir() {
  return path.join(path.dirname(dbFilePath()), 'backups')
}

function validPasswordRecord(rec) {
  return /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(rec?.hash || '') &&
    (rec.username === undefined || (typeof rec.username === 'string' && !!rec.username.trim() &&
      rec.username.length <= 64 && !/[\u0000-\u001f\u007f]/.test(rec.username)))
}

// 迁移密钥只用于这一个副本，绝不导出源机器的主密钥。
const TRANSFER_KEY = 'backup.transfer.v1'
function rewriteSnapshot(file, edit) {
  const conn = new DatabaseSync(file)
  try {
    conn.exec('PRAGMA trusted_schema = OFF; PRAGMA journal_mode = DELETE; PRAGMA secure_delete = ON; BEGIN')
    edit(conn)
    conn.exec('COMMIT')
  } finally { conn.close() }
}

// VACUUM INTO 包含 WAL 中的已提交数据。自动恢复点保留本机加密，只有下载副本携带迁移密钥。
export function snapshotDatabase({ portableSettings } = {}) {
  const conn = getDb()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddrive-snapshot-'))
  const tmp = path.join(dir, 'snapshot.db')
  const literal = tmp.replace(/\\/g, '/').replace(/'/g, "''")
  try {
    conn.exec(`VACUUM INTO '${literal}'`)
    if (portableSettings) rewriteSnapshot(tmp, copy => {
      const key = randomBytes(32)
      const update = copy.prepare('UPDATE secrets SET sealed = ? WHERE key = ?')
      for (const row of copy.prepare('SELECT key, sealed FROM secrets').all()) {
        update.run(JSON.stringify(sealWith(key, unseal(JSON.parse(row.sealed)))), row.key)
      }
      copy.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(TRANSFER_KEY, key.toString('base64'))
      const insert = copy.prepare('INSERT OR IGNORE INTO settings (key,value,updated_at) VALUES (?,?,?)')
      for (const [name, value] of Object.entries(portableSettings)) {
        if (EDITABLE_KEYS.has(name) && value !== undefined) insert.run(name, JSON.stringify(value), Date.now())
      }
    })
    return fs.readFileSync(tmp)
  } finally {
    fs.rmSync(dir, { force: true, recursive: true })
  }
}

/** 只读检查一个 .db 文件：完整性 + 必备表 + 各表行数。恢复前必须先过这一关。 */
export function inspectDatabaseFile(file, { nativeBackup = false } = {}) {
  const conn = new DatabaseSync(file, { readOnly: true })
  try {
    conn.exec('PRAGMA trusted_schema = OFF')
    const integrity = conn.prepare('PRAGMA integrity_check').get()
    const verdict = Object.values(integrity || {})[0]
    if (String(verdict).toLowerCase() !== 'ok') throw new Error(`数据库完整性检查未通过：${verdict}`)
    const tables = conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name)
    const missing = ['settings', 'meta'].filter(t => !tables.includes(t))
    if (missing.length) throw new Error(`这不是 CloudDrive 的数据库（缺少 ${missing.join('/')} 表）`)
    const counts = {}
    if (nativeBackup) {
      if (conn.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('trigger','view')").get()) {
        throw new BadRequestError('备份包含不支持的数据库对象')
      }
      for (const table of DATA_TABLES) {
        const columns = db => db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(row => row.name)
        const incoming = new Set(columns(conn))
        if (!tables.includes(table) || columns(getDb()).some(name => !incoming.has(name))) {
          throw new BadRequestError('数据库结构不匹配，请选择当前版本的 CloudDrive 备份')
        }
      }
    }
    for (const t of DATA_TABLES) {
      counts[t] = tables.includes(t) ? Number(conn.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()?.n || 0) : 0
    }
    return { counts, tables, size: fs.statSync(file).size }
  } finally {
    conn.close()
  }
}

function stampName(date = new Date()) {
  const p = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
}

/** 落一个恢复点文件，返回相对 info。保留最近 8 份，避免反复导入把磁盘塞满。 */
export function writeSafetySnapshot(reason = 'restore') {
  const dir = backupDir()
  fs.mkdirSync(dir, { recursive: true })
  const name = `pre-${reason}-${stampName()}-${cryptoRandom()}.db`
  const file = path.join(dir, name)
  fs.writeFileSync(file, snapshotDatabase(), { mode: 0o600 })
  try { fs.chmodSync(file, 0o600) } catch { /* Windows 忽略 POSIX mode */ }
  pruneSafetySnapshots(8)
  return { name, size: fs.statSync(file).size, createdAt: Date.now() }
}

function cryptoRandom() {
  return Math.random().toString(36).slice(2, 6)
}

export function listSafetySnapshots() {
  const dir = backupDir()
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir)
    .filter(f => /^pre-.+\.db$/.test(f))
    .map(f => {
      const st = fs.statSync(path.join(dir, f))
      return { name: f, size: st.size, createdAt: st.mtimeMs }
    })
    .sort((a, b) => b.createdAt - a.createdAt)
}

export function pruneSafetySnapshots(keep = 8) {
  const list = listSafetySnapshots()
  for (const item of list.slice(keep)) {
    try { fs.rmSync(path.join(backupDir(), item.name), { force: true }) } catch { /* ignore */ }
  }
  return Math.max(0, list.length - keep)
}

/**
 * 用快照替换当前数据库。
 * 顺序：先落恢复点与内存副本 → 关闭连接 → 删掉 -wal/-shm（否则旧日志会把新库覆盖回旧状态）
 *      → 原子改名 → 重新打开。任一步失败都把内存副本写回并重新打开，避免服务停在半死状态。
 */
export function restoreDatabase(buffer, { reason = 'restore', nativeBackup = false, validate } = {}) {
  const file = dbFilePath()
  const tmp = `${file}.incoming-${Date.now()}`
  fs.writeFileSync(tmp, buffer, { mode: 0o600 })
  let incoming
  try {
    incoming = inspectDatabaseFile(tmp, { nativeBackup })
    if (nativeBackup) rewriteSnapshot(tmp, copy => {
      const transfer = copy.prepare('SELECT value FROM meta WHERE key = ?').get(TRANSFER_KEY)
      const key = transfer ? Buffer.from(transfer.value, 'base64') : settingsKeyMaterial().material
      const update = copy.prepare('UPDATE secrets SET sealed = ? WHERE key = ?')
      let account = false
      for (const row of copy.prepare('SELECT key, sealed FROM secrets').all()) {
        let rec
        try { rec = unsealWith(key, JSON.parse(row.sealed)) }
        catch { throw new BadRequestError('备份凭据损坏或旧版数据库缺少原密钥，当前数据库未更改。') }
        if (row.key === ADMIN_PASSWORD_KEY) {
          if (!validPasswordRecord(rec) || (transfer && !rec.username)) throw new BadRequestError('管理员记录无效')
          rec.version = randomInt(1, 2 ** 46)
          account = true
        }
        update.run(JSON.stringify(seal(rec)), row.key)
      }
      if (transfer && !account) throw new BadRequestError('迁移数据库缺少管理员账号')
      copy.prepare('DELETE FROM meta WHERE key = ?').run(TRANSFER_KEY)
    })
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    if (nativeBackup && !(err instanceof BadRequestError)) throw new BadRequestError('SQLite 备份损坏或格式不正确')
    throw err
  }

  let safety, current
  try {
    safety = writeSafetySnapshot(reason)
    current = fs.readFileSync(path.join(backupDir(), safety.name))
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    logger.error('恢复点写入失败，已取消恢复', { error: err.message })
    throw new Error('无法创建恢复点，已取消恢复')
  }
  closeDatabase()
  try {
    for (const ext of ['-wal', '-shm']) fs.rmSync(file + ext, { force: true })
    fs.renameSync(tmp, file)
    initDatabase()
    validate?.()
  } catch (err) {
    logger.error('数据库替换失败，正在回滚', { error: err.message })
    try {
      closeDatabase()
      fs.writeFileSync(file, current, { mode: 0o600 })
      for (const ext of ['-wal', '-shm']) fs.rmSync(file + ext, { force: true })
      initDatabase()
    } catch (rollbackErr) {
      logger.error('回滚失败，数据库可能不可用', { error: rollbackErr.message })
    }
    throw err
  } finally {
    fs.rmSync(tmp, { force: true })
  }
  return { safety, counts: countsView(incoming.counts), size: incoming.size }
}

/** 内部表名 → 前端使用的驼峰键，避免接口里混进 login_logs 这种命名。 */
export function countsView(c = {}) {
  return {
    settings: c.settings || 0, secrets: c.secrets || 0, meta: c.meta || 0,
    shares: c.shares || 0, downloadLinks: c.download_links || 0, collects: c.collects || 0,
    collectItems: c.collect_items || 0, loginLogs: c.login_logs || 0
  }
}

/**
 * 换机场景：备份里的凭据是用源机器密钥密封的，直接搬过来会 credentialsBroken。
 * 这里用源密钥解开、再用本机密钥重新密封写回，用户不必重新填 SecretKey。
 */
export function resealSecrets(sourceKey) {
  const conn = getDb()
  const target = settingsKeyMaterial().material
  const rows = conn.prepare('SELECT key, sealed FROM secrets').all()
  const update = conn.prepare('UPDATE secrets SET sealed = ? WHERE key = ?')
  let resealed = 0
  const failed = []
  for (const row of rows) {
    try {
      const plain = unsealWith(sourceKey, JSON.parse(row.sealed))
      update.run(JSON.stringify(sealWith(target, plain)), row.key)
      resealed++
    } catch {
      failed.push(row.key)
    }
  }
  return { resealed, failed, total: rows.length }
}

/* ---------------- 诊断信息（不含任何密钥） ---------------- */

export function dbInfo() {
  const conn = getDb()
  const file = dbFilePath()
  let size = 0
  try { size = fs.statSync(file).size } catch { /* ignore */ }
  const count = t => conn.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()?.n || 0
  return {
    driver: 'node:sqlite',
    file: path.basename(file),
    size,
    settingsCount: count('settings'),
    secretsCount: count('secrets'),
    metaKeys: count('meta'),
    shares: count('shares'),
    collects: count('collects'),
    collectItems: count('collect_items'),
    loginLogs: count('login_logs'),
    snapshots: listSafetySnapshots().length
  }
}
