import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs/promises'
import path from 'node:path'
import { once } from 'node:events'
import express from 'express'
import { initConfig } from '../server/config/index.js'
import { closeDatabase, getDb } from '../server/config/db.js'
import { createChatRouter, pruneChat } from '../server/features/chat/chat.routes.js'
import { errorHandler } from '../server/core/middleware.js'
import { createStorageRouter } from '../server/storage/index.js'

const root = await fs.mkdtemp(path.join(os.tmpdir(),'cd-chat-test-'))
Object.assign(process.env, {
  DB_PATH: path.join(root, 'test.db'), DATA_ROOT: path.join(root, 'files'),
  CONFIG_PATH: path.join(root, 'config.yaml'), SETTINGS_ENCRYPTION_KEY:'test-only',
  METADATA_PATH: path.join(root,'meta.json'), RUNTIME_SETTINGS_PATH: path.join(root,'settings.json')
})
const cfg = initConfig()
cfg.storage.mounts = [{ type:'local', path:'/', root: process.env.DATA_ROOT }]
const repo = await createStorageRouter(cfg)
const app = express()
app.use(express.json())
app.use('/api/chat', createChatRouter({ repo, auth: { assertFolderAccess() {} } },
  (req,res,next) => req.headers.authorization === 'Bearer test-only' ? next() : res.sendStatus(401)))
app.use(errorHandler)
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
const BASE = 'http://127.0.0.1:' + server.address().port
const admin = { Authorization: 'Bearer test-only' }
async function call(url, headers = {}, body, status = 200) {
  const raw = Buffer.isBuffer(body)
  const result = await fetch(BASE + '/api/chat/' + url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...headers, 'Content-Type': raw ? 'application/octet-stream' : 'application/json' },
    body: raw ? body : JSON.stringify(body)
  })
  assert.equal(result.status, status, url + ' returned ' + result.status)
  if (status !== 200) return
  if (url.includes('/file/')) return Buffer.from(await result.arrayBuffer())
  return result.json()
}
try {
  const a = await call('admin/create',admin,{})
  await call('start', {}, {}, 404)
  await call('admin/create', {}, {}, 401)
  const b = await call('admin/create',admin,{})
  const guest = { 'X-Chat-Token': a.token }
  const other = { 'X-Chat-Token': b.token }
  const room = 'admin/room/' + a.id
  await call('admin/rooms',guest,undefined,401)
  await call('guest/room',{},undefined,403)
  const ctrl = new AbortController()
  const events = await fetch(BASE + '/api/chat/guest/events',{headers:guest, signal:ctrl.signal})
  const reader = events.body.getReader()
  assert.match(Buffer.from((await reader.read()).value).toString(),/ready/)
  await call(room+'/text',admin,{text:'您好，请发一张报错截图。'})
  let pushed = ''
  const timeout = setTimeout(()=>ctrl.abort(),3000)
  while (!pushed.includes('data: message')) pushed += Buffer.from((await reader.read()).value).toString()
  clearTimeout(timeout)
  ctrl.abort()
  await call('guest/room/text',guest,{text:'打开软件时报错，麻烦帮我看看。'})
  assert.equal((await call('guest/room',other)).messages.length,0)
  assert.equal((await call('guest/room',guest)).messages.length,2)
  assert.equal((await call('admin/rooms',admin)).rooms.find(r=>r.id===a.id).unread,1)
  await call(room+'/read',admin,{id:2},204)
  assert.equal((await call('guest/room',guest)).read,2)
  const profile = { name: '小林客服', avatar: 'data:image/jpeg;base64,/9j/2Q==' }
  Object.assign(cfg.chat, profile)
  assert.deepEqual(await call('guest/profile',guest), profile)
  cfg.chat.avatar = ''
  await call('guest/nickname', other, {nickname:'   '}, 400)
  await call('guest/nickname', other, {nickname:'长'.repeat(21)}, 400)
  await call('guest/nickname', other, {nickname:'  小王  '})
  assert.equal((await call('guest/room',other)).guestName,'小王')
  assert.equal((await call('admin/rooms',admin)).rooms.find(r=>r.id===b.id).name,'小王')
  assert.notEqual((await call('guest/room',guest)).guestName,'小王')
  const disposable = await call('admin/create', admin, {})
  const tempGuest = { 'X-Chat-Token': disposable.token }
  await call('guest/room/upload?name=delete.txt',tempGuest, Buffer.from('temporary'))
  await call('admin/manage/'+disposable.id,tempGuest,{action:'delete'},401)
  await call('admin/manage/'+disposable.id,admin,{action:'delete'},204)
  await call('guest/room',tempGuest,undefined,403)
  assert(!getDb().prepare('SELECT id FROM chat_messages WHERE room=?').get(disposable.id))
  assert(!(await call('admin/rooms',admin)).rooms.some(r=>r.id===disposable.id))
  assert.deepEqual(await fs.readdir(path.join(root,'chat_temp')),[])
  const bytes = Buffer.from('test content')
  const file = await call('guest/room/upload?name=log.txt',guest,bytes)
  assert.deepEqual(await call(room+'/file/'+file.id,admin),bytes)
  await call('guest/room/file/'+file.id,other,undefined,404)
  const img = Buffer.from('89504e470d0a1a0a','hex')
  await call('guest/room/upload?name=test.png',guest,img)
  assert.equal((await call(room,admin)).messages.at(-1).image,'image/png')
  await fs.writeFile(path.join(process.env.DATA_ROOT,'guide.txt'),bytes)
  const saved = await call(room+'/upload',admin,{path:'/guide.txt'})
  assert.deepEqual(await call('guest/room/file/'+saved.id,guest),bytes)
  cfg.chat.files=false
  await call('guest/room/upload?name=blocked.txt',guest,bytes,403)
  cfg.chat.files=true
  if (process.env.CHAT_UI_TEST) {
    const { checkUI } = await import('./chat-ui-test.mjs')
    await call('admin/manage/'+a.id,admin,{action:'clear'},204)
    await call('admin/manage/'+a.id,admin,{action:'rename',name:'客户 01 · 软件安装'},204)
    await call('guest/room/text',guest,{text:'你好，安装时提示空间不足，应该怎么处理？'})
    await call(room+'/text',admin,{text:'你好，请把提示窗口截图发给我看看。'})
    await checkUI({ BASE, app, a, reply: async () => {
      await call(room+'/text',admin,{text:'可以选择其他磁盘安装。我把操作说明发给你。'})
      await call(room+'/upload',admin,{path:'/guide.txt'})
    } })
  }
  getDb().prepare('UPDATE chat_messages SET created=created-?').run(8*86400000)
  await pruneChat()
  assert.deepEqual(await fs.readdir(path.join(root,'chat_temp')),[])
  await call('guest/room/file/'+file.id,guest,undefined,404)
  await call('admin/manage/'+a.id,admin,{action:'end'},204)
  await call('guest/room',guest,undefined,403)
  await call('admin/manage/'+a.id,admin,{action:'clear'},204)
  assert.equal((await call(room,admin)).messages.length,0)
  console.log('Chat tests passed')
} finally {
  server.close()
  server.closeAllConnections()
  closeDatabase()
  await fs.rm(root,{recursive:true,force:true})
}
