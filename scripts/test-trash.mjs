import assert from 'node:assert/strict'
import express from 'express'
import { once } from 'node:events'
import { createFilesRouter } from '../server/features/files/files.routes.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { initConfig } from '../server/config/index.js'
import { closeDatabase, saveTrash, trashRecords, initDatabase } from '../server/config/db.js'
import { createStorageRouter } from '../server/storage/index.js'
import { MetaService } from '../server/features/meta/meta.service.js'
import { FilesRepository } from '../server/features/files/files.repository.js'
import { FilesService } from '../server/features/files/files.service.js'
import { TrashService } from '../server/features/files/trash.service.js'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-trash-test-'))
const root = path.join(temp, 'data')
Object.assign(process.env, {
  DB_PATH: path.join(temp, 'db.sqlite'), DATA_ROOT: root,
  METADATA_PATH: path.join(temp, 'meta.json'), CONFIG_PATH: path.join(temp, 'config.yaml'),
  RUNTIME_SETTINGS_PATH: path.join(temp, 'settings.json'), SETTINGS_ENCRYPTION_KEY: 'test-only'
})
try {
  const cfg = initConfig()
  cfg.storage.mounts = [{ type: 'local', path: '/', root }]
  const router = await createStorageRouter(cfg)
  const ctx = { router, meta: new MetaService(), auth: { assertFolderAccess() {}, firstLockedAncestor() {} } }
  ctx.repo = new FilesRepository(ctx)
  ctx.trash = new TrashService(ctx)
  const files = new FilesService(ctx)
  const trash = ctx.trash
  const write = (name, data) => fs.writeFileSync(path.join(root, name), data)
  fs.mkdirSync(path.join(root, 'docs'))
  write('docs/test.txt', 'abc')
  write('x', '1234')
  ctx.meta.data.hidden.push('/docs/test.txt')
  ctx.meta.data.folderPasswords['/docs'] = 'test-hash'
  const db = initDatabase()
  db.prepare("INSERT INTO shares (id,code,path,name,created_at) VALUES ('s','1234','/docs/test.txt','test.txt',0)").run()
  await files.remove(['/docs', '/x'], {})
  assert.equal(db.prepare("SELECT disabled FROM shares WHERE id='s'").get().disabled, 1)
  assert.deepEqual(await router.list('/'), [])
  for await (const item of router.scan()) assert.fail(item.path)
  await assert.rejects(router.stat('/.clouddrive-trash'))
  const rows = trash.list({}).items
  assert.equal(rows.length, 2)
  assert.equal(rows.reduce((n, row) => n + row.size, 0), 7)
  assert.equal(ctx.meta.getFolderHash('/docs'), null)
  write('x', 'new')
  await trash.apply(rows.map(row => row.id), true, {})
  assert.equal(ctx.meta.getFolderHash('/docs'), 'test-hash')
  assert(ctx.meta.isHidden('/docs/test.txt'))
  assert.equal(fs.readFileSync(path.join(root, 'x (1)'), 'utf8'), '1234')
  assert.equal(fs.readFileSync(path.join(root, 'x'), 'utf8'), 'new')
  await files.remove(['/docs', '/x'], {})
  const [a, b] = trashRecords()
  saveTrash({ ...a, deletedAt: Date.now() - 31 * 86400000 })
  cfg.security.trashDays = '0'
  await trash.sweep()
  assert.equal(trashRecords().length, 2)
  cfg.security.trashDays = '30'
  await trash.sweep()
  assert.deepEqual(trashRecords(), [b])
  await trash.apply([b.id], false, {})
  assert.deepEqual(fs.readdirSync(path.join(root, '.clouddrive-trash')), [])
  cfg.security.trashLocal = false
  await assert.rejects(files.remove(['/x (1)'], {}))
  await files.remove(['/x (1)'], {}, ['/x (1)'])
  assert.deepEqual(trash.list({}).items, [])
  // 用隔离的文件系统模拟对象存储，验证复制失败或校验不一致时不删除源。
  const adapter = router.resolve('/').adapter
  Object.defineProperty(adapter, 'type', { value: 'cos' })
  const copy = adapter.copy.bind(adapter)
  write('cloud.txt', 'original')
  adapter.copy = async () => { throw new Error('copy failed') }
  await assert.rejects(files.remove(['/cloud.txt'], {}), /copy failed/)
  assert.equal(trashRecords().length, 0)
  adapter.copy = async (src, dst) => {
    await copy(src, dst)
    write(dst, 'x')
  }
  await assert.rejects(files.remove(['/cloud.txt'], {}), /校验失败/)
  assert.equal(fs.readFileSync(path.join(root, 'cloud.txt'), 'utf8'), 'original')
  assert.deepEqual(trashRecords(), [])
  adapter.copy = copy
  await files.remove(['/cloud.txt'], {})
  assert(!fs.existsSync(path.join(root, 'cloud.txt')))
  await trash.apply(trashRecords().map(row => row.id), true, {})
  assert.equal(fs.readFileSync(path.join(root, 'cloud.txt'), 'utf8'), 'original')
  ctx.files = files
  const app = express()
  app.use(express.json(), createFilesRouter(ctx, (req, res, next) => next()))
  const server = app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const request = async (endpoint, body) => {
      const response = await fetch('http://127.0.0.1:' + server.address().port + endpoint, body && {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      })
      assert.equal(response.status, 200)
      return response.json()
    }
    const paths = ['/cloud.txt']
    assert.deepEqual((await request('/delete-check', { paths })).permanent, [])
    await request('/delete', { paths })
    const row = (await request('/trash')).items[0]
    assert.equal(row.path, paths[0])
    assert(!('location' in row))
    await request('/trash/restore', { ids: [row.id] })
    await request('/delete', { paths })
    await request('/trash/purge', { ids: (await request('/trash')).items.map(r => r.id) })
    assert.deepEqual((await request('/trash')).items, [])
  } finally { server.close() }
  console.log('Trash tests passed')
} finally {
  closeDatabase()
  fs.rmSync(temp, { recursive: true, force: true })
}
