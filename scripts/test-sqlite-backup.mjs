import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import express from 'express'
import * as db from '../server/config/db.js'
import { BackupService } from '../server/features/site/backup.service.js'
import { createSiteRouter } from '../server/features/site/site.routes.js'
import { reloadConfig, getConfig } from '../server/config/index.js'
import { AuthService } from '../server/features/auth/auth.service.js'
import { EDITABLE_KEYS } from '../server/config/schema.js'
import { DatabaseSync } from 'node:sqlite'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddrive-db-test-'))
Object.assign(process.env, {
  DB_PATH: path.join(root, 'test.db'), SETTINGS_ENCRYPTION_KEY: 'test-only',
  ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: '', ADMIN_PASSWORD_HASH: '',
  RUNTIME_SETTINGS_PATH: path.join(root, 'runtime.json'), METADATA_PATH: path.join(root, 'meta.json'),
  CONFIG_PATH: path.join(root, 'config.yaml'), DATA_ROOT: path.join(root, 'data')
})
const ctx = { router: { async rebuild(config) { this.config = config } } }
ctx.backup = new BackupService(ctx)
const app = express()
app.use(express.json(), createSiteRouter(ctx, (req, res, next) => next()))
app.use((err, req, res, next) => res.status(err.status || 500).send(err.message))
const server = app.listen(0, '127.0.0.1')
try {
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port + '/backup/database'
  const restore = body => fetch(url, { method: 'POST', body, headers: { 'Content-Type': 'application/octet-stream' } })
  process.env.JWT_SECRET = process.env.SHARE_SECRET = ''
  db.initDatabase()
  db.writeSettingOverrides({ 'upload.maxConcurrent': 4 })
  await reloadConfig({ restored: true })
  const keys = () => [getConfig().auth.jwtSecret, getConfig().auth.shareSecret]
  const initial = keys()
  assert.ok(initial.every(k => k.length >= 32) && initial[0] !== initial[1])
  const sameKeys = () => keys().every((k, i) => k === initial[i])
  ctx.auth = new AuthService({})
  assert.equal(ctx.auth.login('owner', 'admin123').user.name, 'owner')
  ctx.auth.changePassword('admin123', 'Migration-test-8415!')
  // 升级前只有哈希的旧记录，必须补齐用户名并保留修改过的密码。
  const { hash, version } = db.readAdminPasswordRecord()
  db.writeAdminPasswordRecord({ hash, version })
  await reloadConfig({ restored: true })
  assert.ok(sameKeys())
  assert.equal(db.readAdminPasswordRecord().username, 'owner')
  ctx.auth.login('owner', 'Migration-test-8415!')
  db.writeOfficeJwtSecret('sample-office-secret')
  const oldSnapshot = db.snapshotDatabase()
  const list = url + 's'
  const create = async () => (await fetch(list, { method: 'POST' })).json()
  const [saved] = await create()
  assert.equal((await create()).length, 2)
  const fileUrl = list + '/' + saved.name
  const response = await fetch(fileUrl)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-disposition'), /\.db"/)
  const bytes = Buffer.from(await response.arrayBuffer())
  assert.equal(bytes.length, saved.size)
  assert.equal((await (await fetch(fileUrl, { method: 'DELETE' })).json()).length, 1)
  assert.equal((await fetch(fileUrl)).status, 400)
  assert.equal((await fetch(list + '/pre-test.db', { method: 'DELETE' })).status, 400)
  assert.equal((await (await fetch(list)).json()).length, 1)
  assert.equal(bytes.subarray(0, 16).toString(), 'SQLite format 3\0')
  assert.equal(Object.keys(db.readSettingOverrides()).length, 1)
  db.closeDatabase()
  Object.assign(process.env, { DB_PATH: path.join(root, 'target.db'), SETTINGS_ENCRYPTION_KEY: 'different', ADMIN_USERNAME: '' })
  db.initDatabase()
  db.writeSettingOverrides({ 'upload.maxConcurrent': 7 })
  await reloadConfig({ restored: true })
  ctx.auth.login('admin', 'admin123')
  assert.ok(!sameKeys())
  const current = () => db.readSettingOverrides()['upload.maxConcurrent']
  assert.equal((await restore(bytes.subarray(0, 120))).status, 400)
  assert.equal((await restore(oldSnapshot)).status, 400)
  assert.equal(current(), 7)
  assert.equal(db.listSafetySnapshots().length, 0)
  const result = await restore(bytes)
  const body = await result.text()
  assert.equal(result.status, 200, body)
  assert.ok(sameKeys())
  assert.equal(current(), 4)
  assert.equal(Object.keys(db.readSettingOverrides()).length, EDITABLE_KEYS.size)
  assert.equal(db.initDatabase().prepare("SELECT 1 FROM meta WHERE key='backup.transfer.v1'").get(), undefined)
  assert.equal(ctx.auth.refreshStore.size, 0)
  assert.equal(getConfig().auth.username, 'owner')
  ctx.auth.login('owner', 'Migration-test-8415!')
  assert.equal(db.readOfficeJwtSecret().secret, 'sample-office-secret')
  db.closeDatabase()
  db.initDatabase()
  await reloadConfig({ restored: true })
  ctx.auth.login('owner', 'Migration-test-8415!')
  await ctx.backup.restoreBackup(JSON.parse(body).safety.name)
  assert.equal(current(), 7)
  ctx.auth.login('admin', 'admin123')
  const invalid = path.join(root, 'invalid.db')
  fs.writeFileSync(invalid, bytes)
  const copy = new DatabaseSync(invalid)
  copy.prepare("UPDATE settings SET value='0' WHERE key='upload.maxConcurrent'").run()
  copy.close()
  assert.equal((await restore(fs.readFileSync(invalid))).ok, false)
  assert.equal(current(), 7)
  ctx.auth.login('admin', 'admin123')
  console.log('SQLite backup / restore / rollback OK')
} finally {
  server.close()
  ctx.auth?.dispose()
  db.closeDatabase()
  fs.rmSync(root, { recursive: true, force: true })
}
